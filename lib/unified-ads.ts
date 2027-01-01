import Papa from 'papaparse'
import type { RawRow } from './mappers/types'
import { norm, parseNumeric } from './mappers/types'
import type { AmazonIds } from './amazon-ids'

// INB-236 — Amazon unified ads reports (the replacement for the sponsored ads reports
// Amazon closes on 2027-01-31).
//
// One unified file is translated into rows keyed by OUR column names, then runs through the
// existing sponsored-ads mappers, FK resolution and upsert keys. The legacy exports never
// enter this module (adaptUnifiedAdsFile returns null for them).
//
// Rules that protect stored data:
//   • campaigns.campaign_id / ad_groups.ad_group_id hold NAMES. Unified files also carry
//     numeric Amazon IDs; storing those as campaign_id would create a second copy of every campaign,
//     so they are returned separately (ids) and used only to recognise renames (INB-240).
//   • A file without a daily Date column is rejected (three of Amazon's four templates default
//     to one total per date range, which would land a whole period on one day).
//   • A column the file does not carry is never written (dropAbsentColumns), so a re-load of
//     the last 30 days cannot blank stored values such as top_of_search_is.
//   • Rates are recomputed from the base metrics, in the percent-as-number scale the tables
//     already use, so the file's own percent formatting cannot shift them by 100x.
//
// Header names and values were confirmed against real exports for 2026-11-21..2026-12-20.
//
// One exported file mixes ad products. splitUnifiedAdsFile (run by the upload page) cuts it into
// one file per ad product, because each is a separate report in the tracker; the server accepts
// only single-product files.

export type UnifiedAdsResult =
  | { error: string }
  // omit: columns this file cannot supply, which the mapper would otherwise write as 0.
  | { reportType: string; tableName: string; hint?: string; rows: RawRow[]; ids: AmazonIds; omit?: string[]; notes?: string[] }

type Kind = 'campaign' | 'targeting' | 'search term' | 'converted product'

const TARGETS: Record<Kind, { reportType: string; tableName: string }> = {
  'campaign':          { reportType: 'sp_campaign_performance',  tableName: 'sp_campaign_performance' },
  'targeting':         { reportType: 'sp_targeting_report',      tableName: 'sp_targeting_report' },
  'search term':       { reportType: 'sp_search_term_report',    tableName: 'sp_search_term_report' },
  'converted product': { reportType: 'purchased_product_report', tableName: 'purchased_product_report' },
}

const TRAFFIC = ['Impressions', 'Clicks', 'Total cost', 'Sales', 'Purchases']

const REQUIRED: Record<Kind, string[]> = {
  'campaign':          ['Campaign ID', 'Campaign name', ...TRAFFIC],
  'targeting':         ['Campaign ID', 'Campaign name', 'Ad group ID', 'Ad group name', 'Targeting', 'Targeting match type', ...TRAFFIC, 'Units sold'],
  'search term':       ['Campaign ID', 'Campaign name', 'Ad group ID', 'Ad group name', 'Search term', 'Targeting', 'Targeting match type', ...TRAFFIC, 'Units sold'],
  'converted product': ['Campaign ID', 'Campaign name', 'Converted product ID'],
}
const REQUIRED_CONVERTED_SP = ['Advertised product ID', 'Sales (halo)', 'Purchases (halo)', 'Units sold (halo)']
// All summed by the SB mapper, where a missing column would read as 0 and overwrite real values.
const REQUIRED_CONVERTED_SB = [
  'Sales', 'Purchases', 'Units sold',
  'Sales (halo)', 'Purchases (halo)', 'Units sold (halo)',
  'Sales (new to brand)', 'Purchases (new to brand)', 'Units sold (new to brand)',
]
const FROM_CLICKS: Record<string, string> = {
  sales_click:  'Sales from clicks',
  orders_click: 'Purchases from clicks',
  units_click:  'Units sold from clicks',
}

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
  ...FROM_CLICKS,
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

export const isUnifiedAdsFile = (headers: string[]) => isUnified(new Set(headers.map(norm)))

const isBlank = (v: string) => v === '' || v === '-' || v === '—'

type Get = (header: string) => string

