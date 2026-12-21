// INB-236 — Amazon unified ads reports. Header names and values follow the real exports for
// 2026-11-21..2026-12-20.
import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'

const BRAND = '47a96175-ed58-4104-a2ff-c925d6143309'

// ── Database double: records every write, answers every lookup with "not found" ──────────────
type Row = Record<string, unknown>
const writes: { table: string; rows: Row[] }[] = []
const db = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const wantsObject = (req.headers.accept ?? '').includes('vnd.pgrst.object')
  const send = (s: number, b: unknown) => { res.statusCode = s; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(b)) }
  if (req.method === 'GET') return wantsObject ? send(406, { code: 'PGRST116', message: 'zero rows' }) : send(200, [])
  let raw = ''
  req.on('data', c => { raw += c })
  req.on('end', () => {
    const table = url.pathname.split('/rest/v1/')[1] ?? ''
    if (req.method === 'POST' && !table.startsWith('rpc/')) {
      const body = JSON.parse(raw || '[]')
      writes.push({ table, rows: Array.isArray(body) ? body : [body] })
    }
    return wantsObject ? send(201, { id: '11111111-0000-4000-8000-000000000001' }) : send(201, [])
  })
})
await new Promise<void>(resolve => db.listen(0, '127.0.0.1', resolve))
db.unref()
after(() => db.close())
process.env.NEXT_PUBLIC_SUPABASE_URL = `http://127.0.0.1:${(db.address() as { port: number }).port}`
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-dummy-key'
const { POST } = await import('../app/api/ingest/route.ts')
const { uploadParts, mergeResults } = await import('../lib/upload/ingest-parts.ts')
const { parseCSV } = await import('../lib/csv-parser.ts')
const { deriveBannerTone } = await import('../lib/upload/banner-tone.ts')

beforeEach(() => { writes.length = 0 })

const csv = (rows: Record<string, string>[]) => {
  const headers = Object.keys(rows[0])
  const cell = (v: string) => `"${v.replaceAll('"', '""')}"`
  return [headers.map(cell).join(','), ...rows.map(r => headers.map(h => cell(r[h] ?? '')).join(','))].join('\n')
}
async function upload(rows: Record<string, string>[], extra: Record<string, string> = {}) {
  const body = new FormData()
  body.append('file', new File([csv(rows)], 'unified.csv', { type: 'text/csv' }))
  body.append('brand_id', BRAND)
  for (const [k, v] of Object.entries(extra)) body.append(k, v)
  const res = await POST(new Request('http://localhost/api/ingest', { method: 'POST', body }))
  return { status: res.status, json: await res.json() as Row }
}
const stored = (table: string) => writes.filter(w => w.table === table).flatMap(w => w.rows)
const reportKey = () => stored('report_ingestion_log')[0]?.report_key
const without = (row: Record<string, string>, ...keys: string[]) =>
  Object.fromEntries(Object.entries(row).filter(([k]) => !keys.includes(k)))

const SP_NAME = 'SP.NB.KT - Dish - Exact'
const base = {
  'Date': '2026-12-10', 'Ad product': 'Sponsored Products',
  'Campaign ID': '412345678901234567', 'Campaign name': SP_NAME,
  'Impressions': '1,000', 'Clicks': '10', 'Total cost': '$12.50',
  'Sales': '$50.00', 'Purchases': '2', 'Units sold': '3',
}
const target = { ...base, 'Ad group ID': '998877', 'Ad group name': 'Dish AG', 'Targeting': 'dish detergent', 'Targeting match type': 'Exact' }
const term = { ...target, 'Search term': 'best dish detergent' }
const converted = {
  'Date': '2026-12-10', 'Ad product': 'Sponsored Products', 'Campaign ID': '412345678901234567', 'Campaign name': SP_NAME,
  'Advertised product ID': 'B0CYN6VF19', 'Converted product ID': 'B09B7WLWW3',
  'Sales': '$22.00', 'Purchases': '1', 'Units sold': '1',
  'Sales (halo)': '$22.00', 'Purchases (halo)': '1', 'Units sold (halo)': '1',
}
const sb = { 'Ad product': 'Sponsored Brands', 'Campaign name': 'SBV.NB.KT - Laundry' }
const convertedSb = {
  ...converted, ...sb, 'Advertised product ID': '',
  'Sales (halo)': '0.00', 'Purchases (halo)': '0', 'Units sold (halo)': '0',
  'Sales (new to brand)': '$22.00', 'Purchases (new to brand)': '1', 'Units sold (new to brand)': '1',
  'Sales from clicks': '$22.00', 'Purchases from clicks': '1', 'Units sold from clicks': '1',
}

