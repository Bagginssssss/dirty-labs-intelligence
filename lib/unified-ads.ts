import type { RawRow } from './mappers/types'
import { norm, parseNumeric } from './mappers/types'

// INB-236 — Amazon unified ads reports (the replacement for the sponsored ads reports
// Amazon closes on 2027-01-31).
//
// One unified file is translated into rows keyed by OUR column names, then runs through the
// existing sponsored-ads mappers, FK resolution and upsert keys. The legacy exports never
// enter this module (adaptUnifiedAdsFile returns null for them).
//
// Rules that protect stored data:
//   • campaigns.campaign_id / ad_groups.ad_group_id hold NAMES. Unified files also carry
//     numeric Amazon IDs; passing those through would create a second copy of every campaign,
//     so they are never emitted.
//   • A file without a daily Date column is rejected (three of Amazon's four templates default
//     to one total per date range, which would land a whole period on one day).
//   • A column the file does not carry is never written (dropAbsentColumns), so a re-load of
//     the last 30 days cannot blank stored values such as top_of_search_is.
//   • Rates are recomputed from the base metrics, in the percent-as-number scale the tables
//     already use, so the file's own percent formatting cannot shift them by 100x.
//
// PROVISIONAL: header names come from Amazon's help pages and report builder, not from a real
// export. Confirm them against a sample file before relying on this in production.

export type UnifiedAdsResult =
  | { error: string }
  | { reportType: string; tableName: string; hint?: string; rows: RawRow[] }

type Kind = 'campaign' | 'targeting' | 'search term' | 'converted product'

const TARGETS: Record<Kind, { reportType: string; tableName: string }> = {
  'campaign':          { reportType: 'sp_campaign_performance',  tableName: 'sp_campaign_performance' },
  'targeting':         { reportType: 'sp_targeting_report',      tableName: 'sp_targeting_report' },
  'search term':       { reportType: 'sp_search_term_report',    tableName: 'sp_search_term_report' },
  'converted product': { reportType: 'purchased_product_report', tableName: 'purchased_product_report' },
}

const TRAFFIC = ['Impressions', 'Clicks', 'Total cost', 'Sales', 'Purchases', 'Units sold']

const REQUIRED: Record<Kind, string[]> = {
  'campaign':          ['Campaign name', ...TRAFFIC],
  'targeting':         ['Campaign name', 'Ad group name', 'Targeting', 'Targeting match type', ...TRAFFIC],
  'search term':       ['Campaign name', 'Ad group name', 'Search term', 'Targeting', 'Targeting match type', ...TRAFFIC],
  'converted product': ['Campaign name', 'Converted product ID'],
}
const REQUIRED_CONVERTED_SP = ['Advertised product ID', 'Sales (halo)', 'Purchases (halo)', 'Units sold (halo)']
// All summed by the SB mapper, where a missing column would read as 0 and overwrite real values.
const REQUIRED_CONVERTED_SB = [
  'Product relevance', 'Sales', 'Purchases', 'Units sold',
  'Sales (new to brand)', 'Purchases (new to brand)', 'Units sold (new to brand)',
  'Sales from clicks', 'Purchases from clicks', 'Units sold from clicks',
]

// our column → unified header, copied as-is when the file carries it.
const COPIED: Record<string, string> = {
  impressions:  'Impressions',
  clicks:       'Clicks',
  spend:        'Total cost',
  sales_7d:     'Sales',
  orders_7d:    'Purchases',
  units_7d:     'Units sold',
  advertised_sku_sales: 'Sales (promoted)',
  advertised_sku_units: 'Units sold (promoted)',
  other_sku_sales:      'Sales (halo)',
  other_sku_units:      'Units sold (halo)',
  sales_click:  'Sales from clicks',
  orders_click: 'Purchases from clicks',
  units_click:  'Units sold from clicks',
  ntb_sales_14d:  'Sales (new to brand)',
  ntb_orders_14d: 'Purchases (new to brand)',
  ntb_units_14d:  'Units sold (new to brand)',
  viewable_impressions:       'Viewable impressions',
  video_first_quartile_views: 'First quartile (video ad)',
  video_midpoint_views:       'Midpoint (video ad)',
  video_third_quartile_views: 'Third quartile (video ad)',
  video_complete_views:       'Complete views (video ad)',
  video_unmutes:              'Unmutes (video ad)',
  five_second_views:          '5-second views (video ad)',
  branded_searches_14d:  'Branded searches',
  detail_page_views_14d: 'Detail page views',
  ntb_dpv:               'Detail page views (new to brand)',
  atc_14d:               'Add to cart',
  atc_clicks_14d:        'Add to cart from clicks',
  long_term_sales:       'Long-term sales',
  long_term_roas:        'Long-term ROAS',
  budget_amount:         'Campaign budget amount',
  bidding_strategy:      'Campaign bid strategy',
}

