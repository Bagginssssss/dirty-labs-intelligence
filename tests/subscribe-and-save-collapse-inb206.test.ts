// INB-206 — S&S Performance per-SKU balance-collapse detector (WARN, never NULL).
//
// The INB-174 file-level guard (C) repairs a file only when >50% of rows are 0/null. Amazon's
// Period End Subscription Balance also fails PER SKU — sometimes to 0, sometimes to small garbage
// (113101-FBA 13,448 → 110) — and four such pulls (windows 06-06, 10-24, 10-31, 11-06) logged
// `success`. The new detector compares each row to the SKU's last stored non-null balance:
//   prior ≥ 25, current ≤ 20% of prior, S&S units shipped > 0  →  store as-is, [warning], partial.
//
// Cases (per the ticket + G1 review):
//   full zero      — the real 2026-12-05 file (24/24 zero) → guard C repairs exactly as before; the
//                    collapse check is skipped (no double warning, no prior-balance read).
//   partial        — the real 2026-10-31 file → exactly 4 SKUs flagged, values STORED, partial.
//   migration      — the real 2026-10-24 file → the 3 phased-out 2-packs flagged (planned transfer to
//                    bags); the receiving SKUs are not. Copy says "confirm whether intended", not "broken".
//   sustained      — a SKU already flat near zero (112107-FBA prior 2, 113107/113137 prior 0) → silent.
//   consecutive    — KNOWN LIMIT: if the last stored value is itself 0 / under the floor, a second
//                    glitch in a row cannot fire (invisible until the recovery pull). Pinned here.
// Fixtures: three byte-identical Amazon exports + a read-only prod extract of subscribe_and_save
// (925 rows; reconciles to the INB-206 pre-repair baseline 925 / 761 / 2,167,030 / 1,052,073).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { parseCSV } from '../lib/csv-parser.ts'
import {
  mapSubscribeAndSave,
  subscribeAndSaveBalanceCollapses,
  subscribeAndSaveBalanceCollapseWarning,
  BALANCE_COLLAPSE_MIN_PRIOR,
  BALANCE_COLLAPSE_MAX_RETENTION,
  type PriorBalanceRow,
} from '../lib/mappers/subscribe-and-save.ts'
import { deriveBannerTone } from '../lib/upload/banner-tone.ts'

const BRAND = '47a96175-ed58-4104-a2ff-c925d6143309'
const fixture = (name: string) => readFileSync(`tests/fixtures/${name}`, 'utf8')
const F_MIGRATION = 'subscribe-and-save-2026-10-24-migration.csv'
const F_PARTIAL   = 'subscribe-and-save-2026-10-31-partial.csv'
const F_ZEROED    = 'subscribe-and-save-2026-12-05-zeroed.csv'

interface HistRow { sku: string; report_date: string; date_range_end: string | null; active_subscriptions: number | null; ss_units_shipped: number | null }
const HISTORY: HistRow[] = JSON.parse(fixture('subscribe-and-save-history-inb206.json'))
// Stored non-null balances strictly before `end` — what the route's prior-balance read returns.
const priorsBefore = (end: string): PriorBalanceRow[] =>
  HISTORY.filter(r => r.date_range_end != null && r.date_range_end < end && r.active_subscriptions != null)
    .map(r => ({ sku: r.sku, date_range_end: r.date_range_end as string, active_subscriptions: r.active_subscriptions as number }))
const mapFile = (name: string) => parseCSV(fixture(name)).rows.map(r => mapSubscribeAndSave(r, BRAND))

// The exact string the route emits for the 2026-10-31 file (G2 deliverable — pinned verbatim).
const EXPECTED_1031_WARNING =
  '[warning] S&S Performance balance collapse — window ending 2026-10-31: 4 SKUs fell to ≤20% of their ' +
  'last stored Period End Subscription Balance while still shipping S&S units: ' +
  '112101-FBA 11,742 → 0 (prior stored 2026-10-24; 3,834 S&S units shipped); ' +
  '113131-FBA 11,302 → 0 (prior stored 2026-10-24; 4,442 S&S units shipped); ' +
  '113139-FBA 726 → 0 (prior stored 2026-10-24; 140 S&S units shipped); ' +
  '116151-FBA 638 → 0 (prior stored 2026-10-24; 137 S&S units shipped). ' +
  'Values were STORED as reported (not nulled). Confirm whether this was intended — e.g. a planned S&S ' +
  'phase-out or a subscription transfer to another SKU. If it was not, recheck after the next pull: an ' +
  'export glitch recovers to roughly the prior balance there.'

