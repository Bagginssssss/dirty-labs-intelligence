// INB-206 G5 — the serving layer must not turn "no balance" into 0.
//
// G3 NULLed 12 glitched S&S balances. One layer up, derived-metrics.ts resolved a day whose covering
// windows carry no balance to activeSubscriptions = 0 and wrote it to derived_metrics_daily; the
// card helper then treated every 0 as "uncovered" and skipped it, and getAccountSummary read the
// last row through `Number(x) || 0` — handing the AI agent "0 active subscribers" for the default
// period. Same bug class as the ticket, one layer up. The model after G5:
//   • per-SKU fallback to the newest covering window that HAS a value — unchanged (INB-136)
//   • no covering window with a value (fully-NULL pull, or no coverage at all) → NULL, never 0
//   • card + account summary: latest row with a NON-NULL value; a genuine 0 is a real value
// Cases (Darren, G5 brief): fully-NULL 12-05 pull, partially-NULL 10-31 pull, genuine no-coverage
// (before 2025-05-01, the first S&S window), and May 2026 — a STALENESS case (three populated windows
// cover it), not a coverage case, so it must resolve to ~61,000.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'

const BRAND = '47a96175-ed58-4104-a2ff-c925d6143309'

// ── current prod S&S state = the pre-G3 history extract with the 12 backfilled rows NULLed ──
interface HistRow { sku: string; report_date: string; date_range_end: string | null; active_subscriptions: number | null; ss_units_shipped: number | null }
const HISTORY: HistRow[] = JSON.parse(readFileSync('tests/fixtures/subscribe-and-save-history-inb206.json', 'utf8'))
const BACKFILLED = new Set([
  '2026-06-06 110114-FBA', '2026-06-06 112107-FBA', '2026-06-06 112112-FBA', '2026-06-06 113101-FBA',
  '2026-10-31 112101-FBA', '2026-10-31 113131-FBA', '2026-10-31 113139-FBA', '2026-10-31 116151-FBA',
  '2026-11-06 110104-FBA', '2026-11-06 110116-FBA', '2026-11-06 112102-FBA-v2', '2026-11-06 112103-FBA',
])
const CURRENT = HISTORY.map(r => ({
  asin_id: null,
  sku: r.sku,
  report_date: r.report_date,
  date_range_end: r.date_range_end,
  active_subscriptions: BACKFILLED.has(`${r.date_range_end} ${r.sku}`) ? null : r.active_subscriptions,
  ss_revenue: null,
}))

// ── HTTP double (started BEFORE any module that builds the Supabase client is imported) ──
let snsRows: Record<string, unknown>[] = []
let dmdRows: Record<string, unknown>[] = []
const dmdUpserts: Record<string, unknown>[] = []
const dbDouble = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const send = (s: number, b: unknown) => { res.statusCode = s; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(b)) }
  if (req.method === 'POST') {
    let raw = ''
    req.on('data', c => { raw += c })
    req.on('end', () => {
      if (url.pathname.endsWith('/derived_metrics_daily')) {
        const b = JSON.parse(raw); dmdUpserts.push(...(Array.isArray(b) ? b : [b]))
      }
      send(201, [])
    })
    return
  }
  const [op, day] = (url.searchParams.get('report_date') ?? '').split('.', 2)
  if (url.pathname.endsWith('/subscribe_and_save')) return send(200, op === 'lte' ? snsRows.filter(r => String(r.report_date) <= day) : [])
  if (url.pathname.endsWith('/derived_metrics_daily')) return send(200, dmdRows)
  return send(200, [])
})
await new Promise<void>(resolve => dbDouble.listen(0, '127.0.0.1', resolve))
dbDouble.unref()
after(() => dbDouble.close())
process.env.NEXT_PUBLIC_SUPABASE_URL = `http://127.0.0.1:${(dbDouble.address() as { port: number }).port}`
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-dummy-key'

const { resolveSnsForDay, calculateDerivedMetrics } = await import('../lib/derived-metrics.ts')
const { latestCoveredActiveSubs, snapshotMoM } = await import('../lib/dashboard/snapshots.ts')
const { fmtIntCompactOrDash } = await import('../lib/dashboard/format.ts')
const { getAccountSummary } = await import('../lib/queries/account.ts')

