// INB-149 — SB Attributed Purchases: dedicated detector + aggregating mapper,
// ad_type stamping, report_key flip, NULL-proof key, and the INB-88 nullable-key
// checker extension.
//
// The SB export was misdetecting into the SP purchased-product path (dropping all
// 14d + NTB metrics) and NULL advertised_asin in the unique key let overlapping
// uploads duplicate. These tests pin the fix.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { detectReportType } from '../lib/report-detector.ts'

const BRAND = '47a96175-ed58-4104-a2ff-c925d6143309'

// Real SB Attributed Purchases header (trailing space on "14 Day Total Sales " is
// trimmed by the csv parser; clean keys here). No Advertised SKU / 7-day columns.
const SB_HEADERS = [
  'Date', 'Currency', 'Campaign Name', 'Attribution type', 'Purchased ASIN',
  '14 Day Total Sales', '14 Day Total Orders (#)', '14 Day Total Units (#)',
  '14 Day New-to-brand Sales', '14 Day New-to-brand Orders (#)', '14 Day New-to-brand Units (#)',
  '14 Day % of Sales New-to-brand', '14 Day % of Orders New-to-brand', '14 Day % of Units New-to-brand',
  'Cost type', '14 Day Total Sales - (Click)', '14 Day Total Orders (#) - (Click)', '14 Day Total Units (#) - (Click)',
]
// Real SP Purchased Product header (has Advertised SKU/ASIN + 7 Day Other SKU).
const SP_HEADERS = [
  'Date', 'Portfolio name', 'Campaign Name', 'Country', 'Currency', 'Ad Group Name', 'Retailer',
  'Advertised SKU', 'Advertised ASIN', 'Targeting', 'Match Type', 'Purchased ASIN',
  '7 Day Other SKU Units (#)', '7 Day Other SKU Orders (#)', '7 Day Other SKU Sales',
]

// ---------------------------------------------------------------------------
// Detector separation
// ---------------------------------------------------------------------------

test('detector: SB Attributed Purchases header → sb_attributed_purchases', () => {
  const d = detectReportType(SB_HEADERS)
  assert.equal(d.reportType, 'sb_attributed_purchases')
  assert.equal(d.tableName, 'purchased_product_report')
})

test('detector companion: SP Purchased Product header still → purchased_product_report', () => {
  assert.equal(detectReportType(SP_HEADERS).reportType, 'purchased_product_report')
})

// ---------------------------------------------------------------------------
// Aggregating mapper
// ---------------------------------------------------------------------------

function sbRow(o: Partial<Record<string, string>>): Record<string, string> {
  return {
    Date: 'May 16, 2026', Currency: 'USD', 'Campaign Name': 'SBV.BR.KT - Activewear - BR KW - Store',
    'Attribution type': 'Promoted', 'Purchased ASIN': 'B09MSP7M5Y',
    '14 Day Total Sales': '$0.0', '14 Day Total Orders (#)': '0', '14 Day Total Units (#)': '0',
    '14 Day New-to-brand Sales': '$0.0', '14 Day New-to-brand Orders (#)': '0', '14 Day New-to-brand Units (#)': '0',
    'Cost type': 'CPC', '14 Day Total Sales - (Click)': '$0.0', '14 Day Total Orders (#) - (Click)': '0', '14 Day Total Units (#) - (Click)': '0',
    ...o,
  }
}

test('mapper: NTB-split rows aggregate — sum metrics, recompute NTB %', async () => {
  const { mapSbAttributedPurchases } = await import('../lib/mappers/sb-attributed-purchases.ts')
  // The real collision: same date/campaign/asin/attribution, one non-NTB + one NTB.
  const rows = [
    sbRow({ '14 Day Total Sales': '$15.71', '14 Day Total Orders (#)': '1', '14 Day Total Units (#)': '1', '14 Day New-to-brand Sales': '$0.0', '14 Day New-to-brand Orders (#)': '0', '14 Day New-to-brand Units (#)': '0' }),
    sbRow({ '14 Day Total Sales': '$22.0', '14 Day Total Orders (#)': '1', '14 Day Total Units (#)': '1', '14 Day New-to-brand Sales': '$22.0', '14 Day New-to-brand Orders (#)': '1', '14 Day New-to-brand Units (#)': '1' }),
  ]
  const out = mapSbAttributedPurchases(rows, BRAND) as Record<string, unknown>[]
  assert.equal(out.length, 1, 'the NTB split collapses to one row')
  const r = out[0]
  assert.equal(r.sales_14d, 37.71)
  assert.equal(r.orders_14d, 2)
  assert.equal(r.units_14d, 2)
  assert.equal(r.ntb_sales_14d, 22)
  assert.equal(r.ntb_orders_14d, 1)
  // recomputed blended NTB % (percent-as-number, matching parseNumeric of "%"):
  assert.ok(Math.abs((r.ntb_sales_pct as number) - (100 * 22 / 37.71)) < 1e-6)
  assert.equal(r.ad_type, 'SBV')            // SBV. prefix
  assert.equal(r.advertised_asin, '')       // SB rows carry no Advertised ASIN
  assert.equal(r.attribution_type, 'Promoted')
  assert.equal(r.purchased_asin, 'B09MSP7M5Y')
  assert.equal(r.report_date, '2026-05-16')
})