const toTable = (rows: RawRow[]): Get[] => rows.map(row => {
  const values: Record<string, string> = {}
  for (const [k, v] of Object.entries(row)) values[norm(k)] = (v ?? '').trim()
  return (header: string) => values[norm(header)] ?? ''
})

type Product = 'SP' | 'SB' | 'SD'

// From the Ad product column when the file has one (null when it is a product we do not load),
// else from the campaign name prefix, the convention every campaign must follow (CLAUDE.md).
function productOf(get: Get, hasColumn: boolean): Product | null {
  if (hasColumn) {
    const value = get('Ad product')
    if (/^sponsored products\b/i.test(value)) return 'SP'
    if (/^sponsored brands\b/i.test(value)) return 'SB'
    if (/^sponsored display\b/i.test(value)) return 'SD'
    return null
  }
  const name = get('Campaign name').toUpperCase()
  return name.startsWith('SB') ? 'SB' : name.startsWith('SD') ? 'SD' : 'SP'
}

// Amazon fills new-to-brand for Sponsored Brands and Display only, so a value on a row the name
// says is Sponsored Products means the campaign breaks the naming convention.
const misnamed = (table: Get[], hasColumn: boolean): string | undefined => hasColumn ? undefined :
  table.find(get => productOf(get, false) === 'SP' && !isBlank(get('Purchases (new to brand)')))?.('Campaign name')

// Search term files add "(Other)" rows (impressions that got no click) and rows with a blank term.
// The legacy report had neither, and storing them would double search term impressions.
const hasRealTerm = (get: Get) => !['', '(other)'].includes(get('Search term').toLowerCase())

/** Cuts a mixed unified export into one CSV per ad product. Null = upload the file as it is. */
export function splitUnifiedAdsFile(headers: string[], rows: RawRow[]): { label: string; csv: string }[] | null {
  const present = new Set(headers.map(norm))
  if (!isUnified(present)) return null
  const hasColumn = present.has('ad_product')
  const table = toTable(rows)
  // Left whole, these reach the server's checks, which explain what is wrong.
  if (misnamed(table, hasColumn)) return null
  const products = table.map(get => productOf(get, hasColumn))
  if (products.includes(null) || new Set(products).size < 2) return null

  const productHeader = headers.find(h => norm(h) === 'ad_product') ?? 'Ad product'
  const fields = hasColumn ? headers : [...headers, productHeader]
  // "(Other)" is two thirds of a search term export; the server would leave it out anyway.
  const isOther = (get: Get) => get('Search term').toLowerCase() === '(other)'
  return ([['SP', 'Sponsored Products'], ['SB', 'Sponsored Brands']] as const).flatMap(([product, label]) => {
    const part = rows.filter((_, i) => products[i] === product && !isOther(table[i]))
    if (part.length === 0) return []
    return [{ label, csv: Papa.unparse({ fields, data: part.map(row => fields.map(f => f === productHeader ? label : row[f] ?? '')) }) }]
  })
}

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
  const missingBase = missing(REQUIRED[kind])
  if (missingBase.length > 0) return fail(`it is missing: ${missingBase.join(', ')}. Add them in the report builder and export it again.`)

  const allRows = toTable(rows)
  const hasColumn = present.has('ad_product')
  const wrongName = misnamed(allRows, hasColumn)
  if (wrongName) {
    return fail(`campaign "${wrongName}" has new-to-brand figures but its name does not start with SB or SD. Rename it or add the Ad product column.`)
  }
  const products = new Set(allRows.map(get => productOf(get, hasColumn)))
  const isSP = products.size === 1 && products.has('SP')
  const isSB = products.size === 1 && products.has('SB')
  if (!isSP && !isSB) {
    const found = [...new Set(allRows.map(get => hasColumn ? get('Ad product') || '(blank)' : String(productOf(get, false))))]
    return fail(`it needs one ad product per file, either Sponsored Products or Sponsored Brands. Found: ${found.join(', ')}.`)
  }
  const table = kind === 'search term' ? allRows.filter(hasRealTerm) : allRows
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
  const ids = amazonIds(table, kind === 'targeting' || kind === 'search term')
  if (typeof ids === 'string') return fail(ids)

  if (kind === 'converted product') {
    if (isSP) return { ...TARGETS[kind], ids, rows: convertedSpRows(table) }
    return {
      reportType: 'sb_attributed_purchases',
      tableName: 'purchased_product_report',
      ids,
      rows: table.flatMap(convertedSbRows),
      omit: Object.entries(FROM_CLICKS).filter(([, header]) => !present.has(norm(header))).map(([column]) => column),
    }
  }

  const statusOk = table.every(get => STATUS_VALUES.has(get('Campaign delivery status').toUpperCase()))
  const targetingTypeOk = table.every(get => TARGETING_TYPE_VALUES.has(get('Targeting type')))

  const translated = table.map(get => {
    const out: RawRow = {
      campaign_name: get('Campaign name'),
      date: get('Date'),
      ad_type: isSP ? 'SP' : adTypeFromName(get('Campaign name')),
    }
    for (const [column, header] of Object.entries(COPIED)) {
      // Amazon reports viewable impressions as 0 for Sponsored Products, meaning not measured.
      if (isSP && column === 'viewable_impressions') continue
      if (present.has(norm(header))) out[column] = isBlank(get(header)) ? '' : get(header)
    }
    if (isSB) out.cost_type = get('Campaign cost type')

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
      if (kind === 'search term') {
        // The legacy report wrote ASINs in lower case; the term is part of the row's key.
        out.customer_search_term = get('Search term').toLowerCase()
      }
    }
    return out
  })

  const adapted = kind === 'search term' ? sumMatchTypes(translated) : translated
  for (const row of adapted) {
    addRates(row, isSP && kind === 'campaign')
    // The legacy SP targeting report gives a CPC of 0, not blank, to targets without clicks.
    if (isSP && kind === 'targeting' && row.cpc === '') row.cpc = '0'
  }

  const skipped = kind === 'search term' ? allRows.filter(get => !hasRealTerm(get)) : []
  const [spend, clicks, sales] = ['Total cost', 'Clicks', 'Sales']
    .map(header => skipped.reduce((sum, get) => sum + (parseNumeric(get(header)) ?? 0), 0))
  return {
    ...TARGETS[kind],
    ...(isSB && kind !== 'campaign' ? { hint: 'SB' } : {}),
    ids,
    rows: adapted,
    ...(spend > 0 || clicks > 0 || sales > 0
      ? { notes: [`[info] Left out rows where Amazon gives no search term ($${spend.toFixed(2)} spend, ${clicks} clicks, $${sales.toFixed(2)} sales).`] }
      : {}),
  }
}