// Readers filter on these exact stored values, so a unified value outside the vocabulary is
// dropped rather than stored next to the old ones.
const STATUS_VALUES = new Set(['ENABLED', 'PAUSED', 'ARCHIVED'])
const TARGETING_TYPE_VALUES = new Set(['Automatic targeting', 'Manual targeting'])
const KEYWORD_MATCH_TYPES = new Set(['BROAD', 'PHRASE', 'EXACT'])

// Exactly one calendar day. parseDate's last-resort branch would accept some date ranges.
const ONE_DAY = /^(\d{4}-\d{2}-\d{2}|[A-Za-z]{3} \d{1,2}, ?\d{4}|\d{1,2}\/\d{1,2}\/(\d{2}|\d{4}))$/

function kindOf(headers: Set<string>): Kind {
  if (headers.has('converted_product_id')) return 'converted product'
  if (headers.has('search_term')) return 'search term'
  if (headers.has('targeting') || headers.has('targeting_match_type')) return 'targeting'
  return 'campaign'
}

// Headers only the unified reports use. "Spend" and the "7 Day" / "14 Day" prefixes are legacy.
function isUnified(headers: Set<string>): boolean {
  if (headers.has('spend') || [...headers].some(h => /^(7|14)_day_/.test(h))) return false
  return headers.has('campaign_name') &&
    ['ad_product', 'total_cost', 'purchases', 'units_sold', 'converted_product_id'].some(h => headers.has(h))
}

const isBlank = (v: string) => v === '' || v === '-' || v === '—'

export function adaptUnifiedAdsFile(headers: string[], rows: RawRow[]): UnifiedAdsResult | null {
  const present = new Set(headers.map(norm))
  if (!isUnified(present)) return null

  const kind = kindOf(present)
  const fail = (message: string): UnifiedAdsResult => ({
    error: `Upload blocked: this is an Amazon unified ${kind} report, but ${message} No rows were stored.`,
  })
  const missing = (names: string[]) => names.filter(n => !present.has(norm(n)))

  if (!present.has('date')) {
    return fail('it has no Date column, so the whole period would land on one day. Add the Date column in the report builder and export it again.')
  }
  const missingBase = missing(['Ad product', ...REQUIRED[kind]])
  if (missingBase.length > 0) return fail(`it is missing: ${missingBase.join(', ')}. Add them in the report builder and export it again.`)

  const table = rows.map(row => {
    const values: Record<string, string> = {}
    for (const [k, v] of Object.entries(row)) values[norm(k)] = (v ?? '').trim()
    return (header: string) => values[norm(header)] ?? ''
  })

  const products = [...new Set(table.map(get => get('Ad product')))]
  const isSP = products.every(p => /^sponsored products\b/i.test(p))
  const isSB = products.every(p => /^sponsored brands\b/i.test(p))
  if (!isSP && !isSB) {
    return fail(`it needs one ad product per file, either Sponsored Products or Sponsored Brands. Found: ${products.map(p => p || '(blank)').join(', ')}.`)
  }
  if (kind === 'converted product') {
    const missingConverted = missing(isSP ? REQUIRED_CONVERTED_SP : REQUIRED_CONVERTED_SB)
    if (missingConverted.length > 0) return fail(`it is missing: ${missingConverted.join(', ')}. Add them in the report builder and export it again.`)
  }

  const numericHeaders = Object.entries(COPIED)
    .filter(([column, header]) => column !== 'bidding_strategy' && present.has(norm(header)))
    .map(([, header]) => header)
  for (const [i, get] of table.entries()) {
    if (!get('Campaign name')) return fail(`row ${i + 1} has no campaign name.`)
    if (!ONE_DAY.test(get('Date'))) return fail(`row ${i + 1} has "${get('Date')}" as its date. Each row must cover a single day.`)
    for (const header of numericHeaders) {
      const value = get(header)
      if (!isBlank(value) && parseNumeric(value) === null) return fail(`row ${i + 1} has "${value}" under ${header}, which is not a number.`)
    }
  }

  const grainError = duplicateGrain(kind, table)
  if (grainError) return fail(grainError)

  if (kind === 'converted product') {
    if (isSP) return { ...TARGETS[kind], rows: convertedSpRows(table) }
    const relevance = new Map(table.map(get => [get('Product relevance'), attributionType(get('Product relevance'))]))
    const unknown = [...relevance].filter(([, type]) => type === null).map(([value]) => value || '(blank)')
    if (unknown.length > 0) return fail(`it has Product relevance values the loader does not know: ${unknown.join(', ')}.`)
    return {
      reportType: 'sb_attributed_purchases',
      tableName: 'purchased_product_report',
      rows: table.map(get => convertedSbRow(get, relevance.get(get('Product relevance')) as string)),
    }
  }

  const statusOk = table.every(get => STATUS_VALUES.has(get('Campaign delivery status').toUpperCase()))
  const targetingTypeOk = table.every(get => TARGETING_TYPE_VALUES.has(get('Targeting type')))

  const adapted = table.map(get => {
    const out: RawRow = {
      campaign_name: get('Campaign name'),
      date: get('Date'),
      ad_type: isSP ? 'SP' : adTypeFromName(get('Campaign name')),
    }
    for (const [column, header] of Object.entries(COPIED)) {
      if (present.has(norm(header))) out[column] = isBlank(get(header)) ? '' : get(header)
    }
    if (isSB) out.cost_type = get('Campaign cost type')
    addRates(out, isSP && kind === 'campaign')

    if (kind === 'campaign') {
      // The route tells SP and SB campaign files apart by this column.
      if (isSP) out.program_type = 'Sponsored Products'
      if (statusOk) out.status = get('Campaign delivery status').toUpperCase()
      if (targetingTypeOk) out.targeting_type = get('Targeting type')
    } else {
      const matchType = get('Targeting match type').toUpperCase()
      out.ad_group_name = get('Ad group name')
      out.targeting = get('Targeting')
      // Product and auto targets are stored as "-"; match_type is part of the row's key.
      out.match_type = KEYWORD_MATCH_TYPES.has(matchType) ? matchType : '-'
      if (kind === 'search term') out.customer_search_term = get('Search term')
    }
    return out
  })

  return { ...TARGETS[kind], ...(isSB && kind !== 'campaign' ? { hint: 'SB' } : {}), rows: adapted }
}