test('mapper: distinct attribution types stay separate rows; ad_type by prefix', async () => {
  const { mapSbAttributedPurchases } = await import('../lib/mappers/sb-attributed-purchases.ts')
  const out = mapSbAttributedPurchases([
    sbRow({ 'Attribution type': 'Promoted', '14 Day Total Sales': '$10.0', '14 Day Total Orders (#)': '1' }),
    sbRow({ 'Attribution type': 'Brand Halo', '14 Day Total Sales': '$5.0', '14 Day Total Orders (#)': '1' }),
    sbRow({ 'Campaign Name': 'SB.BR.KT - Laundry - Branded KW - Store', 'Attribution type': 'Promoted', '14 Day Total Sales': '$3.0' }),
    sbRow({ 'Campaign Name': 'SB - Brand - Store Spotlight - Branded', 'Attribution type': 'Promoted', '14 Day Total Sales': '$2.0' }),
  ], BRAND) as Record<string, unknown>[]
  assert.equal(out.length, 4, 'SBV Promoted + SBV Brand Halo + SB.BR Promoted + SB-dash Promoted = 4 distinct rows')
  const sbdash = out.find(r => r.attribution_type === 'Promoted' && (r as Record<string, unknown>)._campaign_name === 'SB - Brand - Store Spotlight - Branded')!
  assert.equal(sbdash.ad_type, 'SB', '"SB - " space (not SBV.) → SB')
  assert.ok(out.some(r => r.ad_type === 'SB' && r.attribution_type === 'Promoted'))
  assert.ok(out.some(r => r.ad_type === 'SBV' && r.attribution_type === 'Brand Halo'))
})

test('SP mapper: stamps ad_type=SP and empty attribution_type; asins never null', async () => {
  const { mapPurchasedProduct } = await import('../lib/mappers/purchased-product.ts')
  const r = mapPurchasedProduct({
    'Campaign Name': 'SP.BR.KT - Catch All', Date: 'May 19, 2026',
    'Advertised ASIN': 'B0CYN6VF19', 'Purchased ASIN': 'B09B7WLWW3',
  }, BRAND) as Record<string, unknown>
  assert.equal(r.ad_type, 'SP')
  assert.equal(r.attribution_type, '')
  assert.equal(r.advertised_asin, 'B0CYN6VF19')
  assert.equal(r.purchased_asin, 'B09B7WLWW3')
})

// ---------------------------------------------------------------------------
// report_key derivation + registry mirror
// ---------------------------------------------------------------------------

test('deriveReportKey: SB → sb_attributed_purchases, SP → sp_purchased_product', async () => {
  const { deriveReportKey } = await import('../lib/report-registry.ts')
  assert.equal(deriveReportKey('sb_attributed_purchases', SB_HEADERS, [{}]).reportKey, 'sb_attributed_purchases')
  assert.equal(deriveReportKey('purchased_product_report', SP_HEADERS, [{}]).reportKey, 'sp_purchased_product')
})

test('registry seed: purchased-product discriminators flipped to ad_type', async () => {
  const { REPORT_REGISTRY_SEED } = await import('../lib/report-registry.ts')
  const sp = REPORT_REGISTRY_SEED.find(r => r.report_key === 'sp_purchased_product')!
  const sb = REPORT_REGISTRY_SEED.find(r => r.report_key === 'sb_attributed_purchases')!
  assert.deepEqual(sp.discriminator, { column: 'ad_type', values: ['SP'] })
  assert.deepEqual(sb.discriminator, { column: 'ad_type', values: ['SB', 'SBV'] })
})

test('upsert-config: purchased_product_report uses the NULL-proof 7-col key', async () => {
  const { UPSERT_CONFLICT_KEYS } = await import('../lib/upsert-config.ts')
  assert.equal(
    UPSERT_CONFLICT_KEYS.purchased_product_report,
    'brand_id,campaign_id,report_date,ad_type,advertised_asin,purchased_asin,attribution_type',
  )
})

// ---------------------------------------------------------------------------
// INB-88 nullable-key checker extension
// ---------------------------------------------------------------------------

