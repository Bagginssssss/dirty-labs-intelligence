// INB-206 G3 — NULL active_subscriptions on the 12 S&S rows whose Period End Subscription Balance
// collapsed per-SKU (to 0, or to small garbage: 113101-FBA 110, 112107-FBA 24) and then RECOVERED to
// ≥90% of the prior balance within the next two pulls. Those recoveries prove an export glitch, not
// churn. NULL (an honest gap), never a guessed value — there is no per-SKU truth for those windows.
//
// FACT-TABLE WRITE. Touches ONLY active_subscriptions on exactly these 12 rows. Revenue, units,
// penetration, every other column and every other row are untouched.
//
// SCOPE BY ID, NEVER BY WINDOW. Windows 2026-10-31 and 2026-11-06 also hold valid rows, and 2026-10-24
// holds three rows that MUST stay (112107-FBA / 113107-FBA / 113137-FBA: the planned 2-pack → bag S&S
// migration — drop-and-stay, not a glitch). The 12 IDs below are the output of the INB-206 PINNED scope
// query; their md5 (sorted, comma-joined, = md5(string_agg(id::text, ',' order by id::text))) must
// equal the pinned digest, asserted below.
//
//   window      SKU              stored  (prior → next pull)
//   2026-06-06  110114-FBA            0  (1,399 → 1,404)
//   2026-06-06  112107-FBA           24  (2,331 → 2,402)
//   2026-06-06  112112-FBA            0  (  323 →   322)
//   2026-06-06  113101-FBA          110  (13,448 → 13,466)
//   2026-10-31  112101-FBA            0  (11,742 → 11,886)
//   2026-10-31  113131-FBA            0  (11,302 → 11,310)
//   2026-10-31  113139-FBA            0  (  726 →   766)
//   2026-10-31  116151-FBA            0  (  638 →   651)
//   2026-11-06  110104-FBA            0  (  488 →   493)
//   2026-11-06  110116-FBA            0  (12,466 → 12,637)
//   2026-11-06  112102-FBA-v2         0  (   97 →    99)
//   2026-11-06  112103-FBA            0  (   53 →    54)
//
// SAFETY:
//  • The ID list must hash to the pinned digest 6162845d5b40130e986e98e40e63e5cc, or ABORT.
//    The pinned scope query itself (window functions — not expressible through PostgREST) is re-run
//    VERBATIM in SQL immediately before this script; that is the authoritative digest check.
//  • Each of the 12 rows must still hold exactly the stored value above (same sku + window), or ABORT —
//    a re-upload or any other drift since the digest check stops the write.
//  • Rest-of-table pre-state must equal the INB-206 baseline (925 / 761 / 2,167,030 / 1,052,073 /
//    26,125,418.48), or ABORT.
//  • Dumps the 12 rows (with their pre-repair balance) to a durable recovery file BEFORE the UPDATE;
//    aborts if the file exists.
//  • UPDATE scoped by brand_id + the 12 IDs; asserts exactly 12 updated.
//  • Post: 12 NULL; their units/revenue/penetration byte-unchanged; the 3 excluded 10-24 rows unchanged;
//    totals 925 / 749 / 2,166,896 (= 2,167,030 − 24 − 110) / 1,052,073 / 26,125,418.48.
//  • The pinned rest-of-table assertion is ALSO re-run out-of-band in SQL before and after (authoritative).
//  • Idempotent: a re-run finds all 12 already NULL and exits without writing or re-dumping.
//
// RE-UPLOAD CAN UNDO THIS (G1 decision 3 — documented, not guarded). The upsert key is
// (brand_id, asin_id, sku, report_date). Re-uploading the 2026-06-06, 2026-10-31 or 2026-11-06 S&S
// Performance export writes the garbage balances back over these NULLs. It is not silent: the INB-206
// collapse detector warns on that re-upload (the prior balance is still ≥ 25) and logs it `partial`.
// If it happens, move the existing recovery file aside (the script refuses to overwrite it, by design)
// and re-run — the per-row value pin will match the re-written garbage again.
import { createHash } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { supabaseAdmin } from '@/lib/supabase-admin.ts'

const BRAND = '47a96175-ed58-4104-a2ff-c925d6143309'
const PINNED_DIGEST = '6162845d5b40130e986e98e40e63e5cc'
const path = join(homedir(), 'Downloads', 'inb206-sns-collapsed-balance-baseline-2026-12-07.csv')

