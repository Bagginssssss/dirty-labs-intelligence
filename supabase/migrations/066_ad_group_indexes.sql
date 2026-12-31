-- INB-240: index the ad group links. Without them, removing one ad group reads three whole report tables
-- (about 38 seconds each time), because ON DELETE CASCADE has to look for rows that point to it.
BEGIN;
SET LOCAL statement_timeout = '10min';
CREATE INDEX IF NOT EXISTS idx_sp_tr_ad_group_id  ON public.sp_targeting_report    (ad_group_id);
CREATE INDEX IF NOT EXISTS idx_sp_str_ad_group_id ON public.sp_search_term_report  (ad_group_id);
CREATE INDEX IF NOT EXISTS idx_sibl_ad_group_id   ON public.scale_insights_bid_log (ad_group_id);
COMMIT;
