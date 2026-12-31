-- 065: read-only cross-report integrity check. Returns one row per finding (no rows = clean).
-- Compares reports that must agree with each other, so a bad file is caught even when every one of
-- its rows looks valid on its own. Never writes. Call it a month at a time: a cold month took
-- 23 s on Dec 31, 2026, so the API's 8 s limit is raised for this function only.
-- Thresholds were set on Mar-Dec 2026 data. (064 is left for the rename fix.)
CREATE OR REPLACE FUNCTION public.data_integrity_check(p_brand_id uuid, p_from date, p_to date)
RETURNS TABLE (check_key text, severity text, table_name text, period_start date, period_end date, actual numeric, expected numeric, detail text)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
SET statement_timeout = '60s'
AS $$
WITH
camp AS (
  SELECT report_date d, campaign_id, CASE WHEN ad_type = 'SP' THEN 'SP' ELSE 'SB' END fam,
         sum(spend) spend, sum(sales_7d) sales, sum(impressions) impr, sum(clicks) clicks
  FROM public.sp_campaign_performance
  WHERE brand_id = p_brand_id AND report_date BETWEEN p_from AND p_to GROUP BY 1, 2, 3
),
camp_day AS (SELECT d, fam, sum(spend) spend, sum(sales) sales FROM camp GROUP BY 1, 2),
targ_day AS (
  SELECT report_date d, CASE WHEN ad_type = 'SP' THEN 'SP' ELSE 'SB' END fam,
         sum(spend) spend, sum(sales_7d) sales, sum(other_sku_sales) halo
  FROM public.sp_targeting_report
  WHERE brand_id = p_brand_id AND report_date BETWEEN p_from AND p_to GROUP BY 1, 2
),
term_day AS (
  SELECT report_date d, sum(spend) spend, sum(sales_7d) sales
  FROM public.sp_search_term_report
  WHERE brand_id = p_brand_id AND report_date BETWEEN p_from AND p_to AND ad_type = 'SP' GROUP BY 1
),
halo_day AS (
  SELECT report_date d, sum(sales_7d) sales
  FROM public.purchased_product_report
  WHERE brand_id = p_brand_id AND report_date BETWEEN p_from AND p_to AND ad_type = 'SP' GROUP BY 1
),
biz AS (
  SELECT report_date d, ordered_product_sales sales, units_ordered units
  FROM public.business_report_daily
  WHERE brand_id = p_brand_id AND report_date BETWEEN p_from AND p_to + 6
),
-- 1. Day totals of the ad reports against the campaign report. SB search terms are left out: Amazon
--    does not report every SB search term. The newest 3 days are skipped, they are still settling.
pairs AS (
  SELECT 'targeting_vs_campaign' k, 'sp_targeting_report' t, c.fam || ' spend' m, c.d, t.spend a, c.spend e, 0.03 tol, 50 floor_amt
    FROM camp_day c JOIN targ_day t USING (d, fam)
  UNION ALL SELECT 'targeting_vs_campaign', 'sp_targeting_report', c.fam || ' sales', c.d, t.sales, c.sales, 0.05, 200
    FROM camp_day c JOIN targ_day t USING (d, fam)
  UNION ALL SELECT 'search_term_vs_campaign', 'sp_search_term_report', 'SP spend', c.d, t.spend, c.spend, 0.03, 50
    FROM camp_day c JOIN term_day t USING (d) WHERE c.fam = 'SP'
  UNION ALL SELECT 'search_term_vs_campaign', 'sp_search_term_report', 'SP sales', c.d, t.sales, c.sales, 0.05, 200
    FROM camp_day c JOIN term_day t USING (d) WHERE c.fam = 'SP'
  UNION ALL SELECT 'purchased_vs_targeting', 'purchased_product_report', 'SP halo sales', t.d, h.sales, t.halo, 0.05, 200
    FROM targ_day t JOIN halo_day h USING (d) WHERE t.fam = 'SP'
),
bad_days AS (
  SELECT *, d - (row_number() OVER (PARTITION BY k, m ORDER BY d))::int AS island
  FROM pairs
  WHERE d <= current_date - 3 AND abs(coalesce(a, 0) - coalesce(e, 0)) > greatest(floor_amt, tol * coalesce(e, 0))
),
-- 2. Days with no rows at all, up to the newest day each report has.
missing AS (
  SELECT x.t, g.d::date d, g.d::date - (row_number() OVER (PARTITION BY x.t ORDER BY g.d))::int AS island
  FROM (
    SELECT 'sp_campaign_performance' t, array_agg(DISTINCT d) days FROM camp_day
    UNION ALL SELECT 'sp_targeting_report', array_agg(d) FROM targ_day WHERE fam = 'SP'
    UNION ALL SELECT 'sp_search_term_report', array_agg(d) FROM term_day
    UNION ALL SELECT 'purchased_product_report', array_agg(d) FROM halo_day
    UNION ALL SELECT 'business_report_daily', array_agg(d) FROM biz WHERE d BETWEEN p_from AND p_to
    UNION ALL SELECT 'sns_dashboard_daily: ' || metric, array_agg(metric_date)
      FROM public.sns_dashboard_daily WHERE brand_id = p_brand_id AND metric_date BETWEEN p_from AND p_to GROUP BY metric
  ) x
  CROSS JOIN LATERAL pg_catalog.generate_series(
    (SELECT min(v) FROM pg_catalog.unnest(x.days) v), (SELECT max(v) FROM pg_catalog.unnest(x.days) v), interval '1 day') g(d)
  WHERE NOT g.d::date = ANY (x.days)
),
-- 3. One campaign stored under two names after a rename: identical nonzero day rows, 3+ days.
twins AS (
  SELECT a.campaign_id ca, b.campaign_id cb, min(a.d) d1, max(a.d) d2, count(*) n, sum(a.spend) spend
  FROM camp a JOIN camp b ON a.d = b.d AND a.fam = b.fam AND a.campaign_id < b.campaign_id
   AND a.spend = b.spend AND a.impr = b.impr AND a.clicks = b.clicks AND a.spend > 0
  GROUP BY 1, 2 HAVING count(*) >= 3
),
-- 4. Child-ASIN business report windows against the daily business report. business_report keeps only
--    the window start, so the end comes from report_coverage. Skipped unless every day is loaded.
windows AS (
  SELECT c.period_start s, coalesce(c.data_through, c.period_end) e,
         (SELECT sum(b.ordered_product_sales) FROM public.business_report b
           WHERE b.brand_id = p_brand_id AND b.report_date = c.period_start) sales
  FROM public.report_coverage c
  WHERE c.report_key = 'business_report_child_asin' AND c.period_start BETWEEN p_from AND p_to
),
window_cmp AS (
  SELECT w.s, w.e, w.sales, sum(x.ordered_product_sales) daily
  FROM windows w JOIN public.business_report_daily x ON x.brand_id = p_brand_id AND x.report_date BETWEEN w.s AND w.e
  GROUP BY 1, 2, 3 HAVING count(*) = w.e - w.s + 1
),
-- 5. SKU Economics weeks. They normally run 3-6% under the daily report, never over it.
weeks AS (
  SELECT s.week_start w, s.sales, sum(b.sales) daily
  FROM (SELECT week_start, sum(sales) sales FROM public.sku_economics_weekly
         WHERE brand_id = p_brand_id AND week_start BETWEEN p_from AND p_to GROUP BY 1) s
  JOIN biz b ON b.d BETWEEN s.week_start AND s.week_start + 6
  GROUP BY 1, 2 HAVING count(*) = 7
),
-- 6. The dashboard's daily totals against the reports they are calculated from.
derived AS (
  SELECT m.metric_date d, 'ad spend' m, m.total_ppc_spend a, (SELECT sum(c.spend) FROM camp_day c WHERE c.d = m.metric_date) e
  FROM public.derived_metrics_daily m WHERE m.brand_id = p_brand_id AND m.metric_date BETWEEN p_from AND p_to
  UNION ALL
  SELECT m.metric_date, 'sales', m.total_revenue, (SELECT b.sales FROM biz b WHERE b.d = m.metric_date)
  FROM public.derived_metrics_daily m WHERE m.brand_id = p_brand_id AND m.metric_date BETWEEN p_from AND p_to
)
SELECT k, CASE WHEN abs(sum(a) - sum(e)) > 0.10 * sum(e) OR max(abs(a - e) / nullif(e, 0)) > 0.5 THEN 'error' ELSE 'warning' END,
       t, min(d), max(d), round(sum(a), 2), round(sum(e), 2),
       m || ' differs on ' || count(*) || ' day(s) in a row; worst day off by ' || round(100 * max(abs(a - e) / nullif(e, 0))) || '%'