// ── fixture integrity ────────────────────────────────────────────────────────────
test('fixture: history extract reconciles to the INB-206 pre-repair baseline', () => {
  const nn = HISTORY.filter(r => r.active_subscriptions != null)
  assert.equal(HISTORY.length, 925)
  assert.equal(nn.length, 761)
  assert.equal(nn.reduce((a, r) => a + (r.active_subscriptions as number), 0), 2_167_030)
  assert.equal(HISTORY.reduce((a, r) => a + (r.ss_units_shipped ?? 0), 0), 1_052_073)
})

// ── thresholds are named constants with the ticket's values ──────────────────────
test('constants: prior floor 25, retention ceiling 0.20', () => {
  assert.equal(BALANCE_COLLAPSE_MIN_PRIOR, 25)
  assert.equal(BALANCE_COLLAPSE_MAX_RETENTION, 0.2)
})

// ── partial collapse: the real 2026-10-31 file ───────────────────────────────────
test('partial: real 10-31 file → exactly the 4 in-scope SKUs, with their prior balances', () => {
  const c = subscribeAndSaveBalanceCollapses(mapFile(F_PARTIAL), priorsBefore('2026-10-31'))
  assert.deepEqual(c.map(x => [x.sku, x.prior, x.current, x.units]), [
    ['112101-FBA', 11742, 0, 3834],
    ['113131-FBA', 11302, 0, 4442],
    ['113139-FBA', 726, 0, 140],
    ['116151-FBA', 638, 0, 137],
  ])
  assert.ok(c.every(x => x.windowEnd === '2026-10-31' && x.priorEnd === '2026-10-24'))
})
test('partial: the exact warning string for the 10-31 file', () => {
  const c = subscribeAndSaveBalanceCollapses(mapFile(F_PARTIAL), priorsBefore('2026-10-31'))
  assert.equal(subscribeAndSaveBalanceCollapseWarning(c), EXPECTED_1031_WARNING)
})

// ── sustained pause / flat at zero ───────────────────────────────────────────────
test('sustained: SKUs already flat near zero produce no warning (112107 prior 2; 113107/113137 prior 0)', () => {
  const c = subscribeAndSaveBalanceCollapses(mapFile(F_PARTIAL), priorsBefore('2026-10-31'))
  const flagged = new Set(c.map(x => x.sku))
  for (const sku of ['112107-FBA', '113107-FBA', '113137-FBA', '114119-FBA']) {
    assert.ok(!flagged.has(sku), `${sku} is zeroed in the 10-31 file but its prior is under the floor → silent`)
  }
})

// ── planned migration: the real 2026-10-24 file ──────────────────────────────────
test('migration: real 10-24 file → the 3 phased-out 2-packs flagged; the receiving bag SKUs are not', () => {
  const c = subscribeAndSaveBalanceCollapses(mapFile(F_MIGRATION), priorsBefore('2026-10-24'))
  assert.deepEqual(c.map(x => [x.sku, x.prior, x.current]), [
    ['112107-FBA', 3349, 2],
    ['113107-FBA', 1014, 0],
    ['113137-FBA', 601, 0],
  ])
  assert.ok(c.every(x => x.priorEnd === '2026-10-06'), 'prior skips the fully-NULLed 10-10 and 10-17 windows')
  const flagged = new Set(c.map(x => x.sku))
  for (const sku of ['112109-FBA', '113109-FBA', '113139-FBA']) assert.ok(!flagged.has(sku), `${sku} (receiver) not flagged`)
})
test('migration: copy asks for confirmation — it does not assert the data is broken', () => {
  const w = subscribeAndSaveBalanceCollapseWarning(
    subscribeAndSaveBalanceCollapses(mapFile(F_MIGRATION), priorsBefore('2026-10-24')),
  ) ?? ''
  assert.match(w, /^\[warning\] /, '[warning] tag → amber card')
  assert.match(w, /Confirm whether this was intended/)
  assert.match(w, /112107-FBA 3,349 → 2/)
  assert.doesNotMatch(w, /broken/i)
})

