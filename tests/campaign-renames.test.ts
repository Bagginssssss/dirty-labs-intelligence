// INB-240 — a campaign renamed in Amazon must stay one campaign here. Matching by name alone stored
// 22 renamed campaigns twice and counted $11.9K of spend double (May-June 2026).
import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'

type Row = Record<string, unknown>
const BRAND = '47a96175-ed58-4104-a2ff-c925d6143309'

// ── Small in-memory PostgREST: eq / in / contains filters, insert, update, upsert-as-append ────
let tables: Record<string, Row[]> = {}
let factWrites = 0
let nextId = 1
let failReads = ''
let dropPatches = 0   // connections to drop while IDs are being recorded
const parse = (raw: string) => raw.slice(1, -1).split(',').map(s => s.replace(/^"|"$/g, ''))
const matches = (row: Row, params: URLSearchParams) => [...params].every(([k, v]) => {
  if (['select', 'order', 'limit', 'offset', 'on_conflict', 'columns'].includes(k)) return true
  if (v.startsWith('eq.')) return String(row[k]) === v.slice(3)
  if (v.startsWith('in.')) return parse(v.slice(3)).includes(String(row[k]))
  if (v.startsWith('cs.')) return parse(v.slice(3)).every(x => ((row[k] as string[]) ?? []).includes(x))
  return true
})
const db = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const table = url.pathname.split('/rest/v1/')[1] ?? ''
  const single = (req.headers.accept ?? '').includes('vnd.pgrst.object')
  const send = (s: number, b: unknown) => { res.statusCode = s; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(b)) }
  let raw = ''
  req.on('data', c => { raw += c })
  req.on('end', () => {
    const rows = (tables[table] ??= [])
    const hit = rows.filter(r => matches(r, url.searchParams))
    if (req.method === 'GET') {
      if (table === failReads) return send(500, { message: 'read failed' })
      if (url.searchParams.get('order')?.includes('amazon_campaign_id')) hit.sort((a, b) => Number(!a.amazon_campaign_id) - Number(!b.amazon_campaign_id))
      const page = hit.slice(0, Number(url.searchParams.get('limit') ?? 1000))
      if (!single) return send(200, page)
      return page.length === 1 ? send(200, page[0]) : send(406, { code: 'PGRST116', message: 'not one row', details: `${page.length} rows` })
    }
    if (req.method === 'PATCH' && dropPatches > 0) { dropPatches--; req.socket.destroy(); return }
    if (req.method === 'PATCH') { hit.forEach(r => Object.assign(r, JSON.parse(raw))); return send(200, []) }
    if (table.startsWith('rpc/')) return send(200, [])
    const added = [JSON.parse(raw || '[]')].flat().map((r: Row) => ({ id: `id-${nextId++}`, ...r }))
    rows.push(...added)
    if (table.startsWith('sp_') || table === 'purchased_product_report') factWrites += added.length
    return send(201, single ? added[0] : added)
  })
})
await new Promise<void>(resolve => db.listen(0, '127.0.0.1', resolve))
db.unref()
after(() => db.close())
process.env.NEXT_PUBLIC_SUPABASE_URL = `http://127.0.0.1:${(db.address() as { port: number }).port}`
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-dummy-key'
const { POST } = await import('../app/api/ingest/route.ts')

const OLD = 'SP.NB.KT - Dish - NB KW'
const NEW = 'SP.NB.KT - Dish - NB Discovery'
const ID = '37277135459680'
const campaign = (over: Row = {}): Row =>
  ({ id: 'camp-1', brand_id: BRAND, campaign_id: OLD, campaign_name: OLD, amazon_campaign_id: ID, previous_names: [], ...over })
const adGroup = (over: Row = {}): Row =>
  ({ id: 'ag-1', campaign_id: 'camp-1', ad_group_id: 'AG old', ad_group_name: 'AG old', amazon_ad_group_id: '998877', previous_names: [], ...over })
beforeEach(() => { tables = {}; factWrites = 0; failReads = ''; dropPatches = 0 })