const adTypeFromName = (campaignName: string) => campaignName.toUpperCase().startsWith('SBV') ? 'SBV' : 'SB'

// Pairs every name with Amazon's ID (exported as ="123" so that Excel keeps the digits). Returns the
// reason when a name and an ID do not match one to one, because rows are stored per name.
function amazonIds(table: Get[], withAdGroups: boolean): AmazonIds | string {
  const ids: AmazonIds = { campaigns: new Map(), adGroups: new Map() }
  const read = (get: Get, header: string) => get(header).replace(/^="?|"$/g, '')
  const pair = (names: Map<string, string>, seen: Map<string, string>, name: string, id: string, label: string) => {
    if (!/^\d+$/.test(id)) return `"${id}" under ${label} ID for "${name}" is not a whole number. Upload the file as Amazon exported it, without saving it in Excel first.`
    if ((names.get(name) ?? id) !== id) return `the ${label.toLowerCase()} name "${name}" belongs to two different IDs. Rename one of them in Amazon, then export it again.`
    if ((seen.get(id) ?? name) !== name) return `the ${label.toLowerCase()} ID ${id} has two different names, "${seen.get(id)}" and "${name}". Export it again.`
    names.set(name, id)
    seen.set(id, name)
    return null
  }
  const campaignNames = new Map<string, string>()
  const adGroupNames = new Map<string, Map<string, string>>()
  for (const get of table) {
    const campaign = get('Campaign name')
    const error = pair(ids.campaigns, campaignNames, campaign, read(get, 'Campaign ID'), 'Campaign')
    if (error) return error
    if (!withAdGroups) continue
    if (!ids.adGroups.has(campaign)) {
      ids.adGroups.set(campaign, new Map())
      adGroupNames.set(campaign, new Map())
    }
    const adGroupError = pair(ids.adGroups.get(campaign)!, adGroupNames.get(campaign)!, get('Ad group name'), read(get, 'Ad group ID'), 'Ad group')
    if (adGroupError) return adGroupError
  }
  return ids
}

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