// ── full zero: guard C's domain — the collapse detector itself does not care, the ROUTE skips it ──
test('full zero: real 12-05 file has no non-null balances → detector returns nothing (route skips it anyway)', () => {
  const rows = mapFile(F_ZEROED).map(r => ({ ...r, active_subscriptions: null })) // what guard C hands on
  assert.deepEqual(subscribeAndSaveBalanceCollapses(rows, priorsBefore('2026-12-05')), [])
})

// ── consecutive breakage: KNOWN LIMIT, pinned so it is not rediscovered ──────────
test('consecutive breakage (known limit): a glitch on top of a stored 0 / sub-floor prior cannot fire', () => {
  const file = [{ sku: 'X', date_range_end: '2026-11-14', active_subscriptions: 0, ss_units_shipped: 3000 }]
  const glitchStoredLastWeek: PriorBalanceRow[] = [
    { sku: 'X', date_range_end: '2026-10-31', active_subscriptions: 12000 },
    { sku: 'X', date_range_end: '2026-11-06', active_subscriptions: 0 }, // unrepaired glitch = the prior now
  ]
  assert.deepEqual(subscribeAndSaveBalanceCollapses(file, glitchStoredLastWeek), [], 'prior 0 → invisible')
  const subFloor: PriorBalanceRow[] = [{ sku: 'X', date_range_end: '2026-11-06', active_subscriptions: 24 }]
  assert.deepEqual(subscribeAndSaveBalanceCollapses(file, subFloor), [], 'prior 24 (< 25 floor) → invisible')
})

// ── threshold edges + semantics ──────────────────────────────────────────────────
const one = (cur: number | null, prior: number | null, units: number | null, priorEnd = '2026-11-06') =>
  subscribeAndSaveBalanceCollapses(
    [{ sku: 'S', date_range_end: '2026-11-14', active_subscriptions: cur, ss_units_shipped: units }],
    prior == null ? [] : [{ sku: 'S', date_range_end: priorEnd, active_subscriptions: prior }],
  ).length
test('edges: 25→5 flags (exactly 20%), 25→6 does not, 24→0 does not', () => {
  assert.equal(one(5, 25, 10), 1)
  assert.equal(one(6, 25, 10), 0)
  assert.equal(one(0, 24, 10), 0)
  assert.equal(one(110, 13448, 5848), 1, '113101-FBA 06-06: small nonzero garbage is caught (not a zero-only test)')
  assert.equal(one(24, 2331, 700), 1, '112107-FBA 06-06: lands at 24, still caught')
})
test('edges: units 0 or null → no flag; current NULL → no flag; no prior → no flag', () => {
  assert.equal(one(0, 1000, 0), 0)
  assert.equal(one(0, 1000, null), 0)
  assert.equal(one(null, 1000, 500), 0, 'a NULL balance is already an honest gap — not flagged (G1 decision 1)')
  assert.equal(one(0, null, 500), 0)
})
test('prior = latest stored non-null STRICTLY before this window (re-upload of the same window ignored)', () => {
  const file = [{ sku: 'S', date_range_end: '2026-11-14', active_subscriptions: 0, ss_units_shipped: 50 }]
  const priors: PriorBalanceRow[] = [
    { sku: 'S', date_range_end: '2026-10-31', active_subscriptions: 900 },
    { sku: 'S', date_range_end: '2026-11-06', active_subscriptions: 1000 },
    { sku: 'S', date_range_end: '2026-11-14', active_subscriptions: 0 },    // same window (re-upload) — ignored
    { sku: 'S', date_range_end: '2026-11-23', active_subscriptions: 1000 }, // later — ignored
    { sku: 'T', date_range_end: '2026-11-06', active_subscriptions: 5000 }, // other SKU — ignored
  ]
  const c = subscribeAndSaveBalanceCollapses(file, priors)
  assert.deepEqual(c.map(x => [x.prior, x.priorEnd]), [[1000, '2026-11-06']])
})