async function upload(rows: Record<string, string>[], form: Record<string, string> = {}) {
  const headers = Object.keys(rows[0])
  const cell = (v: string) => `"${v.replaceAll('"', '""')}"`
  const csv = [headers.map(cell).join(','), ...rows.map(r => headers.map(h => cell(r[h])).join(','))].join('\n')
  const body = new FormData()
  body.append('file', new File([csv], 'f.csv', { type: 'text/csv' }))
  body.append('brand_id', BRAND)
  for (const [k, v] of Object.entries(form)) body.append(k, v)
  const res = await POST(new Request('http://localhost/api/ingest', { method: 'POST', body }))
  return { status: res.status, json: await res.json() as Row }
}
const unified = (over: Record<string, string> = {}) => ({
  'Date': '2026-12-10', 'Ad product': 'Sponsored Products', 'Campaign ID': `="${ID}"`, 'Campaign name': NEW,
  'Impressions': '100', 'Clicks': '10', 'Total cost': '5', 'Sales': '20', 'Purchases': '1', 'Units sold': '1', ...over,
})
const targeting = (over: Record<string, string> = {}) =>
  unified({ 'Ad group ID': '="998877"', 'Ad group name': 'AG new', 'Targeting': 'dish', 'Targeting match type': 'Exact', ...over })
const without = (row: Record<string, string>, key: string) => Object.fromEntries(Object.entries(row).filter(([k]) => k !== key))
const legacy = (name: string) => ({ 'Campaign Name': name, 'Date': '2026-12-10', 'Impressions': '100', 'Clicks': '10' })
const names = () => tables.campaigns.map(c => c.campaign_name)

test('a renamed campaign is renamed in place, not added a second time', async () => {
  tables.campaigns = [campaign()]
  const { status, json } = await upload([unified()])
  assert.equal(status, 200, JSON.stringify(json))
  assert.deepEqual(names(), [NEW])
  assert.equal(tables.campaigns[0].campaign_id, NEW)
  assert.deepEqual(tables.campaigns[0].previous_names, [OLD])
  assert.equal(tables.sp_campaign_performance[0].campaign_id, 'camp-1')
  assert.match(JSON.stringify(json), /renamed/i)
})

test('a renamed ad group is renamed in place too', async () => {
  tables.campaigns = [campaign()]
  tables.ad_groups = [adGroup()]
  const { status, json } = await upload([targeting()])
  assert.equal(status, 200, JSON.stringify(json))
  assert.equal(tables.ad_groups.length, 1)
  assert.equal(tables.ad_groups[0].ad_group_id, 'AG new')
  assert.equal(tables.sp_targeting_report[0].ad_group_id, 'ag-1')
})

test('the first file with an ID records it on the campaign and ad group already stored by name', async () => {
  tables.campaigns = [campaign({ campaign_id: NEW, campaign_name: NEW, amazon_campaign_id: null })]
  tables.ad_groups = [adGroup({ ad_group_id: 'AG new', ad_group_name: 'AG new', amazon_ad_group_id: null })]
  await upload([targeting()])
  assert.equal(tables.campaigns.length, 1)
  assert.equal(tables.campaigns[0].amazon_campaign_id, ID)
  assert.equal(tables.ad_groups.length, 1)
  assert.equal(tables.ad_groups[0].amazon_ad_group_id, '998877')
})

test('a new campaign and ad group are stored with their IDs', async () => {
  await upload([targeting()])
  assert.equal(tables.campaigns[0].amazon_campaign_id, ID)
  assert.equal(tables.ad_groups[0].amazon_ad_group_id, '998877')
})

test('a different campaign that reuses an existing name gets its own row', async () => {
  tables.campaigns = [campaign({ campaign_id: NEW, campaign_name: NEW, amazon_campaign_id: '111' })]
  await upload([unified()])
  assert.equal(tables.campaigns.length, 2)
  assert.notEqual(tables.sp_campaign_performance[0].campaign_id, 'camp-1')
})

test('a file without IDs that still uses the former name lands on the renamed campaign', async () => {
  tables.campaigns = [campaign({ campaign_id: NEW, campaign_name: NEW, previous_names: [OLD] })]
  await upload([legacy(OLD)])
  assert.equal(tables.campaigns.length, 1)
  assert.equal(tables.sp_campaign_performance[0].campaign_id, 'camp-1')
})

