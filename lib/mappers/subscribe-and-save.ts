import type { MappedRow, MapperContext, RawRow } from './types'
import { makeGetter, parseDate, parseInteger, parseNumeric } from './types'

export interface SubscribeAndSaveRow extends MappedRow {
  _asin: string
  report_date: string | null
  date_range_end: string | null
  sku: string | null
  fulfilled_by: string | null
  category: string | null
  seller_funding_pct: number | null
  active_subscriptions: number | null
  new_subscriptions: number | null
  cancelled_subscriptions: number | null
  ss_units_shipped: number | null
  ss_revenue: number | null
  ss_discount_amount: number | null
  reorder_rate: number | null
  sns_sales_penetration: number | null
  oos_rate: number | null
  lost_sales_oos: number | null
  coupon_subscription_share: number | null
  coupon_sales_penetration: number | null
}

// INB-170 — partial/malformed S&S Performance upload guards (two independent failure modes).
// Accepts the mapped rows (report_date / date_range_end / ss_revenue read positionally).
type SnsGuardRow = Record<string, unknown>

// Guard A — MIXED WINDOW: an S&S Performance file is one reporting window; a single report_date must
// carry exactly one date_range_end. The 2026-06-22 upload (the only one in 27 pulls) bundled 20 rows
// at 2026-06-19 with a malformed 3-row tail at 2026-06-20 → the fragment INB-170 removes. Reject any
// upload where a report_date spans >1 window, naming both windows and their row counts. Zero historical
// false positives (it has happened once). Returns a message, or null if clean.
export function subscribeAndSaveMixedWindowViolation(rows: readonly SnsGuardRow[]): string | null {
  const byDate = new Map<string, Map<string, number>>()
  for (const r of rows) {
    const rd = (r.report_date as string | null) ?? '(null)'
    const de = (r.date_range_end as string | null) ?? '(null)'
    let ends = byDate.get(rd)
    if (!ends) { ends = new Map(); byDate.set(rd, ends) }
    ends.set(de, (ends.get(de) ?? 0) + 1)
  }
  const label = (de: string) => (de === '(null)' ? 'missing reporting window' : de) // INB-170: readable sentinel
  for (const [rd, ends] of byDate) {
    if (ends.size > 1) {
      const parts = [...ends.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([de, n]) => `${label(de)} (${n} rows)`).join(', ')
      return `report_date ${rd} carries ${ends.size} reporting windows — one file = one window: ${parts}.`
    }
  }
  return null
}

// Guard B — NULL-REVENUE: a standalone all-null / predominantly-null file is a malformed or partial
// export (the fragment as its own file, or a truncated pull). Reject when EVERY row has null ss_revenue,
// or when null-revenue rows exceed 50% of the file. NOT a row-count rule (a small legit pull is valid):
// worst legitimate case is 3 of 18 = 16.7% null; the fragment is 3 of 3 = 100% — 50% sits cleanly
// between. Returns a message, or null if clean.
export function subscribeAndSaveNullRevenueViolation(rows: readonly SnsGuardRow[]): string | null {
  const total = rows.length
  if (total === 0) return null
  const nullRev = rows.filter(r => r.ss_revenue == null).length
  if (nullRev === total || nullRev / total > 0.5) {
    const pct = Math.round((100 * nullRev) / total)
    return `${nullRev}/${total} rows (${pct}%) have null ss_revenue — a file this empty of revenue is a malformed or partial export.`
  }
  return null
}

// Guard C (INB-174) — ZEROED BALANCE detector. "Period End Subscription Balance" broke two weeks
// running, landing rows with active_subscriptions = 0. When >50% of rows are zero (or null) the balance
// column is broken — but UNLIKE the reject guards A/B, the rest of the file is good (per-SKU
// revenue/units/penetration intact) and it has broken two consecutive weeks and may continue. So this is
// NOT a 400: the route STORES the file, NULLs active_subscriptions on every row (NULL renders as a gap;
// 0 renders as a false cliff — the actual harm), warns, and logs it partial. NOT an all-zero rule — the
// 2026-08-28 pull is 5 of 22 non-zero (77% zero) and an all-zero rule would pass it. Worst legitimate is
// 3 of 23 = 13% (the 2026-05-07 low-subs anomaly); the two broken pulls are 77% and 100%, so 50%
// separates cleanly. Nulls count as zero — the column is nullable, so a future blank-balance export
// would be null and slip past a `=== 0` test. Returns a warning message, or null if the balance is fine.
export function subscribeAndSaveZeroBalanceWarning(rows: readonly SnsGuardRow[]): string | null {
  const total = rows.length
  if (total === 0) return null
  const zero = rows.filter(r => r.active_subscriptions === 0 || r.active_subscriptions == null).length
  if (zero / total > 0.5) {
    const pct = Math.round((100 * zero) / total)
    return `${zero}/${total} rows (${pct}%) have active_subscriptions = 0 or null — Period End Subscription Balance appears broken.`
  }
  return null
}