// ── Each file reaches the right table and report ─────────────────────────────────────────────

test('SP campaign: stored under the SP campaign report with the metrics renamed', async () => {
  const { status, json } = await upload([base])
  assert.equal(status, 200, JSON.stringify(json))
  const [row] = stored('sp_campaign_performance')
  assert.equal(row.ad_type, 'SP')
  assert.equal(row.report_date, '2026-12-10')
  assert.deepEqual(
    [row.impressions, row.clicks, row.spend, row.sales_7d, row.orders_7d, row.units_7d],
    [1000, 10, 12.5, 50, 2, 3])
  assert.equal(reportKey(), 'sp_campaign_performance')
})

test('SB campaign: tagged SBV with the 14-day window, under the SB campaign report', async () => {
  await upload([{ ...base, ...sb }])
  const [row] = stored('sp_campaign_performance')
  assert.equal(row.ad_type, 'SBV')
  assert.equal(row.attribution_window, 14)
  assert.equal(reportKey(), 'sb_campaign_performance')
})

test('targeting with a Date column goes to the targeting table, never the campaign table', async () => {
  const { status, json } = await upload([target])
  assert.equal(status, 200, JSON.stringify(json))
  assert.equal(stored('sp_campaign_performance').length, 0)
  const [row] = stored('sp_targeting_report')
  assert.equal(row.targeting, 'dish detergent')
  assert.equal(row.match_type, 'EXACT')
  assert.equal(reportKey(), 'sp_targeting')
})

test('SB targeting: SB even when the campaign name has no SB prefix', async () => {
  await upload([{ ...target, ...sb, 'Campaign name': 'Brand store spotlight' }])
  assert.equal(stored('sp_targeting_report')[0].ad_type, 'SB')
  assert.equal(reportKey(), 'sb_keyword')
})

test('search term goes to the search term table, never the campaign table', async () => {
  const { status, json } = await upload([term])
  assert.equal(status, 200, JSON.stringify(json))
  assert.equal(stored('sp_campaign_performance').length, 0)
  assert.equal(stored('sp_search_term_report')[0].customer_search_term, 'best dish detergent')
  assert.equal(reportKey(), 'sp_search_term')
})

test('SP converted product: halo purchases only, summed to the stored key', async () => {
  const { status, json } = await upload([
    converted,
    { ...converted, 'Sales (halo)': '$10.10', 'Purchases (halo)': '1', 'Units sold (halo)': '2' },
    { ...converted, 'Converted product ID': 'B0CYN6VF19', 'Sales (halo)': '0', 'Purchases (halo)': '0', 'Units sold (halo)': '0' },
  ])
  assert.equal(status, 200, JSON.stringify(json))
  const rows = stored('purchased_product_report')
  assert.equal(rows.length, 1)
  assert.deepEqual([rows[0].sales_7d, rows[0].other_sku_orders, rows[0].units_7d], [32.1, 2, 3])
  assert.equal(reportKey(), 'sp_purchased_product')
})

test('SB converted product: promoted and halo stay separate rows', async () => {
  const { status, json } = await upload([
    convertedSb,
    { ...convertedSb, 'Sales (halo)': '$22.00', 'Purchases (halo)': '1', 'Units sold (halo)': '1' },
    // Amazon lists products with no sales at all; the legacy report did not.
    { ...convertedSb, 'Converted product ID': '(Other)', 'Sales': '0.00', 'Purchases': '0', 'Units sold': '0' },
  ])
  assert.equal(status, 200, JSON.stringify(json))
  const rows = stored('purchased_product_report')
  assert.deepEqual(rows.map(r => r.attribution_type).sort(), ['Brand Halo', 'Promoted'])
  assert.equal(rows[0].ntb_sales_14d, 22)
  assert.equal(reportKey(), 'sb_attributed_purchases')
})

