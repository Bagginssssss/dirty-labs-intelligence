// INB-206 G6 — recalculate derived_metrics_daily for 2025-05-01 → 2026-12-07 so the stored rows
// follow G5's rule: a day with no S&S balance is NULL, a stored 0 is a real value.
//
// WHY THE WIDE RANGE (precondition, not a nicety): under G5 a stored 0 wins and renders. 402 days in
// range hold a stale 0 (353 in 2025-05-01 → 2026-04-30, whose monthly windows are fully populated, plus
// 49 in 2026-05-01 → 12-07 — May 2026, the Jul 24–28 pocket, and 11-24 → 12-07). Left alone they render
// a confident "0" and −100% MoM where the card used to show "—". G5 and this recalc land together.
//
// FACT-TABLE WRITE. Runs the production path, calculateDerivedMetricsRange, which upserts EVERY computed
// column of each day (onConflict brand_id,metric_date) — revenue, ROAS, orders, clicks, … not only ss_*.
// Columns it never writes (cac, new_customer_pct, returning_customer_pct, ss_new_subscriptions) are
// left as stored; the diff below proves it.
//
// SAFETY:
//  • Pre-state pins, or ABORT: subscribe_and_save is in its post-G3 state (925 / 749 / 2,166,896 /
//    1,052,073 / 26,125,418.48); derived_metrics_daily holds exactly the 586 contiguous days of the range
//    and nothing else for the brand; 402 stored zeros and 0 NULLs in ss_active_subscriptions.
//  • Dumps ALL columns of all 586 rows to a durable baseline CSV BEFORE writing; aborts if it exists.
//    Restore point: upsert the baseline rows back on (brand_id, metric_date).
//  • Post: same 586 rows with the same ids (upsert updated in place — nothing deleted or added).
//  • Per-column before/after diff (every column except id / brand_id / metric_date / calculated_at),
//    printed and written to a JSON report. Non-S&S columns that move are REPORTED, not asserted:
//    if revenue or ROAS shifts materially that is its own investigation before merge.
//  • Spot asserts: 2026-05-10 = 60,725 · 2026-10-02 = 67,811 · 2026-11-30 NULL · 11-24 → 12-07 NULL ·
//    Jul 24–28 resolved (non-NULL, > 0) · no stored 0 remains · 2025-04-30 resolves to NULL against
//    live S&S (it has no derived row and is outside the range — checked without writing one).
//  • NOT idempotent by design: a re-run fails the 402-zeros pin and the baseline-exists check. To re-run,
//    move the baseline aside and update the pins deliberately.
//
// Run: node --env-file-if-exists=.env.local --disable-warning=MODULE_TYPELESS_PACKAGE_JSON \
//        --import ./scripts/test-register.mjs scripts/inb206-recalc-dmd.mjs
import { existsSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { supabaseAdmin } from '@/lib/supabase-admin.ts'
import { calculateDerivedMetricsRange, resolveSnsForDay } from '@/lib/derived-metrics.ts'

const BRAND = '47a96175-ed58-4104-a2ff-c925d6143309'
const START = '2025-05-01'
const END = '2026-12-07'
const DAYS = 586
const STAMP = '2026-12-07'
const dl = name => join(homedir(), 'Downloads', name)
const BASELINE = dl(`inb206-dmd-baseline-${STAMP}.csv`)
const AFTER = dl(`inb206-dmd-after-${STAMP}.csv`)
const REPORT = dl(`inb206-dmd-diff-${STAMP}.json`)

const SNS_PIN = { total: 925, nonnull: 749, subs: 2_166_896, units: 1_052_073, revenueCents: 2_612_541_848 }
const DMD_PIN = { rows: DAYS, ssZero: 402, ssNull: 0 }
const SKIP_DIFF = new Set(['id', 'brand_id', 'metric_date', 'calculated_at'])
const SS_COLS = new Set(['ss_active_subscriptions', 'ss_new_subscriptions', 'ss_revenue', 'ss_revenue_pct_of_total'])

const fail = msg => { console.error(`ABORT: ${msg}`); process.exit(1) }
const cents = v => (v == null ? 0 : Math.round(Number(v) * 100))
const num = v => (v == null ? null : Number(v))
const day = v => String(v).slice(0, 10)

function rangeDays() {
  const out = []
  for (const d = new Date(`${START}T00:00:00Z`); d <= new Date(`${END}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) {
    out.push(d.toISOString().slice(0, 10))
  }
  return out
}

async function snsTotals() {
  const t = { total: 0, nonnull: 0, subs: 0, units: 0, revenueCents: 0 }
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabaseAdmin.from('subscribe_and_save')
      .select('active_subscriptions,ss_units_shipped,ss_revenue').eq('brand_id', BRAND)
      .order('id', { ascending: true }).range(from, from + 999)
    if (error) fail(`S&S totals read @${from}: ${error.message}`)
    for (const r of data) {
      t.total++
      if (r.active_subscriptions != null) { t.nonnull++; t.subs += r.active_subscriptions }
      t.units += r.ss_units_shipped ?? 0
      t.revenueCents += cents(r.ss_revenue)
    }
    if (data.length < 1000) return t
  }
}

// ALL derived_metrics_daily rows for the brand (not just the range — proves nothing outside it exists/moves).
async function readDmd() {
  const rows = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabaseAdmin.from('derived_metrics_daily').select('*')
      .eq('brand_id', BRAND).order('metric_date', { ascending: true }).range(from, from + 999)
    if (error) fail(`DMD read @${from}: ${error.message}`)
    rows.push(...data)
    if (data.length < 1000) return rows.map(r => ({ ...r, metric_date: day(r.metric_date) }))
  }
}

function toCsv(rows) {
  const cols = Object.keys(rows[0])
  const cell = v => (v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v))
  return cols.join(',') + '\n' + rows.map(r => cols.map(c => cell(r[c])).join(',')).join('\n') + '\n'
}

// ── 1. Pre-state pins ────────────────────────────────────────────────────────────
const sns = await snsTotals()
for (const k of Object.keys(SNS_PIN)) if (sns[k] !== SNS_PIN[k]) fail(`S&S ${k} = ${sns[k]}, expected ${SNS_PIN[k]} (source drifted since G3 — stop).`)
console.log('S&S source: post-G3 state confirmed', sns)

const expectedDays = rangeDays()
if (expectedDays.length !== DAYS) fail(`range math: ${expectedDays.length} days, expected ${DAYS}.`)
const before = await readDmd()
const dates = before.map(r => r.metric_date)
if (before.length !== DMD_PIN.rows) fail(`DMD holds ${before.length} rows for the brand, expected ${DMD_PIN.rows}.`)
if (dates.join() !== expectedDays.join()) fail('DMD dates are not exactly the 586 contiguous days of the range.')
const ssZero = before.filter(r => r.ss_active_subscriptions === 0).length
const ssNull = before.filter(r => r.ss_active_subscriptions == null).length
if (ssZero !== DMD_PIN.ssZero || ssNull !== DMD_PIN.ssNull) fail(`ss_active_subscriptions zeros/NULLs = ${ssZero}/${ssNull}, expected ${DMD_PIN.ssZero}/${DMD_PIN.ssNull}.`)
console.log(`DMD pre-state: ${before.length} rows ${START}..${END}, contiguous; ss_active_subscriptions 0 = ${ssZero}, NULL = ${ssNull}`)

// ── 2. Baseline dump (restore point, all columns) ─────────────────────────────────
if (existsSync(BASELINE)) fail(`baseline already exists — not overwriting: ${BASELINE}`)
writeFileSync(BASELINE, toCsv(before))
console.log(`DUMPED ${before.length} rows (all ${Object.keys(before[0]).length} columns) → ${BASELINE}`)

// ── 3. Recalc via the production path ─────────────────────────────────────────────
const t0 = Date.now()
console.log(`recalculating ${START} → ${END} …`)
const results = await calculateDerivedMetricsRange(BRAND, START, END)
const ok = results.filter(r => r.status === 'ok').length
console.log(`recalc done: ${results.length} days (${ok} ok, ${results.length - ok} no_data) in ${((Date.now() - t0) / 1000).toFixed(0)}s`)
if (results.length !== DAYS) fail(`POST-CHECK: recalc returned ${results.length} days, expected ${DAYS}.`)

// ── 4. Post-state: same rows, same ids ────────────────────────────────────────────
const after = await readDmd()
writeFileSync(AFTER, toCsv(after))
console.log(`DUMPED post-state → ${AFTER}`)
if (after.length !== DAYS) fail(`POST-CHECK: DMD holds ${after.length} rows, expected ${DAYS}.`)
const beforeByDate = new Map(before.map(r => [r.metric_date, r]))
for (const r of after) {
  const b = beforeByDate.get(r.metric_date)
  if (!b) fail(`POST-CHECK: new row ${r.metric_date}.`)
  if (b.id !== r.id) fail(`POST-CHECK: ${r.metric_date} id changed (${b.id} → ${r.id}).`)
}
const recalced = after.filter(r => r.calculated_at !== beforeByDate.get(r.metric_date).calculated_at).length
console.log(`rows: ${after.length}, ids unchanged; calculated_at refreshed on ${recalced}/${DAYS}`)

// ── 5. Per-column before/after diff ───────────────────────────────────────────────
const columns = Object.keys(before[0]).filter(c => !SKIP_DIFF.has(c))
const diff = {}
for (const c of columns) {
  const d = { changed: 0, nullToValue: 0, valueToNull: 0, sumBefore: 0, sumAfter: 0, maxAbsDelta: 0, maxAt: null, top: [] }
  for (const a of after) {
    const b = beforeByDate.get(a.metric_date)
    const x = num(b[c]); const y = num(a[c])
    if (x != null) d.sumBefore += x
    if (y != null) d.sumAfter += y
    if (x === y) continue
    d.changed++
    if (x == null) { d.nullToValue++; continue }
    if (y == null) { d.valueToNull++; continue }
    const delta = y - x
    d.top.push({ date: a.metric_date, before: x, after: y, delta })
    if (Math.abs(delta) > d.maxAbsDelta) { d.maxAbsDelta = Math.abs(delta); d.maxAt = a.metric_date }
  }
  d.top = d.top.sort((p, q) => Math.abs(q.delta) - Math.abs(p.delta)).slice(0, 10)
  d.sumDelta = d.sumAfter - d.sumBefore
  d.sumDeltaPct = d.sumBefore === 0 ? null : d.sumDelta / d.sumBefore
  d.ss = SS_COLS.has(c)
  diff[c] = d
}

// ss_active_subscriptions transition breakdown
const trans = { zeroToValue: 0, zeroToNull: 0, valueToNull: 0, valueToOtherValue: 0, zeroUnchanged: 0, valueUnchanged: 0 }
const nullDates = []
for (const a of after) {
  const x = beforeByDate.get(a.metric_date).ss_active_subscriptions; const y = a.ss_active_subscriptions
  if (y == null) nullDates.push(a.metric_date)
  if (x === 0 && y == null) trans.zeroToNull++
  else if (x === 0 && y === 0) trans.zeroUnchanged++
  else if (x === 0) trans.zeroToValue++
  else if (y == null) trans.valueToNull++
  else if (x !== y) trans.valueToOtherValue++
  else trans.valueUnchanged++
}
const runs = []
for (const d of nullDates) {
  const last = runs[runs.length - 1]
  const prev = last && new Date(`${last[1]}T00:00:00Z`); if (prev) prev.setUTCDate(prev.getUTCDate() + 1)
  if (prev && prev.toISOString().slice(0, 10) === d) last[1] = d
  else runs.push([d, d])
}

const fmt = v => (v == null ? '—' : Math.abs(v) >= 1000 ? Math.round(v).toLocaleString('en-US') : Number(v.toFixed(6)).toString())
console.log('\nPER-COLUMN DIFF (rows changed of 586 · Σ before → Σ after · Δ% · max |Δ| @ date)')
for (const c of columns) {
  const d = diff[c]
  const pct = d.sumDeltaPct == null ? '—' : `${(d.sumDeltaPct * 100).toFixed(3)}%`
  console.log(`  ${d.ss ? 'S&S ' : '    '}${c.padEnd(26)} ${String(d.changed).padStart(3)}  ${fmt(d.sumBefore)} → ${fmt(d.sumAfter)}  Δ ${pct}  max ${fmt(d.maxAbsDelta)}${d.maxAt ? ` @ ${d.maxAt}` : ''}${d.nullToValue || d.valueToNull ? `  (null→v ${d.nullToValue}, v→null ${d.valueToNull})` : ''}`)
}
const moved = columns.filter(c => !diff[c].ss && diff[c].changed > 0)
console.log(`\nnon-S&S columns that moved: ${moved.length ? moved.join(', ') : 'none'}`)
for (const c of moved) {
  console.log(`  ${c}: top changes`)
  for (const t of diff[c].top) console.log(`    ${t.date}  ${fmt(t.before)} → ${fmt(t.after)}  (Δ ${fmt(t.delta)})`)
}
console.log('\nss_active_subscriptions transitions:', trans)
console.log('ss_active_subscriptions NULL runs:', runs.map(([a, b]) => (a === b ? a : `${a}..${b}`)).join(', ') || 'none')
writeFileSync(REPORT, JSON.stringify({ range: [START, END], transitions: trans, nullRuns: runs, columns: diff }, null, 2))
console.log(`REPORT → ${REPORT}`)

// ── 6. Spot asserts ───────────────────────────────────────────────────────────────
const afterByDate = new Map(after.map(r => [r.metric_date, r]))
const subs = d => afterByDate.get(d)?.ss_active_subscriptions
const checks = []
const check = (label, pass, actual) => { checks.push(pass); console.log(`${pass ? 'PASS' : 'FAIL'}  ${label}  (actual: ${JSON.stringify(actual)})`) }
console.log('\nSPOT ASSERTS')
check('2026-05-10 = 60,725 (May staleness resolved)', subs('2026-05-10') === 60_725, subs('2026-05-10'))
check('2026-10-02 = 67,811 (partial 10-31 pull, per-SKU fallback)', subs('2026-10-02') === 67_811, subs('2026-10-02'))
check('2026-11-30 = NULL (fully-NULL 12-05 pull)', subs('2026-11-30') === null, subs('2026-11-30'))
const tail = expectedDays.filter(d => d >= '2026-11-24')
check('2026-11-24 → 12-07 all NULL', tail.every(d => subs(d) === null), tail.map(subs))
const july = ['2026-07-24', '2026-07-25', '2026-07-26', '2026-07-27', '2026-07-28']
check('Jul 24–28 pocket resolved (non-NULL, > 0)', july.every(d => subs(d) != null && subs(d) > 0), july.map(subs))
const zerosLeft = after.filter(r => r.ss_active_subscriptions === 0).map(r => r.metric_date)
check('no stored 0 remains in ss_active_subscriptions', zerosLeft.length === 0, zerosLeft)
const { data: cov0430, error: covErr } = await supabaseAdmin.from('subscribe_and_save')
  .select('asin_id, sku, report_date, date_range_end, active_subscriptions, ss_revenue').eq('brand_id', BRAND)
  .lte('report_date', '2025-04-30').or('date_range_end.gte.2025-04-30,and(date_range_end.is.null,report_date.eq.2025-04-30)')
if (covErr) fail(`2025-04-30 covering read: ${covErr.message}`)
const r0430 = resolveSnsForDay(cov0430, '2025-04-30')
check('2025-04-30 → NULL against live S&S (no derived row; nothing covers it)',
  !afterByDate.has('2025-04-30') && r0430.rowsCovering === 0 && r0430.activeSubscriptions === null,
  { dmdRow: afterByDate.has('2025-04-30'), rowsCovering: r0430.rowsCovering, activeSubscriptions: r0430.activeSubscriptions })

if (checks.every(Boolean)) console.log('\nOK — recalc complete, all spot asserts pass. Review the per-column diff before merge.')
else { console.error('\nSPOT ASSERT FAILURE — the write has happened; baseline is at', BASELINE); process.exit(1) }