test('when two rows share a name, a file without IDs uses the one that has an Amazon ID', async () => {
  tables.campaigns = [campaign({ id: 'empty', campaign_id: NEW, campaign_name: NEW, amazon_campaign_id: null }), campaign({ campaign_id: NEW, campaign_name: NEW })]
  await upload([legacy(NEW)])
  assert.equal(tables.campaigns.length, 2)
  assert.equal(tables.sp_campaign_performance[0].campaign_id, 'camp-1')
})

// ── Refused before anything is written ─────────────────────────────────────────────────────────
const refused = async (rows: Record<string, string>[], message: RegExp) => {
  const before = structuredClone([tables.campaigns ?? [], tables.ad_groups ?? []])
  const { status, json } = await upload(rows)
  assert.equal(status, 400, JSON.stringify(json))
  assert.match(String(json.error), message)
  assert.equal(factWrites, 0)
  assert.deepEqual([tables.campaigns ?? [], tables.ad_groups ?? []], before)
}

test('refused: old and new name both already hold results, so one of them is a copy', async () => {
  tables.campaigns = [campaign(), campaign({ id: 'camp-2', campaign_id: NEW, campaign_name: NEW, amazon_campaign_id: null })]
  tables.sp_campaign_performance = [{ id: 'x', campaign_id: 'camp-2' }]
  await refused([unified()], /both/)
})

test('refused: no Campaign ID column', () => refused([without(unified(), 'Campaign ID')], /missing: Campaign ID/))
test('refused: an ID that Excel shortened', () => refused([unified({ 'Campaign ID': '3.72771E+13' })], /Campaign ID/))
test('refused: one name with two IDs', () => refused([unified(), unified({ 'Campaign ID': '="222"' })], /two different/))
test('refused: one ID with two names', () => refused([unified(), unified({ 'Campaign name': OLD, 'Date': '2026-12-11' })], /two different/))

test('nothing is stored when the campaign list cannot be read', async () => {
  failReads = 'campaigns'
  const { status } = await upload([unified()])
  assert.ok(status >= 400)
  assert.equal(factWrites, 0)
})

// ── Follow-up from the first real unified uploads (2026-12-31) ─────────────────────────────────

test('a dropped connection while recording an ID is retried, and the file is stored', async () => {
  tables.campaigns = [campaign({ campaign_id: NEW, campaign_name: NEW, amazon_campaign_id: null })]
  dropPatches = 2
  const { status, json } = await upload([unified()])
  assert.equal(status, 200, JSON.stringify(json))
  assert.equal(tables.campaigns[0].amazon_campaign_id, ID)
  assert.equal(factWrites, 1)
})

test('a connection that stays down still stops the file before any row is stored', async () => {
  tables.campaigns = [campaign({ campaign_id: NEW, campaign_name: NEW, amazon_campaign_id: null })]
  dropPatches = 100
  const { status } = await upload([unified()])
  assert.equal(status, 500)
  assert.equal(factWrites, 0)
})

test('ad reports are logged and recalculated for the dates in the file, not leftover form dates', async () => {
  tables.campaigns = [campaign()]
  const { json } = await upload([unified(), unified({ Date: '2026-12-11' })], { date_range_start: '2026-02-01', date_range_end: '2026-02-28' })
  assert.deepEqual(json.recalc_window, { start: '2026-12-10', end: '2026-12-11' })
  const [log] = tables.report_ingestion_log
  assert.deepEqual([log.date_range_start, log.date_range_end], ['2026-12-10', '2026-12-11'])
  assert.match(JSON.stringify(json.parse_errors), /\[info\].*2026-02-01/)
})

test('the note on rows without a search term also gives their clicks and sales', async () => {
  tables.campaigns = [campaign()]
  tables.ad_groups = [adGroup()]
  const { json } = await upload([
    targeting({ 'Search term': 'dish soap' }),
    targeting({ 'Search term': '', 'Clicks': '1355', 'Total cost': '134.7', 'Sales': '16669.25' }),
  ])
  assert.match(JSON.stringify(json.parse_errors), /\$134\.70 spend, 1355 clicks, \$16669\.25 sales/)
})