test('an SB converted product row with both shares is stored as two rows that add up', async () => {
  await upload([{ ...convertedSb, 'Sales': '64.10', 'Purchases': '3', 'Units sold': '4', 'Sales (halo)': '22.00', 'Purchases (halo)': '1', 'Units sold (halo)': '1' }])
  const rows = stored('purchased_product_report')
  assert.deepEqual(rows.map(r => [r.attribution_type, r.sales_14d, r.orders_14d, r.units_14d]),
    [['Promoted', 42.1, 2, 3], ['Brand Halo', 22, 1, 1]])
})

test('without the Ad product column, the campaign name prefix decides', async () => {
  const { status, json } = await upload([without({ ...target, ...sb, 'Purchases (new to brand)': '0' }, 'Ad product')])
  assert.equal(status, 200, JSON.stringify(json))
  assert.equal(stored('sp_targeting_report')[0].ad_type, 'SBV')
  assert.equal(reportKey(), 'sb_keyword')
})

test('a campaign file without Units sold loads and leaves stored units alone', async () => {
  const { status, json } = await upload([without(base, 'Units sold')])
  assert.equal(status, 200, JSON.stringify(json))
  assert.ok(!('units_7d' in stored('sp_campaign_performance')[0]))
})

test('SB converted product without from-clicks columns leaves the stored click figures alone', async () => {
  const { status, json } = await upload([without(convertedSb, 'Sales from clicks', 'Purchases from clicks', 'Units sold from clicks')])
  assert.equal(status, 200, JSON.stringify(json))
  const [row] = stored('purchased_product_report')
  assert.ok(!('sales_click' in row) && !('orders_click' in row) && !('units_click' in row))
  assert.equal(row.sales_14d, 22)
})

test('search terms are stored in lower case, so ASIN rows update the ones already there', async () => {
  await upload([{ ...term, 'Search term': 'B09B7WLWW3', 'Targeting': 'substitutes', 'Targeting match type': 'TARGETING_EXPRESSION_PREDEFINED' }])
  const [row] = stored('sp_search_term_report')
  assert.equal(row.customer_search_term, 'b09b7wlww3')
  assert.equal(row.match_type, '-')
})

test('"(Other)" and blank search terms are left out, and the skipped spend is reported', async () => {
  const { json } = await upload([
    term,
    { ...term, 'Search term': '(Other)', 'Clicks': '0', 'Total cost': '0', 'Sales': '0', 'Purchases': '0', 'Units sold': '0' },
    { ...term, 'Search term': '', 'Total cost': '3.19' },
  ])
  assert.deepEqual(stored('sp_search_term_report').map(r => r.customer_search_term), ['best dish detergent'])
  assert.match(String(json.parse_errors), /^\[info\] .*\$3\.19/)
})

test('one search matched as both exact and phrase is added up, not overwritten', async () => {
  await upload([
    { ...term, 'Clicks': '56', 'Total cost': '114.26', 'Sales': '549.13', 'Purchases': '20', 'Units sold': '21' },
    { ...term, 'Targeting match type': 'PHRASE', 'Clicks': '15', 'Total cost': '27.40', 'Sales': '140.48', 'Purchases': '5', 'Units sold': '5' },
  ])
  const rows = stored('sp_search_term_report')
  assert.equal(rows.length, 1)
  assert.deepEqual([rows[0].match_type, rows[0].clicks, rows[0].spend, rows[0].sales_7d, rows[0].orders_7d], ['EXACT', 71, 141.66, 689.61, 25])
  assert.equal((rows[0].cpc as number).toFixed(4), (141.66 / 71).toFixed(4))
})