// ── whole-history replay: the ingest-time detector flags exactly the ticket's 15 rows ──
test('history replay: across every stored window, exactly 15 rows flag — the 12 backfill rows + 3 migration rows', () => {
  const ends = [...new Set(HISTORY.map(r => r.date_range_end).filter((d): d is string => d != null))].sort()
  const hits: string[] = []
  for (const end of ends) {
    const file = HISTORY.filter(r => r.date_range_end === end)
    for (const c of subscribeAndSaveBalanceCollapses(file, priorsBefore(end))) hits.push(`${end} ${c.sku}`)
  }
  assert.deepEqual(hits.sort(), [
    '2026-06-06 110114-FBA', '2026-06-06 112107-FBA', '2026-06-06 112112-FBA', '2026-06-06 113101-FBA',
    '2026-10-24 112107-FBA', '2026-10-24 113107-FBA', '2026-10-24 113137-FBA',
    '2026-10-31 112101-FBA', '2026-10-31 113131-FBA', '2026-10-31 113139-FBA', '2026-10-31 116151-FBA',
    '2026-11-06 110104-FBA', '2026-11-06 110116-FBA', '2026-11-06 112102-FBA-v2', '2026-11-06 112103-FBA',
  ])
})

// ── e2e through the real route ───────────────────────────────────────────────────
// The double serves the prior-balance read from the history fixture, applying the PostgREST filters
// the route sends (brand_id eq, sku in, date_range_end lt, active_subscriptions not.is.null, order,
// offset/limit) — so a wrong filter shows up as a wrong result, not a silent pass. Identified by its
// select list: the post-ingest derived-metrics recalc also GETs subscribe_and_save (~31 reads) and must
// fall through to the default empty answer, exactly as in the other route suites.
const PRIOR_SELECT = 'sku,date_range_end,active_subscriptions'
const snsInserts: Record<string, unknown>[] = []
const logInserts: Record<string, unknown>[] = []
const priorReads: URLSearchParams[] = []
let failPriorRead = false
const unq = (s: string) => s.replace(/^"(.*)"$/, '$1')
const dbDouble = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const wantsObject = (req.headers.accept ?? '').includes('vnd.pgrst.object')
  const send = (s: number, b: unknown) => { res.statusCode = s; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(b)) }
  if (req.method === 'GET' && url.pathname.endsWith('/rest/v1/subscribe_and_save') && url.searchParams.get('select') === PRIOR_SELECT) {
    const q = url.searchParams
    priorReads.push(q)
    if (failPriorRead) return send(500, { message: 'simulated prior-balance read failure' })
    const brand = q.get('brand_id')?.replace(/^eq\./, '')
    const skus = new Set((q.get('sku') ?? '').replace(/^in\.\(/, '').replace(/\)$/, '').split(',').map(unq))
    const lt = q.get('date_range_end')?.replace(/^lt\./, '') ?? ''
    if (brand !== BRAND || q.get('active_subscriptions') !== 'not.is.null' || !lt) return send(400, { message: 'unexpected prior-balance filter' })
    const rows = HISTORY
      .filter(r => skus.has(r.sku) && r.date_range_end != null && r.date_range_end < lt && r.active_subscriptions != null)
      .sort((a, b) => (a.sku < b.sku ? -1 : a.sku > b.sku ? 1 : a.date_range_end! < b.date_range_end! ? 1 : -1))
      .map(r => ({ sku: r.sku, date_range_end: r.date_range_end, active_subscriptions: r.active_subscriptions }))
    const offset = Number(q.get('offset') ?? 0), limit = Number(q.get('limit') ?? rows.length)
    return send(200, rows.slice(offset, offset + limit))
  }
  if (req.method === 'GET') return send(200, wantsObject ? { id: '00000000-0000-4000-8000-000000000001' } : [])
  let raw = ''
  req.on('data', c => { raw += c })
  req.on('end', () => {
    if (req.method === 'POST' && url.pathname.endsWith('/rest/v1/subscribe_and_save')) {
      try { const b = JSON.parse(raw); if (Array.isArray(b)) snsInserts.push(...b) } catch { /* ignore */ }
    }
    if (req.method === 'POST' && url.pathname.endsWith('/rest/v1/report_ingestion_log')) {
      try { const b = JSON.parse(raw); logInserts.push(Array.isArray(b) ? b[0] : b) } catch { /* ignore */ }
    }
    send(wantsObject ? 200 : 201, wantsObject ? { id: '00000000-0000-4000-8000-000000000001' } : [])
  })
})
await new Promise<void>(resolve => dbDouble.listen(0, '127.0.0.1', resolve))
dbDouble.unref()
after(() => dbDouble.close())
const port = (dbDouble.address() as { port: number }).port
process.env.NEXT_PUBLIC_SUPABASE_URL = `http://127.0.0.1:${port}`
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-dummy-key'
const { POST } = await import('../app/api/ingest/route.ts')