test('nullable-key checker: non-allowlisted table with a nullable key col → violation', async () => {
  const { findNullableUniqueKeyColumns } = await import('../lib/upsert-constraint-check.ts')
  const v = findNullableUniqueKeyColumns(
    [{ table_name: 'ghost_table', index_name: 'uq_ghost', columns: ['a', 'b'], nullable_columns: ['b'] }],
    {},
  )
  assert.equal(v.length, 1)
  assert.equal(v[0].table, 'ghost_table')
  assert.deepEqual(v[0].nullableColumns, ['b'])
})

test('nullable-key checker: allowlisted table is not flagged; empty nullable set is clean', async () => {
  const { findNullableUniqueKeyColumns } = await import('../lib/upsert-constraint-check.ts')
  const allow = { scale_insights_bid_log: 'known' }
  assert.deepEqual(
    findNullableUniqueKeyColumns([{ table_name: 'scale_insights_bid_log', index_name: 'uq_bid_log', columns: ['target'], nullable_columns: ['target'] }], allow),
    [],
  )
  // purchased_product_report post-042 has no nullable key cols → clean even though not allowlisted.
  assert.deepEqual(
    findNullableUniqueKeyColumns([{ table_name: 'purchased_product_report', index_name: 'uq_purchased_product_report', columns: ['brand_id', 'ad_type'], nullable_columns: [] }], {}),
    [],
  )
})

test('nullable-key allowlist: EMPTY after INB-151 — the six latent tables were hardened, none remain', async () => {
  const { NULLABLE_KEY_ALLOWLIST } = await import('../lib/upsert-config.ts')
  // INB-151 rebuilt all six formerly-latent tables to NOT NULL DEFAULT '' (migration 049) and
  // emptied the allowlist, so the checker enforces the nullable-key class account-wide. Each of
  // these must now be ABSENT (previously they were required present).
  for (const t of ['scale_insights_keyword_rank', 'smartscout_subcategory_brands',
    'sp_campaign_performance', 'sp_search_term_report', 'sp_targeting_report', 'subscribe_and_save']) {
    assert.ok(!(t in NULLABLE_KEY_ALLOWLIST), `${t} hardened (INB-151) — no longer allowlisted`)
  }
  assert.deepEqual(NULLABLE_KEY_ALLOWLIST, {}, 'allowlist is empty — no exceptions remain')
})

// ---------------------------------------------------------------------------
// e2e: SB upload aggregates + upserts with the 7-col key, logs report_key
// ---------------------------------------------------------------------------

const pprUpserts: { onConflict: string | null; count: number; rows: Record<string, unknown>[] }[] = []
let logReportKey: unknown
const dbDouble = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const wantsObject = (req.headers.accept ?? '').includes('vnd.pgrst.object')
  const send = (s: number, b: unknown) => { res.statusCode = s; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(b)) }
  if (req.method === 'GET') {
    if (wantsObject) return send(406, { code: 'PGRST116', message: 'zero rows' }) // campaign maybeSingle → not found
    return send(200, [])
  }
  let raw = ''
  req.on('data', c => { raw += c })
  req.on('end', () => {
    if (req.method === 'POST' && url.pathname.endsWith('/rest/v1/purchased_product_report')) {
      let b: unknown = []
      try { b = JSON.parse(raw) } catch { /* ignore */ }
      pprUpserts.push({ onConflict: url.searchParams.get('on_conflict'), count: Array.isArray(b) ? b.length : 1, rows: (Array.isArray(b) ? b : [b]) as Record<string, unknown>[] })
    }
    if (req.method === 'POST' && url.pathname.endsWith('/rest/v1/report_ingestion_log')) {
      try { const b = JSON.parse(raw); logReportKey = (Array.isArray(b) ? b[0] : b).report_key } catch { /* ignore */ }
    }
    if (wantsObject) return send(201, { id: '11111111-0000-4000-8000-000000000001' })
    return send(201, [])
  })
})
await new Promise<void>(resolve => dbDouble.listen(0, '127.0.0.1', resolve))
dbDouble.unref()
after(() => dbDouble.close())
const port = (dbDouble.address() as { port: number }).port
process.env.NEXT_PUBLIC_SUPABASE_URL = `http://127.0.0.1:${port}`
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-dummy-key'
const { POST } = await import('../app/api/ingest/route.ts')

const SB_CSV = [
  SB_HEADERS.join(','),
  '"May 16, 2026",USD,SBV.BR.KT - Activewear - BR KW - Store,Promoted,B09MSP7M5Y,$15.71,1,1,$0.0,0,0,0.00%,0.00%,0.00%,CPC,$15.71,1,1',
  '"May 16, 2026",USD,SBV.BR.KT - Activewear - BR KW - Store,Promoted,B09MSP7M5Y,$22.0,1,1,$22.0,1,1,100.00%,100.00%,100.00%,CPC,$22.0,1,1',
].join('\n')