test('Sponsored Products details follow what the legacy reports stored', async () => {
  await upload([{ ...base, 'Viewable impressions': '0' }])
  assert.ok(!('viewable_impressions' in stored('sp_campaign_performance')[0]), 'not measured for SP')
  await upload([{ ...target, 'Clicks': '0', 'Total cost': '0', 'Sales': '0', 'Purchases': '0', 'Units sold': '0' }])
  assert.equal(stored('sp_targeting_report')[0].cpc, 0)
  await upload([converted, { ...converted, 'Converted product ID': 'B0DC21PZ1C', 'Sales (halo)': '0.00', 'Purchases (halo)': '0', 'Units sold (halo)': '0' }])
  assert.deepEqual(stored('purchased_product_report').map(r => r.purchased_asin), ['B09B7WLWW3'])
})

// ── One mixed export becomes one upload per ad product ───────────────────────────────────────

const mixed = [target, { ...target, ...sb, 'Purchases (new to brand)': '0' }, { ...target, 'Campaign name': 'SD.CO.PT - Dish', 'Purchases (new to brand)': '0' }]
  .map(row => ({ 'Purchases (new to brand)': '', ...without(row, 'Ad product') }))
const asFile = (rows: Record<string, string>[]) => new File([csv(rows)], 'Targeting.csv', { type: 'text/csv' })

test('a mixed export is sent as Sponsored Products then Sponsored Brands, without Display', async () => {
  const parts = await uploadParts(asFile(mixed))
  assert.deepEqual(parts.map(p => p.label), ['Sponsored Products', 'Sponsored Brands'])
  for (const part of parts) {
    const { rows } = parseCSV(await part.file.text())
    const { status, json } = await upload(rows)
    assert.equal(status, 200, JSON.stringify(json))
  }
  assert.deepEqual(stored('sp_targeting_report').map(r => r.ad_type), ['SP', 'SBV'])
  assert.deepEqual(stored('report_ingestion_log').map(r => r.report_key), ['sp_targeting', 'sb_keyword'])
})

test('any other file is sent whole, including a mixed one the server has to explain', async () => {
  const legacy = asFile([{ 'Date': '2026-12-10', 'Campaign Name': SP_NAME, 'Spend': '1' }])
  assert.deepEqual(await uploadParts(legacy), [{ label: null, file: legacy }])
  const oneProduct = asFile([target])
  assert.equal((await uploadParts(oneProduct))[0].file, oneProduct)
  const misnamed = asFile([...mixed, { ...mixed[0], 'Purchases (new to brand)': '1' }])
  assert.equal((await uploadParts(misnamed))[0].file, misnamed)
})

test('the combined result adds up, and a failed part says what was already stored', () => {
  const ok = { label: 'Sponsored Products', result: { status: 'ok', rows_received: 5, rows_stored: 4, parse_errors: ['[info] note'] } }
  assert.deepEqual(mergeResults([{ label: null, result: ok.result }]), ok.result)
  const both = mergeResults([ok, { label: 'Sponsored Brands', result: { status: 'ok', rows_received: 2, rows_stored: 2 } }])
  assert.deepEqual([both.status, both.rows_received, both.rows_stored, both.error], ['ok', 7, 6, undefined])
  assert.equal(deriveBannerTone(both), 'complete')
  const half = mergeResults([ok, { label: 'Sponsored Brands', result: { status: 'error', error: 'boom' } }])
  assert.equal(half.error, 'Sponsored Brands failed: boom Sponsored Products was stored (4 rows).')
  assert.equal(deriveBannerTone(half), 'failed')
})

// ── Protecting stored data ───────────────────────────────────────────────────────────────────

test('campaigns and ad groups are matched by name, not by the numeric Amazon ID', async () => {
  await upload([target])
  assert.equal(stored('campaigns')[0].campaign_id, SP_NAME)
  assert.equal(stored('ad_groups')[0].ad_group_id, 'Dish AG')
})

test('columns the file does not carry are not written, so stored values survive', async () => {
  await upload([target])
  const [row] = stored('sp_targeting_report')
  assert.ok(!('top_of_search_is' in row), 'top_of_search_is must not be sent')
  assert.ok(!('ntb_sales_14d' in row))
  assert.ok('acos' in row)
})