type Get = (header: string) => string

const adTypeFromName = (campaignName: string) => campaignName.toUpperCase().startsWith('SBV') ? 'SBV' : 'SB'

// An extra breakdown (placement, ad, device) splits a day into several rows, and the upsert
// would keep only the last one. Campaign files must be unique; targeting and search term files
// contain a handful of genuine repeats, so only a clear pattern is refused. Converted product
// rows are summed instead.
function duplicateGrain(kind: Kind, table: Get[]): string | null {
  if (kind === 'converted product') return null
  const grain = {
    'campaign':    ['Date'],
    'targeting':   ['Date', 'Targeting', 'Targeting match type'],
    'search term': ['Date', 'Targeting', 'Targeting match type', 'Search term'],
  }[kind]
  const seen = new Set<string>()
  let repeats = 0
  for (const get of table) {
    const key = JSON.stringify([
      get('Campaign ID') || get('Campaign name'),
      ...(kind === 'campaign' ? [] : [get('Ad group ID') || get('Ad group name')]),
      ...grain.map(get),
    ])
    if (seen.has(key)) repeats++
    seen.add(key)
  }
  const allowed = kind === 'campaign' ? 0 : Math.max(5, table.length * 0.01)
  return repeats > allowed
    ? `${repeats} rows repeat the same ${kind} and day. Remove extra breakdowns such as placement or ad, then export it again.`
    : null
}

