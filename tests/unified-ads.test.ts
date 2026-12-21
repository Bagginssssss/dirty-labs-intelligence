// INB-236 — Amazon unified ads reports. Header names are PROVISIONAL (help pages and report
// builder); replace these with the headers of a real export once one exists.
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
  ...without(converted, 'Advertised product ID', 'Sales (halo)', 'Purchases (halo)', 'Units sold (halo)'), ...sb,
  'Product relevance': 'Promoted',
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
  const { status, json } = await upload([convertedSb, { ...convertedSb, 'Product relevance': 'Brand halo' }])
  assert.equal(status, 200, JSON.stringify(json))
  const rows = stored('purchased_product_report')
  assert.deepEqual(rows.map(r => r.attribution_type).sort(), ['Brand Halo', 'Promoted'])
  assert.equal(rows[0].ntb_sales_14d, 22)
  assert.equal(reportKey(), 'sb_attributed_purchases')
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
  ['no Ad product column', [without(base, 'Ad product')], /missing: Ad product/],
  ['SP and SB in one file', [base, { ...base, ...sb }], /one ad product per file/],
  ['Sponsored Display', [{ ...base, 'Ad product': 'Sponsored Display' }], /one ad product per file/],
  ['campaign split by placement', [{ ...base, 'Placement': 'Top' }, { ...base, 'Placement': 'Other' }], /extra breakdowns/],
  ['unreadable number', [{ ...base, 'Total cost': 'n/a' }], /not a number/],
  ['unknown product relevance', [{ ...convertedSb, 'Product relevance': 'Other' }], /Product relevance/],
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