test('rates come from the base metrics, whatever scale the file uses', async () => {
  await upload([{ ...target, 'CTR': '0.01', 'ACOS': '0.25', 'Purchase rate over clicks': '0.2' }])
  const [row] = stored('sp_targeting_report')
  assert.deepEqual([row.ctr, row.cpc, row.acos, row.roas, row.cvr], [1, 1.25, 25, 4, 20])
})

test('a rate with no base is written as blank, clearing an older value', async () => {
  await upload([{ ...target, 'Sales': '0', 'Purchases': '0', 'Units sold': '0' }])
  const [row] = stored('sp_targeting_report')
  assert.equal(row.acos, null)
  assert.equal(row.roas, 0)
})

test('product targets keep the "-" match type that is part of the stored key', async () => {
  await upload([{ ...target, 'Targeting': 'asin="B07J66814K"', 'Targeting match type': '' }])
  assert.equal(stored('sp_targeting_report')[0].match_type, '-')
})

test('a delivery status outside our vocabulary is not stored', async () => {
  await upload([{ ...base, 'Campaign delivery status': 'Delivering' }])
  assert.ok(!('status' in stored('sp_campaign_performance')[0]))
})

// ── Rejected before anything is written ──────────────────────────────────────────────────────

const rejected: [string, Record<string, string>[], RegExp][] = [
  ['no Date column', [without(target, 'Date')], /no Date column/],
  ['a date range instead of a day', [{ ...target, 'Date': 'Dec 01, 2026 - Dec 14, 2026' }], /single day/],
  ['search term without targeting', [without(term, 'Targeting', 'Targeting match type')], /missing: Targeting, Targeting match type/],
  ['campaign without cost', [without(base, 'Total cost')], /missing: Total cost/],
  ['an SB campaign named like an SP one', [{ ...without(target, 'Ad product'), 'Purchases (new to brand)': '0' }], /does not start with SB or SD/],
  ['SP and SB in one file', [base, { ...base, ...sb }], /one ad product per file/],
  ['Sponsored Display', [{ ...base, 'Ad product': 'Sponsored Display' }], /one ad product per file/],
  ['campaign split by placement', [{ ...base, 'Placement': 'Top' }, { ...base, 'Placement': 'Other' }], /extra breakdowns/],
  ['unreadable number', [{ ...base, 'Total cost': 'n/a' }], /not a number/],
  ['SB converted product without the halo split', [without(convertedSb, 'Sales (halo)')], /missing: Sales \(halo\)/],
  ['SB converted product without new-to-brand', [without(convertedSb, 'Sales (new to brand)')], /missing: Sales \(new to brand\)/],
]
for (const [name, rows, message] of rejected) {
  test(`rejected: ${name}`, async () => {
    const { status, json } = await upload(rows)
    assert.equal(status, 400)
    assert.match(String(json.error), message)
    assert.equal(writes.length, 0, 'nothing may be written')
  })
}

test('a report type override cannot bypass the unified checks', async () => {
  const { status } = await upload([without(target, 'Date')], { report_type: 'sp_campaign_performance' })
  assert.equal(status, 400)
  assert.equal(writes.length, 0)
})

test('a unified campaign file with neither cost nor ad product is still refused', async () => {
  const { status } = await upload([without(base, 'Total cost', 'Ad product')])
  assert.equal(status, 400)
  assert.equal(writes.length, 0)
})

test('legacy exports are left alone', async () => {
  const { adaptUnifiedAdsFile } = await import('../lib/unified-ads.ts')
  for (const headers of [
    ['Date', 'Campaign Name', 'Impressions', 'Clicks', 'Spend', '7 Day Total Sales'],
    ['Date', 'Campaign Name', 'Ad Group Name', 'Targeting', 'Match Type', 'Customer Search Term', 'Spend'],
    ['Date', 'Campaign Name', 'Attribution type', 'Purchased ASIN', '14 Day Total Sales'],
  ]) assert.equal(adaptUnifiedAdsFile(headers, [{}]), null)
})