// id → [sku, date_range_end, stored active_subscriptions]
const TARGETS = {
  '76733812-ae82-4a5c-bbe7-17f42aca1e2a': ['110114-FBA',    '2026-06-06',   0],
  '7d80d2ed-40f3-4f71-a18c-db9f237ae16a': ['112107-FBA',    '2026-06-06',  24],
  'b5258e39-6e89-468e-ae4d-4d7b50096f29': ['112112-FBA',    '2026-06-06',   0],
  'a5fcb7b6-a977-48dd-976b-e996e78cf5a8': ['113101-FBA',    '2026-06-06', 110],
  'f05ac3a8-a23b-43ed-aa98-77d45e16007d': ['112101-FBA',    '2026-10-31',   0],
  '9d87d498-cfef-4584-976f-45a4fba239d2': ['113131-FBA',    '2026-10-31',   0],
  '7255e91c-9665-48e0-8989-bb145b6bb71e': ['113139-FBA',    '2026-10-31',   0],
  '0ca6fb82-10a3-4848-a39e-00024c453e0d': ['116151-FBA',    '2026-10-31',   0],
  'bc5f1ea3-42c4-443e-8a27-d38b965f4f0c': ['110104-FBA',    '2026-11-06',   0],
  '02524c18-f857-42be-8561-6b1a480a9aa5': ['110116-FBA',    '2026-11-06',   0],
  'c1d179da-daaa-4ff4-bfdc-7e19713cf2ac': ['112102-FBA-v2', '2026-11-06',   0],
  '2b295dd9-dd94-46b6-b41a-340cc208cff5': ['112103-FBA',    '2026-11-06',   0],
}
// The three 2026-10-24 migration rows that must NOT be touched: id → [sku, stored balance].
const EXCLUDED = {
  'e5d56899-8625-4e51-bb19-0f9c8e2690b3': ['112107-FBA', 2],
  '2cd85e95-0ceb-4136-bde6-611c975e5ac7': ['113107-FBA', 0],
  '7d3f1a23-388f-4948-8723-67ab691d52db': ['113137-FBA', 0],
}
const IDS = Object.keys(TARGETS)
const PRE = { total: 925, nonnull: 761, subs: 2_167_030, units: 1_052_073, revenueCents: 2_612_541_848 }
const POST = { ...PRE, nonnull: 749, subs: 2_167_030 - 24 - 110 }
const COLS = ['id', 'report_date', 'date_range_end', 'sku', 'active_subscriptions', 'ss_units_shipped', 'ss_revenue', 'sns_sales_penetration']

const fail = msg => { console.error(`ABORT: ${msg}`); process.exit(1) }
const day = v => (v == null ? null : String(v).slice(0, 10))
const cents = v => (v == null ? 0 : Math.round(Number(v) * 100))

// Whole-brand totals, paged (the client caps a read at 1000 rows; the table holds 925 and grows).
async function totals() {
  const t = { total: 0, nonnull: 0, subs: 0, units: 0, revenueCents: 0 }
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabaseAdmin.from('subscribe_and_save')
      .select('active_subscriptions,ss_units_shipped,ss_revenue').eq('brand_id', BRAND)
      .order('id', { ascending: true }).range(from, from + 999)
    if (error) fail(`totals read @${from}: ${error.message}`)
    for (const r of data) {
      t.total++
      if (r.active_subscriptions != null) { t.nonnull++; t.subs += r.active_subscriptions }
      t.units += r.ss_units_shipped ?? 0
      t.revenueCents += cents(r.ss_revenue)
    }
    if (data.length < 1000) return t
  }
}
const readRows = async ids => {
  const { data, error } = await supabaseAdmin.from('subscribe_and_save').select(COLS.join(','))
    .eq('brand_id', BRAND).in('id', ids).order('id', { ascending: true })
  if (error) fail(`read: ${error.message}`)
  return data
}

// ── 1. The ID list IS the pinned scope ────────────────────────────────────────────
const digest = createHash('md5').update([...IDS].sort().join(',')).digest('hex')
if (IDS.length !== 12 || digest !== PINNED_DIGEST) fail(`ID list (${IDS.length}) hashes to ${digest}, expected 12 / ${PINNED_DIGEST}.`)
console.log(`scope: 12 IDs, digest ${digest} (matches pinned)`)