// INB-206 — per-SKU BALANCE COLLAPSE detector (WARN, never NULL). Guard C only sees a file-level
// failure (>50% of rows 0/null). Amazon's Period End Subscription Balance also breaks PER SKU — to 0 or
// to small nonzero garbage (113101-FBA 13,448 → 110 on 06-06) — and four such pulls (06-06, 10-24,
// 10-31, 11-06) logged `success`. A row collapses when, against the SKU's LAST STORED NON-NULL balance
// from an earlier window:
//   prior ≥ BALANCE_COLLAPSE_MIN_PRIOR (ignore noise on tiny SKUs)
//   current ≤ prior × BALANCE_COLLAPSE_MAX_RETENTION
//   S&S units shipped > 0 (a SKU still shipping subscriptions has subscribers)
// Across 609 historical week-over-week observations, 15 land ≤20% and the next band (20–50%) holds 1.
//
// At ingest time an export glitch (drop → recover next pull), a genuine pause and a PLANNED catalog
// migration (the 2-packs → bags transfer on 10-24) are indistinguishable, so the route STORES the value
// and warns; the operator decides after the next pull. Nulling here would destroy a real signal.
//
// A NULL current balance is not flagged: NULL already renders as an honest gap (no false cliff), and a
// mostly-NULL file is guard C's job.
//
// KNOWN LIMIT — consecutive per-SKU breakage is invisible: when a SKU's last stored balance is itself
// 0 or under the floor (e.g. an unrepaired glitch from the previous pull), a second glitch in a row
// cannot fire; it only shows when the recovery pull arrives. Bounded today (no SKU in prod has glitched
// twice running) and pinned in tests/subscribe-and-save-collapse-inb206.test.ts.
export const BALANCE_COLLAPSE_MIN_PRIOR = 25
export const BALANCE_COLLAPSE_MAX_RETENTION = 0.2

// A stored balance the route read back for this check: one SKU at one earlier window.
export interface PriorBalanceRow {
  sku: string
  date_range_end: string
  active_subscriptions: number
}

export interface BalanceCollapse {
  sku: string
  windowEnd: string
  current: number
  units: number
  prior: number
  priorEnd: string
}

// Prior = the stored non-null balance with the greatest date_range_end STRICTLY before the row's own
// window (a re-upload of the same window, and anything later, is ignored). Same semantics as the
// INB-206 pinned scope query's lag() over non-null rows. Results sorted by window, then SKU.
export function subscribeAndSaveBalanceCollapses(
  rows: readonly SnsGuardRow[],
  priorRows: readonly SnsGuardRow[],
): BalanceCollapse[] {
  const bySku = new Map<string, PriorBalanceRow[]>()
  for (const p of priorRows) {
    const sku = p.sku, end = p.date_range_end, bal = p.active_subscriptions
    if (typeof sku !== 'string' || typeof end !== 'string' || typeof bal !== 'number') continue
    let list = bySku.get(sku)
    if (!list) { list = []; bySku.set(sku, list) }
    list.push({ sku, date_range_end: end, active_subscriptions: bal })
  }

  const out: BalanceCollapse[] = []
  for (const r of rows) {
    const sku = r.sku, windowEnd = r.date_range_end, current = r.active_subscriptions, units = r.ss_units_shipped
    if (typeof sku !== 'string' || typeof windowEnd !== 'string') continue
    if (typeof current !== 'number') continue          // NULL balance: an honest gap, not flagged
    if (typeof units !== 'number' || units <= 0) continue
    let prior: PriorBalanceRow | undefined
    for (const p of bySku.get(sku) ?? []) {
      if (p.date_range_end < windowEnd && (!prior || p.date_range_end > prior.date_range_end)) prior = p
    }
    if (!prior || prior.active_subscriptions < BALANCE_COLLAPSE_MIN_PRIOR) continue
    // Ratio test. For integer balances it agrees exactly with the pinned SQL's numeric
    // `current <= prior * 0.20`: an exact 20% ratio (25 → 5) rounds to the same double as the 0.2
    // literal, and any other integer ratio sits far more than one ulp away from it.
    if (current / prior.active_subscriptions > BALANCE_COLLAPSE_MAX_RETENTION) continue
    out.push({ sku, windowEnd, current, units, prior: prior.active_subscriptions, priorEnd: prior.date_range_end })
  }
  return out.sort((a, b) => (a.windowEnd !== b.windowEnd ? (a.windowEnd < b.windowEnd ? -1 : 1) : a.sku < b.sku ? -1 : a.sku > b.sku ? 1 : 0))
}