async function ingest(name: string) {
  snsInserts.length = 0; logInserts.length = 0; priorReads.length = 0
  const body = new FormData()
  body.append('file', new File([fixture(name)], name, { type: 'text/csv' }))
  body.append('brand_id', BRAND)
  const res = await POST(new Request('http://localhost/api/ingest', { method: 'POST', body }))
  const json = await res.json() as Record<string, unknown>
  const errs = (json.parse_errors as string[] | undefined) ?? []
  return { res, json, errs, warn: errs.join(' | ') }
}

test('e2e partial: real 10-31 file → 200, all 26 rows STORED with the zeros intact, exact warning, partial, amber', async () => {
  const { res, json, errs } = await ingest(F_PARTIAL)
  assert.equal(res.status, 200)
  assert.equal(snsInserts.length, 26)
  const bySku = new Map(snsInserts.map(r => [r.sku as string, r]))
  for (const sku of ['112101-FBA', '113131-FBA', '113139-FBA', '116151-FBA']) {
    assert.equal(bySku.get(sku)?.active_subscriptions, 0, `${sku} stored as reported — NOT nulled`)
  }
  assert.equal(bySku.get('110116-FBA')?.active_subscriptions, 12466, 'healthy rows untouched')
  assert.ok(errs.includes(EXPECTED_1031_WARNING), 'exact warning string surfaced')
  assert.equal(logInserts.at(-1)?.status, 'partial')
  assert.ok(String(logInserts.at(-1)?.error_message ?? '').includes(EXPECTED_1031_WARNING))
  assert.equal(deriveBannerTone({ status: json.status as string, rows_rejected: json.rows_rejected as number, parse_errors: errs }), 'partial')
  assert.equal(priorReads.length, 1, 'one prior-balance read for the whole file')
})
test('e2e migration: real 10-24 file → 200, stored, warns naming the 3 phased-out SKUs, partial', async () => {
  const { res, warn } = await ingest(F_MIGRATION)
  assert.equal(res.status, 200)
  assert.match(warn, /3 SKUs fell/)
  assert.match(warn, /112107-FBA 3,349 → 2 \(prior stored 2026-10-06/)
  assert.equal(snsInserts.find(r => r.sku === '113107-FBA')?.active_subscriptions, 0, 'stored, not nulled')
  assert.equal(logInserts.at(-1)?.status, 'partial')
})
test('e2e full zero: real 12-05 file → guard C unchanged (all NULLED, zeroed-balance warning); collapse check skipped', async () => {
  const { res, errs } = await ingest(F_ZEROED)
  assert.equal(res.status, 200)
  assert.equal(snsInserts.length, 24)
  assert.ok(snsInserts.every(r => r.active_subscriptions === null))
  assert.deepEqual(errs, [
    '[warning] S&S Performance zeroed-balance repair: 24/24 rows (100%) have active_subscriptions = 0 or null — ' +
    'Period End Subscription Balance appears broken. active_subscriptions was NULLED on all 24 rows ' +
    '(revenue/units/penetration kept) — Period End Subscription Balance was not stored.',
  ], 'exactly the pre-INB-206 message, nothing added')
  assert.equal(priorReads.length, 0, 'no prior-balance read when guard C already repaired the file')
  assert.equal(logInserts.at(-1)?.status, 'partial')
})
test('e2e lookup failure: prior-balance read errors → still 200, rows stored as-is, skipped-check warning, partial', async () => {
  failPriorRead = true
  try {
    const { res, warn } = await ingest(F_PARTIAL)
    assert.equal(res.status, 200, 'repair over reject — never 500 a good file')
    assert.equal(snsInserts.length, 26)
    assert.match(warn, /\[warning\] S&S Performance balance-collapse check skipped/)
    assert.doesNotMatch(warn, /balance collapse —/)
    assert.equal(logInserts.at(-1)?.status, 'partial')
  } finally { failPriorRead = false }
})
