// One-off: delete every row at snapshot_date 2026-10-08 from both SmartScout
// tables, so today's mis-dated upload can be re-run at the correct date.
//
// WHY A DELETE AND NOT A RELABEL: today's 8 uploads were keyed 2026-10-08 and
// upserted onto a genuine Oct 8 snapshot. ~1,288 brand and ~7,573 product rows
// were overwritten in place; ingested_at/created_at are insert-only, so a
// clobbered row is indistinguishable from an untouched one. Relabelling the
// date would drag the remaining genuine Oct 8 rows into the Nov 9 snapshot and
// contaminate it. The Oct 8 snapshot is already ~85% destroyed and SmartScout
// is point-in-time, so it cannot be re-pulled — it is accepted as lost.
//
// SAFETY:
//  • Refuses to run unless BOTH restore-point CSVs exist and are non-empty.
//  • Asserts the exact pre-delete counts (1622 / 8006) before deleting.
//  • Scoped to snapshot_date = 2026-10-08 ONLY; asserts every other snapshot
//    date is byte-identical in count before and after.
//  • Idempotent: a re-run finds 0 rows and exits cleanly.
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { supabaseAdmin } from '@/lib/supabase-admin.ts'

const BRAND = '47a96175-ed58-4104-a2ff-c925d6143309'
const SNAP = '2026-10-08'

const TARGETS = [
  { table: 'smartscout_subcategory_brands',   expect: 1622 },
  { table: 'smartscout_subcategory_products', expect: 8006 },
]

const countAt = async (table, snap) => {
  const { count, error } = await supabaseAdmin
    .from(table).select('*', { count: 'exact', head: true })
    .eq('brand_id', BRAND).eq('snapshot_date', snap)
  if (error) throw new Error(`${table} count: ${error.message}`)
  return count ?? 0
}

// Per-snapshot_date census, so we can prove nothing outside SNAP moved.
async function census(table) {
  const out = {}
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabaseAdmin
      .from(table).select('snapshot_date')
      .eq('brand_id', BRAND).order('id', { ascending: true })
      .range(from, from + 999)
    if (error) throw new Error(`${table} census @${from}: ${error.message}`)
    for (const r of data ?? []) {
      const d = String(r.snapshot_date).slice(0, 10)
      out[d] = (out[d] ?? 0) + 1
    }
    if ((data?.length ?? 0) < 1000) break
  }
  return out
}

// ── 1. Restore point must exist ───────────────────────────────────────────────
for (const { table } of TARGETS) {
  const p = join(homedir(), 'Downloads', `smartscout-1008-baseline-2026-11-09-${table}.csv`)
  if (!existsSync(p) || statSync(p).size === 0) {
    console.error(`ABORT: restore point missing or empty: ${p}`)
    process.exit(1)
  }
  console.log(`restore point OK (${(statSync(p).size / 1024).toFixed(0)} KB): ${p}`)
}

// ── 2. Pre-delete census + exact-count assertion ──────────────────────────────
const before = {}
for (const { table, expect } of TARGETS) {
  before[table] = await census(table)
  const n = before[table][SNAP] ?? 0
  if (n === 0) { console.log(`\n${table}: 0 rows at ${SNAP} — already clean, nothing to do.`); continue }
  if (n !== expect) {
    console.error(`ABORT: ${table} has ${n} rows at ${SNAP}, expected ${expect}. Investigate before deleting.`)
    process.exit(1)
  }
  console.log(`\n${table}: ${n} rows at ${SNAP} (matches restore point)`)
}

// ── 3. Scoped delete ──────────────────────────────────────────────────────────
for (const { table, expect } of TARGETS) {
  if ((before[table][SNAP] ?? 0) === 0) continue
  const { error } = await supabaseAdmin
    .from(table).delete().eq('brand_id', BRAND).eq('snapshot_date', SNAP)
  if (error) { console.error(`delete ${table}: ${error.message}`); process.exit(1) }
  const left = await countAt(table, SNAP)
  if (left !== 0) { console.error(`POST-CHECK FAILED: ${table} still has ${left} rows at ${SNAP}`); process.exit(1) }
  console.log(`DELETED ${expect} rows from ${table} @ ${SNAP}`)
}

// ── 4. Prove nothing outside SNAP moved ───────────────────────────────────────
let drift = false
for (const { table } of TARGETS) {
  const after = await census(table)
  const dates = [...new Set([...Object.keys(before[table]), ...Object.keys(after)])].sort()
  for (const d of dates) {
    const b = before[table][d] ?? 0, a = after[d] ?? 0
    if (d === SNAP) {
      if (a !== 0) { console.error(`  ${table} ${d}: expected 0, found ${a}`); drift = true }
      continue
    }
    if (a !== b) { console.error(`  ${table} ${d}: ${b} -> ${a} — OUT OF SCOPE CHANGE`); drift = true }
  }
  console.log(`${table}: ${dates.length - 1} other snapshot dates unchanged`)
}

if (drift) { console.error('\nOut-of-scope drift detected — restore from the dump and investigate.'); process.exit(1) }
console.log(`\nOK — ${SNAP} removed from both tables; every other snapshot date untouched.`)