// ── resolveSnsForDay against the real (post-G3) S&S history ──────────────────────
test('fully-NULL pull: days covered only by the all-NULL 2026-12-05 window resolve to NULL, not 0', () => {
  for (const day of ['2026-11-24', '2026-11-30', '2026-12-05']) {
    const v = resolveSnsForDay(CURRENT, day)
    assert.ok(v.rowsCovering > 0, `${day} IS covered (by the 12-05 pull) — this is "no value", not "no coverage"`)
    assert.equal(v.activeSubscriptions, null, `${day}: no covering window has a balance → NULL`)
  }
})
test('partially-NULL pull: 10-31 days keep the per-SKU fallback to the newest window that HAS a value', () => {
  const v = resolveSnsForDay(CURRENT, '2026-10-02')
  // 10-31 pull (report_date 10-01) is the newest covering window; its 4 NULLed SKUs fall back to the
  // 10-24 pull (11,742 + 11,302 + 726 + 638 = 24,408) on top of its 22 populated rows (43,403).
  assert.equal(v.activeSubscriptions, 43_403 + 24_408)
  assert.notEqual(v.activeSubscriptions, 43_403, 'never the sum over only the populated rows')
})
test('genuine no coverage: before the first S&S window (2025-05-01) → NULL with zero covering rows', () => {
  for (const day of ['2025-04-30', '2025-01-15']) {
    const v = resolveSnsForDay(CURRENT, day)
    assert.equal(v.rowsCovering, 0)
    assert.equal(v.activeSubscriptions, null, `${day}: nothing covers it → NULL, not 0`)
  }
})
test('May 2026 is a STALENESS case, not a coverage case: every day resolves to ~61,000', () => {
  // Windows ending 05-15, 05-23, 05-29 (23/23 populated) cover May; the stored 0s are a stale
  // 2026-06-03 calc. A recompute must land on the populated windows — never NULL, never 0.
  assert.equal(resolveSnsForDay(CURRENT, '2026-05-10').activeSubscriptions, 60_725)
  for (let d = 1; d <= 31; d++) {
    const day = `2026-05-${String(d).padStart(2, '0')}`
    const v = resolveSnsForDay(CURRENT, day).activeSubscriptions
    assert.ok(v != null && v > 60_000 && v < 64_000, `${day} = ${v}`)
  }
})

// ── the write path: calculateDerivedMetrics stores NULL, not 0 ───────────────────
test('calculateDerivedMetrics writes ss_active_subscriptions = NULL for a fully-NULL day and a no-coverage day', async () => {
  snsRows = CURRENT
  dmdUpserts.length = 0
  await calculateDerivedMetrics(BRAND, '2026-11-30')   // covered only by the all-NULL 12-05 pull
  await calculateDerivedMetrics(BRAND, '2025-04-30')   // nothing covers it
  await calculateDerivedMetrics(BRAND, '2026-10-02')   // partial pull, per-SKU fallback
  const byDay = new Map(dmdUpserts.map(r => [r.metric_date as string, r]))
  assert.equal(byDay.get('2026-11-30')?.ss_active_subscriptions, null)
  assert.equal(byDay.get('2025-04-30')?.ss_active_subscriptions, null)
  assert.equal(byDay.get('2026-10-02')?.ss_active_subscriptions, 67_811)
})

// ── the card: latest NON-NULL day; a genuine 0 is a real value ───────────────────
const row = (metric_date: string, ss_active_subscriptions: number | null) => ({ metric_date, ss_active_subscriptions })
test('card: NULL days are skipped, but a genuine 0 is a real value and renders', () => {
  assert.equal(latestCoveredActiveSubs([row('2026-11-23', 74081), row('2026-12-07', null)]), 74081)
  assert.equal(latestCoveredActiveSubs([row('2026-11-23', 74081), row('2026-12-07', 0)]), 0, '"0 means uncovered" is gone')
  assert.equal(latestCoveredActiveSubs([]), null)
  assert.equal(latestCoveredActiveSubs([row('2026-12-01', null), row('2026-12-02', null)]), null)
  assert.equal(fmtIntCompactOrDash(0), '0', 'a genuine zero renders as 0')
  assert.equal(fmtIntCompactOrDash(null), '—', 'no value renders as a dash')
  assert.equal(fmtIntCompactOrDash(74081), '74K')
})
test('card MoM: NULL on either side → null; a genuine 0 against a real prior → −100%; prior 0 → null', () => {
  assert.equal(snapshotMoM(null, 74081), null)
  assert.equal(snapshotMoM(74081, null), null)
  assert.equal(snapshotMoM(0, 74081), -1)
  assert.equal(snapshotMoM(74081, 0), null, 'no ratio against a zero base')
})

// ── account summary (feeds /api/analyze + chat): latest row that HAS a value ──────
test('getAccountSummary: latest NON-NULL ss_active_subscriptions — not the last row coerced to 0', async () => {
  dmdRows = [
    { metric_date: '2026-11-22', ss_active_subscriptions: 74081 },
    { metric_date: '2026-11-23', ss_active_subscriptions: 74081 },
    { metric_date: '2026-11-24', ss_active_subscriptions: null },
    { metric_date: '2026-12-07', ss_active_subscriptions: null },
  ]
  assert.equal((await getAccountSummary(BRAND, '2026-11-08', '2026-12-07')).ss_active_subscriptions, 74081)
  dmdRows = [{ metric_date: '2026-12-01', ss_active_subscriptions: null }]
  assert.equal((await getAccountSummary(BRAND, '2026-12-01', '2026-12-07')).ss_active_subscriptions, null, 'no value → NULL, never 0')
})