// sp_search_term_report's key has no match type, so one search that matched the same keyword as
// both exact and phrase would keep only its last row. Add them up under the match type with the
// most spend. Runs before the rates are computed.
function sumMatchTypes(rows: RawRow[]): RawRow[] {
  const metrics = Object.keys(COPIED).filter(column => column !== 'bidding_strategy')
  const groups = new Map<string, { row: RawRow; topSpend: number }>()
  for (const row of rows) {
    const key = JSON.stringify([row.campaign_name, row.ad_group_name, row.date, row.customer_search_term, row.targeting])
    const spend = parseNumeric(row.spend) ?? 0
    const group = groups.get(key)
    if (!group) {
      groups.set(key, { row: { ...row }, topSpend: spend })
      continue
    }
    for (const column of metrics) {
      const a = parseNumeric(group.row[column] ?? '')
      const b = parseNumeric(row[column] ?? '')
      if (a !== null || b !== null) group.row[column] = String(Math.round(((a ?? 0) + (b ?? 0)) * 100) / 100)
    }
    if (spend > group.topSpend) {
      group.row.match_type = row.match_type
      group.topSpend = spend
    }
  }
  return [...groups.values()].map(g => g.row)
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
  // The rows without halo sales are other combinations than the legacy report's zero rows (none of
  // 1,717 matched a legacy key in 30 days), so they would only add empty rows.
  return [...groups.values()].filter(g => g.sales || g.orders || g.units).map(g => ({
    ...g.row,
    sales_7d: String(Math.round(g.sales * 100) / 100),
    other_sku_orders: String(g.orders),
    units_7d: String(g.units),
  }))
}

// SB: mapSbAttributedPurchases sums these per campaign, day, product and attribution type. The
// halo columns hold the brand-halo share of each total and the rest is promoted. New-to-brand is
// not split by Amazon; it goes with the promoted share if there is one (no real row had both).
function convertedSbRows(get: Get): RawRow[] {
  const n = (header: string) => parseNumeric(get(header)) ?? 0
  const halo = { sales: n('Sales (halo)'), orders: n('Purchases (halo)'), units: n('Units sold (halo)') }
  const promoted = { sales: n('Sales') - halo.sales, orders: n('Purchases') - halo.orders, units: n('Units sold') - halo.units }
  const shares = ([['Promoted', promoted], ['Brand Halo', halo]] as const)
    .filter(([, share]) => share.orders || share.units || Math.abs(share.sales) >= 0.005)
  return shares.map(([attribution, share], i) => ({
    campaign_name: get('Campaign name'),
    date: get('Date'),
    purchased_asin: get('Converted product ID'),
    attribution_type: attribution,
    cost_type: get('Campaign cost type'),
    sales_14d:  share.sales.toFixed(2),
    orders_14d: String(share.orders),
    units_14d:  String(share.units),
    ...(i === 0 ? {
      ntb_sales_14d:  get('Sales (new to brand)'),
      ntb_orders_14d: get('Purchases (new to brand)'),
      ntb_units_14d:  get('Units sold (new to brand)'),
      ...Object.fromEntries(Object.entries(FROM_CLICKS).map(([column, header]) => [column, get(header)])),
    } : {}),
  }))
}

// Runs after the mappers, on unified files only. The mappers emit null for every column a file
// lacks, and the upsert would write that null over stored data. Dropping the column from every
// row leaves the stored value alone. The same columns go from all rows, because a batch upsert
// needs one shape. A rate the file's own numbers produced as null (no clicks) is still written.
const DERIVED_ALWAYS = new Set(['ctr', 'cpc', 'acos', 'roas', 'cvr'])

export function dropAbsentColumns<T extends Record<string, unknown>>(rows: T[], omit: string[] = []): T[] {
  if (rows.length === 0) return rows
  const absent = Object.keys(rows[0]).filter(k => omit.includes(k) ||
    (!k.startsWith('_') && !DERIVED_ALWAYS.has(k) && rows.every(r => r[k] === null)))
  return rows.map(r => {
    const copy = { ...r }
    for (const k of absent) delete copy[k]
    return copy
  })
}