FROM bad_days GROUP BY k, t, m, island
UNION ALL
SELECT 'missing_days', 'error', t, min(d), max(d), 0, count(*), count(*) || ' day(s) with no rows' FROM missing GROUP BY t, island
UNION ALL
SELECT 'renamed_campaign_counted_twice', 'error', 'sp_campaign_performance', t.d1, t.d2, round(2 * t.spend, 2), round(t.spend, 2),
       'same numbers on ' || t.n || ' days under "' || a.campaign_name || '" and "' || b.campaign_name || '"'
FROM twins t JOIN public.campaigns a ON a.id = t.ca JOIN public.campaigns b ON b.id = t.cb
UNION ALL
SELECT 'child_asin_vs_daily', CASE WHEN abs(sales - daily) > 0.10 * daily THEN 'error' ELSE 'warning' END, 'business_report',
       s, e, round(sales, 2), round(daily, 2), 'product-level sales are ' || round(100 * (sales / nullif(daily, 0) - 1), 1) || '% off the daily report'
FROM window_cmp WHERE abs(sales - daily) > 0.03 * daily
UNION ALL
SELECT 'sku_economics_vs_daily', 'warning', 'sku_economics_weekly', w, w + 6, round(sales, 2), round(daily, 2),
       'week is ' || round(100 * (sales / nullif(daily, 0) - 1), 1) || '% off the daily report (normal is 3-6% under)'
FROM weeks WHERE sales NOT BETWEEN 0.92 * daily AND 1.02 * daily
UNION ALL
SELECT 'dashboard_totals_out_of_date', CASE WHEN abs(sum(a) - sum(e)) > 0.02 * sum(e) THEN 'error' ELSE 'warning' END,
       'derived_metrics_daily', min(d), max(d), round(sum(a), 2), round(sum(e), 2), m || ' differs from the source report on ' || count(*) || ' day(s)'
FROM derived WHERE e IS NOT NULL AND abs(coalesce(a, 0) - e) > 1 GROUP BY m
$$;

REVOKE EXECUTE ON FUNCTION public.data_integrity_check(uuid, date, date) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.data_integrity_check(uuid, date, date) TO service_role;
