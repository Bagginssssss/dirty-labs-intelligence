// One-off: remove the 8 orphaned report_coverage rows left behind after the
// 2026-10-08 SmartScout fact rows were deleted. Without this the command
// center still claims an Oct 8 SmartScout snapshot that no longer exists.
//
// SCOPE BY REPORT_KEY, NOT BY DATE. 18 coverage rows touch 2026-10-08 and only
// these 8 are orphans. The others are valid and their fact rows are intact:
//   7 x sns_dashboard_*        -> sns_dashboard_snapshots has 29 rows at 10-08
//   2 x si_rules_*             -> scale_insights_rule_assignments has 700
//   1 x business_report_child_asin -> window-per-pull row, 10-08 to 11-08
// A delete scoped to period_start = 2026-10-08 would destroy all ten.
// updated_at does not separate them either: the child-ASIN row was also
// written on 2026-11-09.
//
// SAFETY:
//  • Explicit key list; asserts exactly 8 matching rows before deleting.
//  • Asserts the 10 protected keys still have their 2026-10-08 rows after.
//  • Idempotent: a re-run finds 0 and exits cleanly.
import { supabaseAdmin } from '@/lib/supabase-admin.ts'

const SNAP = '2026-10-08'

const ORPHANS = [
  'smartscout_brands_dishwasher',
  'smartscout_brands_liquid_laundry',
  'smartscout_brands_stain_removers',
  'smartscout_brands_toilet_cleaners',
  'smartscout_products_dishwasher',
  'smartscout_products_liquid_laundry',
  'smartscout_products_stain_removers',
  'smartscout_products_toilet_cleaners',
]

const PROTECTED = [
  'business_report_child_asin', 'si_rules_assigned', 'si_rules_unassigned',
  'sns_dashboard_avg_reorders', 'sns_dashboard_customer_ltv',
  'sns_dashboard_customer_share', 'sns_dashboard_deliveries',
  'sns_dashboard_ltv', 'sns_dashboard_retention',
  'sns_dashboard_total_deliveries',
]

const rowsFor = async keys => {
  const { data, error } = await supabaseAdmin
    .from('report_coverage').select('report_key,period_start,data_through')
    .in('report_key', keys).eq('period_start', SNAP)
  if (error) throw new Error(`read: ${error.message}`)
  return data ?? []
}

// ── 1. Pre-state ──────────────────────────────────────────────────────────────
const orphanRows = await rowsFor(ORPHANS)
const protectedBefore = await rowsFor(PROTECTED)

if (orphanRows.length === 0) {
  console.log(`no orphaned SmartScout coverage rows at ${SNAP} — already clean.`)
  process.exit(0)
}
if (orphanRows.length !== 8) {
  console.error(`ABORT: expected 8 orphan rows at ${SNAP}, found ${orphanRows.length}.`)
  process.exit(1)
}
console.log(`found ${orphanRows.length} orphaned SmartScout coverage rows at ${SNAP}:`)
for (const r of orphanRows) console.log(`  ${r.report_key}`)
console.log(`\nprotecting ${protectedBefore.length} valid rows at ${SNAP} (fact data intact):`)
for (const r of protectedBefore) console.log(`  ${r.report_key}  through ${String(r.data_through).slice(0, 10)}`)

// ── 2. Scoped delete ──────────────────────────────────────────────────────────
const { error: delErr } = await supabaseAdmin
  .from('report_coverage').delete().in('report_key', ORPHANS).eq('period_start', SNAP)
if (delErr) { console.error(`delete: ${delErr.message}`); process.exit(1) }

// ── 3. Verify ─────────────────────────────────────────────────────────────────
const orphansAfter = await rowsFor(ORPHANS)
const protectedAfter = await rowsFor(PROTECTED)
console.log(`\nDELETED ${orphanRows.length} rows; ${orphansAfter.length} remain (expect 0)`)
console.log(`protected rows: ${protectedBefore.length} -> ${protectedAfter.length} (must be unchanged)`)

if (orphansAfter.length !== 0 || protectedAfter.length !== protectedBefore.length) {
  console.error('\nPOST-CHECK FAILED — investigate before re-uploading.')
  process.exit(1)
}
console.log(`\nOK — SmartScout coverage at ${SNAP} removed; all ${protectedAfter.length} valid rows intact.`)