// ── 2. Pre-state: the 12 rows still hold exactly the pinned glitch values ─────────
const before = await readRows(IDS)
if (before.length !== 12) fail(`expected 12 target rows, found ${before.length}.`)
if (before.every(r => r.active_subscriptions == null)) {
  console.log('all 12 target rows already NULL — nothing to do (idempotent).')
  process.exit(0)
}
for (const r of before) {
  const [sku, end, bal] = TARGETS[r.id]
  if (r.sku !== sku || day(r.date_range_end) !== end || r.active_subscriptions !== bal) {
    fail(`${r.id} drifted: expected ${sku} @ ${end} = ${bal}, found ${r.sku} @ ${day(r.date_range_end)} = ${r.active_subscriptions}.`)
  }
}
console.log('targets: all 12 rows match the pinned sku / window / stored balance')

const excludedBefore = await readRows(Object.keys(EXCLUDED))
for (const r of excludedBefore) {
  const [sku, bal] = EXCLUDED[r.id]
  if (r.sku !== sku || day(r.date_range_end) !== '2026-10-24' || r.active_subscriptions !== bal) fail(`excluded row ${r.id} is not in its expected state.`)
}
if (excludedBefore.length !== 3) fail(`expected 3 excluded 10-24 rows, found ${excludedBefore.length}.`)
console.log('excluded: the 3 2026-10-24 migration rows are present and as expected (2 / 0 / 0)')

const pre = await totals()
for (const k of Object.keys(PRE)) if (pre[k] !== PRE[k]) fail(`pre-state ${k} = ${pre[k]}, expected ${PRE[k]} (baseline drifted — stop).`)
console.log('pre-state:', pre)

// ── 3. Recovery dump (restore point — carries the pre-repair balances) ────────────
if (existsSync(path)) fail(`recovery file already exists — not overwriting: ${path}`)
const csv = COLS.join(',') + '\n' + before.map(r => COLS.map(c => {
  const v = c.endsWith('date') || c === 'date_range_end' ? day(r[c]) : r[c]
  return v == null ? '' : String(v).includes(',') ? `"${v}"` : String(v)
}).join(',')).join('\n') + '\n'
writeFileSync(path, csv)
console.log(`DUMPED 12 rows → ${path}`)

// ── 4. Scoped UPDATE: active_subscriptions only, brand + the 12 IDs only ──────────
const { data: updated, error: updErr } = await supabaseAdmin.from('subscribe_and_save')
  .update({ active_subscriptions: null }).eq('brand_id', BRAND).in('id', IDS).select('id')
if (updErr) fail(`update: ${updErr.message}`)
console.log(`UPDATED ${updated.length} rows → active_subscriptions = NULL`)
if (updated.length !== 12) fail(`POST-CHECK: expected 12 updated, got ${updated.length}.`)

// ── 5. Verify ─────────────────────────────────────────────────────────────────────
const after = await readRows(IDS)
const beforeById = new Map(before.map(r => [r.id, r]))
for (const r of after) {
  const b = beforeById.get(r.id)
  if (r.active_subscriptions !== null) fail(`POST-CHECK: ${r.id} is not NULL.`)
  for (const c of ['report_date', 'date_range_end', 'sku', 'ss_units_shipped', 'ss_revenue', 'sns_sales_penetration']) {
    if (String(r[c]) !== String(b[c])) fail(`POST-CHECK: ${r.id} ${c} moved (${b[c]} → ${r[c]}).`)
  }
}
console.log('targets: 12 NULL; sku / windows / units / revenue / penetration byte-unchanged')

const excludedAfter = await readRows(Object.keys(EXCLUDED))
for (const r of excludedAfter) {
  if (r.active_subscriptions !== EXCLUDED[r.id][1]) fail(`POST-CHECK: excluded row ${r.id} changed.`)
}
console.log('excluded: the 3 2026-10-24 migration rows untouched')

const post = await totals()
console.log('post-state:', post)
for (const k of Object.keys(POST)) if (post[k] !== POST[k]) fail(`POST-CHECK: ${k} = ${post[k]}, expected ${POST[k]}.`)
console.log('\nOK — 12 collapsed balances NULLed. Now re-run the INB-206 pinned rest-of-table assertion in SQL:')
console.log('  total_rows 925 · subs_nonnull 749 · units_sum 1052073 · revenue_sum 26125418.48 (byte-identical)')
