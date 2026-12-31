// Data integrity checks: (1) a summary export (one row per campaign for a whole month) must be
// rejected, because its totals would be stored on the first day of the period; (2) after an upload the
// cross-report check runs for the dates touched and its findings reach the upload result.
import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'

const BRAND = '47a96175-ed58-4104-a2ff-c925d6143309'
let rpcCalls: Record<string, string>[] = []
let writes: string[] = []
let findings: unknown[] = []
let rpcStatus = 200

const db = createServer((req, res) => {
  let body = ''
  req.on('data', c => { body += c })
  req.on('end', () => {
    const url = req.url ?? ''
    res.setHeader('content-type', 'application/json')
    if (url.includes('/rpc/data_integrity_check')) {
      rpcCalls.push(JSON.parse(body))
      res.statusCode = rpcStatus
      return res.end(JSON.stringify(rpcStatus === 200 ? findings : { message: 'function not found' }))
    }
    if (req.method !== 'GET') writes.push(url)
    res.statusCode = req.method === 'GET' ? 200 : 201
    const one = (req.headers.accept ?? '').includes('vnd.pgrst.object')
    if (url.includes('/campaigns')) return res.end(JSON.stringify([{ id: 'c1', campaign_id: 'SP.X', campaign_name: 'SP.X' }]))
    if (url.includes('/ad_groups')) return res.end(JSON.stringify([{ id: 'g1', ad_group_id: 'AG', campaign_id: 'c1' }]))
    res.end(JSON.stringify(one ? {} : []))
  })
})
await new Promise<void>(r => db.listen(0, '127.0.0.1', r))
db.unref()
after(() => db.close())
process.env.NEXT_PUBLIC_SUPABASE_URL = `http://127.0.0.1:${(db.address() as { port: number }).port}`
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-dummy-key'
const { POST } = await import('../app/api/ingest/route.ts')
const { summaryFileError } = await import('../lib/ingest-validation.ts')
const { monthChunks, describeFinding } = await import('../lib/data-integrity-check.ts')

beforeEach(() => { rpcCalls = []; writes = []; findings = []; rpcStatus = 200 })

const HEAD = 'Campaign Name,Ad Group Name,Targeting,Match Type,Impressions,Top-of-search Impression Share,Clicks,Spend,7 Day Total Sales,7 Day Total Orders (#)'
const TAIL = 'SP.X,AG,laundry,EXACT,100,0.1,5,12.50,40.00,2'
async function upload(csv: string) {
  const body = new FormData()
  body.append('file', new File([csv], 'targeting.csv', { type: 'text/csv' }))
  body.append('brand_id', BRAND)
  body.append('report_type', 'sp_targeting_report')
  const res = await POST(new Request('http://localhost/api/ingest', { method: 'POST', body }) as never)
  return { status: res.status, json: await res.json() }
}

test('a summary targeting export is rejected and nothing is written', async () => {
  const r = await upload(`Start Date,End Date,${HEAD}\n2026-04-01,2026-04-30,${TAIL}`)
  assert.equal(r.status, 400)
  assert.match(r.json.error, /Time unit.*Daily/)
  assert.deepEqual(writes, [])
})

test('summaryFileError: daily files, files with a Date column and other tables pass', () => {
  const span = [{ 'Start Date': '2026-04-01', 'End Date': '2026-04-30' }]
  assert.ok(summaryFileError('sp_search_term_report', span))
  assert.equal(summaryFileError('sp_targeting_report', [{ 'Start Date': '2026-04-01', 'End Date': '2026-04-01' }]), null)
  // With a Date column, Start/End Date are the campaign's own flight dates.
  assert.equal(summaryFileError('sp_campaign_performance', [{ Date: '2026-04-01', ...span[0] }]), null)
  assert.equal(summaryFileError('sku_economics_weekly', span), null)
})

test('a daily targeting upload runs the check for its dates and reports the findings', async () => {
  findings = [{ check_key: 'targeting_vs_campaign', severity: 'error', table_name: 'sp_targeting_report',
    period_start: '2026-04-01', period_end: '2026-04-01', actual: 118144, expected: 5059, detail: 'SP spend differs on 1 day(s) in a row' }]
  const r = await upload(`Date,${HEAD}\n2026-04-01,${TAIL}`)
  assert.equal(r.status, 200, JSON.stringify(r.json))
  assert.deepEqual(rpcCalls, [{ p_brand_id: BRAND, p_from: '2026-04-01', p_to: '2026-04-01' }])
  assert.equal(r.json.integrity_status, 'findings')
  assert.ok(r.json.parse_errors.some((e: string) => /118,144.*5,059/.test(e)))
})

test('a failing check never fails the upload, and says it did not run', async () => {
  rpcStatus = 404
  const r = await upload(`Date,${HEAD}\n2026-04-01,${TAIL}`)
  assert.equal(r.status, 200)
  assert.equal(r.json.integrity_status, 'unavailable')
  assert.ok(r.json.parse_errors.some((e: string) => /check did not run/.test(e)))
})

test('monthChunks covers a range once, and a finding reads as a sentence', () => {
  assert.deepEqual(monthChunks('2026-11-20', '2027-01-03'),
    [['2026-11-20', '2026-11-30'], ['2026-12-01', '2026-12-31'], ['2027-01-01', '2027-01-03']])
  assert.match(describeFinding({ check_key: 'k', severity: 'warning', table_name: 't', period_start: '2026-04-01', period_end: '2026-04-02', actual: 1, expected: 2, detail: 'x' }), /2026-04-01 to 2026-04-02/)
})