test('e2e: SB CSV → aggregated upsert on the 7-col key, report_key=sb_attributed_purchases', async () => {
  pprUpserts.length = 0
  const body = new FormData()
  body.append('file', new File([SB_CSV], 'Sponsored_Brands_Attributed_Purchases_report.csv', { type: 'text/csv' }))
  body.append('brand_id', BRAND)
  body.append('date_range_start', '')
  body.append('date_range_end', '')
  const res = await POST(new Request('http://localhost/api/ingest', { method: 'POST', body }))
  const json = await res.json() as Record<string, unknown>
  assert.equal(json.table, 'purchased_product_report')
  assert.equal(json.rows_received, 2)
  assert.equal(json.rows_mapped, 1, 'the two NTB-split rows aggregate to one')
  assert.equal(json.rows_stored, 1)
  assert.equal(logReportKey, 'sb_attributed_purchases')
  assert.ok(pprUpserts.length >= 1)
  assert.equal(pprUpserts[0].onConflict, 'brand_id,campaign_id,report_date,ad_type,advertised_asin,purchased_asin,attribution_type')
})

// ---------------------------------------------------------------------------
// INB-237 — SP Purchased Product: the export has one row per ad group and target,
// but the table key is campaign / day / advertised ASIN / purchased ASIN. Rows
// that share a key must be ADDED, not overwritten (last row won: ~23% of sales lost).
// ---------------------------------------------------------------------------

const SP_CSV_ROW = (o: { group?: string; target?: string; sku?: string; purchased?: string; units: number; orders: number; sales: string }) =>
  `"May 19, 2026",Dish,SP.CO.PT - Dish,United States,USD,${o.group ?? 'AG1'},Amazon,${o.sku ?? 'DL-1'},B0CYN6VF19,${o.target ?? 'dish soap'},EXACT,${o.purchased ?? 'B09B7WLWW3'},${o.units},${o.orders},${o.sales}`

test('e2e: SP rows sharing a key are summed across ad groups, targets and SKUs', async () => {
  pprUpserts.length = 0
  const csv = [
    SP_HEADERS.join(','),
    SP_CSV_ROW({ target: 'dish soap', units: 1, orders: 1, sales: '$15.10' }),
    SP_CSV_ROW({ target: 'dish pods', units: 2, orders: 1, sales: '$22.20' }),
    SP_CSV_ROW({ group: 'AG2', sku: 'DL-1-FBM', units: 3, orders: 2, sales: '$30.30' }),
    SP_CSV_ROW({ purchased: 'B0OTHER0001', units: 1, orders: 1, sales: '$9.99' }),
  ].join('\n')
  const body = new FormData()
  body.append('file', new File([csv], 'Sponsored_Products_Purchased_product_report.csv', { type: 'text/csv' }))
  body.append('brand_id', BRAND)
  const res = await POST(new Request('http://localhost/api/ingest', { method: 'POST', body }))
  const json = await res.json() as Record<string, unknown>
  assert.equal(json.rows_received, 4)
  assert.equal(json.rows_mapped, 2, 'three rows of one key become one; the other purchased ASIN stays')
  assert.equal(json.rows_deduplicated, 0, 'nothing is dropped as a duplicate')
  assert.equal(json.rows_stored, 2)
  assert.equal(logReportKey, 'sp_purchased_product')
  const row = pprUpserts.flatMap(u => u.rows).find(r => r.purchased_asin === 'B09B7WLWW3')!
  assert.equal(row.sales_7d, 67.6)
  assert.equal(row.units_7d, 6)
  assert.equal(row.other_sku_orders, 4)
  assert.equal(row.advertised_sku, 'DL-1', 'first SKU of the key is kept')
})

test('SP batch mapper: keeps absent metrics null and leaves undated rows apart', async () => {
  const { mapPurchasedProductBatch } = await import('../lib/mappers/purchased-product.ts')
  const base = { 'Campaign Name': 'SP.X', 'Advertised ASIN': 'A', 'Purchased ASIN': 'B' }
  const out = mapPurchasedProductBatch([
    { ...base, Date: 'May 19, 2026', '7 Day Other SKU Sales': '$5.00' },
    { ...base, Date: 'May 19, 2026', '7 Day Other SKU Sales': '' },
    { ...base, Date: '' },
    { ...base, Date: '' },
  ], BRAND)
  assert.equal(out.length, 3, 'undated rows are not merged, so each one is still rejected and counted')
  assert.equal(out[0].sales_7d, 5)
  assert.equal(out[0].units_7d, null)
})