// Recomputes every rate from its base metrics (formulas verified against stored rows).
// Legacy SP campaign exports report 0 for a rate with no base; every other export leaves it blank.
function addRates(out: RawRow, zeroWhenNoBase: boolean) {
  const n = (column: string) => parseNumeric(out[column] ?? '')
  const rate = (column: string, top: string, bottom: string, scale: number, empty = '') => {
    const a = n(top)
    const b = n(bottom)
    if (a === null || b === null) return
    out[column] = b > 0 ? String((scale * a) / b) : empty
  }
  const empty = zeroWhenNoBase ? '0' : ''
  rate('ctr',  'clicks',    'impressions', 100, empty)
  rate('cpc',  'spend',     'clicks',        1, empty)
  rate('acos', 'spend',     'sales_7d',    100, empty)
  rate('roas', 'sales_7d',  'spend',         1, empty)
  rate('cvr',  'orders_7d', 'clicks',      100)
  rate('acos_click', 'spend',       'sales_click', 100)
  rate('roas_click', 'sales_click', 'spend',         1)
  rate('ntb_sales_pct',  'ntb_sales_14d',  'sales_7d',  100)
  rate('ntb_orders_pct', 'ntb_orders_14d', 'orders_7d', 100)
  rate('ntb_units_pct',  'ntb_units_14d',  'units_7d',  100)
  rate('ntb_order_rate', 'ntb_orders_14d', 'clicks',    100)
  rate('vcpm', 'spend', 'viewable_impressions', 1000)
  rate('vctr', 'clicks', 'viewable_impressions', 100)
  rate('view_through_rate',     'viewable_impressions', 'impressions', 100)
  rate('five_second_view_rate', 'five_second_views',    'impressions', 100)
  rate('atcr_14d',              'atc_14d',              'impressions', 100)
}

// SP: purchased_product_report holds only purchases of OTHER products (halo). Rows are summed to
// the table's key, because ad group or target breakdowns share one key.
function convertedSpRows(table: Get[]): RawRow[] {
  const groups = new Map<string, { row: RawRow; sales: number; orders: number; units: number }>()
  for (const get of table) {
    const advertised = get('Advertised product ID')
    const purchased = get('Converted product ID')
    if (!purchased || advertised === purchased) continue
    const key = JSON.stringify([get('Campaign name'), get('Date'), advertised, purchased])
    let group = groups.get(key)
    if (!group) {
      group = {
        row: {
          campaign_name: get('Campaign name'),
          date: get('Date'),
          advertised_sku: get('Advertised product SKU'),
          advertised_asin: advertised,
          purchased_asin: purchased,
        },
        sales: 0, orders: 0, units: 0,
      }
      groups.set(key, group)
    }
    group.sales  += parseNumeric(get('Sales (halo)')) ?? 0
    group.orders += parseNumeric(get('Purchases (halo)')) ?? 0
    group.units  += parseNumeric(get('Units sold (halo)')) ?? 0
  }
  return [...groups.values()].map(g => ({
    ...g.row,
    sales_7d: String(Math.round(g.sales * 100) / 100),
    other_sku_orders: String(g.orders),
    units_7d: String(g.units),
  }))
}

function attributionType(relevance: string): string | null {
  if (/halo/i.test(relevance)) return 'Brand Halo'
  if (/promoted/i.test(relevance)) return 'Promoted'
  return null
}

// SB: mapSbAttributedPurchases sums these per campaign, day, product and attribution type.
function convertedSbRow(get: Get, attribution: string): RawRow {
  return {
    campaign_name: get('Campaign name'),
    date: get('Date'),
    purchased_asin: get('Converted product ID'),
    attribution_type: attribution,
    cost_type: get('Campaign cost type'),
    sales_14d:  get('Sales'),
    orders_14d: get('Purchases'),
    units_14d:  get('Units sold'),
    ntb_sales_14d:  get('Sales (new to brand)'),
    ntb_orders_14d: get('Purchases (new to brand)'),
    ntb_units_14d:  get('Units sold (new to brand)'),
    sales_click:  get('Sales from clicks'),
    orders_click: get('Purchases from clicks'),
    units_click:  get('Units sold from clicks'),
  }
}

// Runs after the mappers, on unified files only. The mappers emit null for every column a file
// lacks, and the upsert would write that null over stored data. Dropping the column from every
// row leaves the stored value alone. The same columns go from all rows, because a batch upsert
// needs one shape. A rate the file's own numbers produced as null (no clicks) is still written.
const DERIVED_ALWAYS = new Set(['ctr', 'cpc', 'acos', 'roas', 'cvr'])

export function dropAbsentColumns<T extends Record<string, unknown>>(rows: T[]): T[] {
  if (rows.length === 0) return rows
  const absent = Object.keys(rows[0]).filter(k =>
    !k.startsWith('_') && !DERIVED_ALWAYS.has(k) && rows.every(r => r[k] === null))
  return rows.map(r => {
    const copy = { ...r }
    for (const k of absent) delete copy[k]
    return copy
  })
}