const thousands = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',')

// The operator-facing [warning] (→ amber card via deriveBannerTone). Worded as "confirm whether this
// was intended", NOT "the data is broken": a planned S&S phase-out / subscription transfer fires it too.
// Must not contain ' | ' — the route joins messages with it in report_ingestion_log.error_message.
export function subscribeAndSaveBalanceCollapseWarning(collapses: readonly BalanceCollapse[]): string | null {
  if (collapses.length === 0) return null
  const n = collapses.length
  const windows = [...new Set(collapses.map(c => c.windowEnd))].join(', ')
  const pct = Math.round(BALANCE_COLLAPSE_MAX_RETENTION * 100)
  const list = collapses
    .map(c => `${c.sku} ${thousands(c.prior)} → ${thousands(c.current)} (prior stored ${c.priorEnd}; ${thousands(c.units)} S&S units shipped)`)
    .join('; ')
  return (
    `[warning] S&S Performance balance collapse — window ending ${windows}: ${n} SKU${n === 1 ? '' : 's'} fell to ` +
    `≤${pct}% of their last stored Period End Subscription Balance while still shipping S&S units: ${list}. ` +
    `Values were STORED as reported (not nulled). Confirm whether this was intended — e.g. a planned S&S ` +
    `phase-out or a subscription transfer to another SKU. If it was not, recheck after the next pull: an ` +
    `export glitch recovers to roughly the prior balance there.`
  )
}

export function mapSubscribeAndSave(row: RawRow, brandId: string, context?: MapperContext): SubscribeAndSaveRow {
  const get = makeGetter(row)

  return {
    brand_id: brandId,
    _asin: get('', 'ASIN', 'asin'),

    report_date:    parseDate(get('', 'Reporting Period Start', 'Date', 'date', 'report_date', 'month')),
    date_range_end: parseDate(get('', 'Reporting Period End',   'date_range_end')),

    sku:          get('', 'SKU',          'sku'),  // INB-151: key column, NOT NULL DEFAULT ''
    fulfilled_by: get(null as unknown as string, 'Fulfilled by', 'fulfilled_by') || null,
    category:     get(null as unknown as string, 'Category',     'category')     || null,

    seller_funding_pct: parseNumeric(get('', 'Seller Funding %', 'seller_funding_pct')),

    // "Period End Subscription Balance" is a decimal in the file (e.g. 13638.0) — round to integer.
    active_subscriptions: parseInteger(get('', 'Period End Subscription Balance', 'Active Subscriptions', 'active_subscriptions', 'active_subscribers')),

    // Not present in the Amazon S&S export — kept in schema for other data sources.
    new_subscriptions:      null,
    cancelled_subscriptions: null,
    ss_discount_amount:     null,
    reorder_rate:           null,

    // "SnS shipped units" is a decimal in the file (e.g. 6495.5) — round to integer.
    ss_units_shipped: parseInteger(get('', 'SnS shipped units', 'Units Shipped', 'ss_units_shipped')),
    ss_revenue:       parseNumeric(get('', 'SnS Sales',         'Revenue',       'ss_revenue')),

    // Decimal format (0–1 range): 0.4035 = 40.35%. parseFloat handles scientific notation (e.g. 2.0E-4).
    sns_sales_penetration:    parseNumeric(get('', 'SnS Sales Penetration %',               'sns_sales_penetration')),
    oos_rate:                 parseNumeric(get('', 'Not delivered due to OOS %',             'oos_rate')),
    lost_sales_oos:           parseNumeric(get('', 'Lost Sales due to OOS',                  'lost_sales_oos')),
    coupon_subscription_share: parseNumeric(get('', 'Share of coupon driven Subscriptions', 'coupon_subscription_share')),
    coupon_sales_penetration:  parseNumeric(get('', 'Coupon Sales Penetration',              'coupon_sales_penetration')),
  }
}
