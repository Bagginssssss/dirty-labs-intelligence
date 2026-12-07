// One-off: dump every row at snapshot_date 2026-10-08 from both SmartScout
// tables before the mis-dated-upload cleanup. Restore point ONLY — this script
// never writes to the database.
//
// Today's uploads (2026-11-09) used Date Range Start 2026-10-08, which the
// loader uses as snapshot_date. Both tables already held a real Oct 8 snapshot,
// so the unique keys (brand_id, brand_name, subcategory, snapshot_date) and
// (brand_id, parent_asin, subcategory, snapshot_date) caused in-place
// overwrites. ingested_at/created_at are insert-only, so an overwritten row is
// indistinguishable from an untouched one. This dump is the only copy.
//
// PAGINATION: the Supabase client caps a read at 1000 rows. products holds
// ~8,006 at this date, so the read MUST page or the dump is silently short.
import { existsSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { supabaseAdmin } from '@/lib/supabase-admin.ts'

const BRAND = '47a96175-ed58-4104-a2ff-c925d6143309'
const SNAP = '2026-10-08'
const PAGE = 1000

const TARGETS = [
  { table: 'smartscout_subcategory_brands',   expect: 1622 },
  { table: 'smartscout_subcategory_products', expect: 8006 },
]

function toCsv(rows) {
  const cols = [...new Set(rows.flatMap(r => Object.keys(r)))]
  const cell = v => {
    if (v == null) return ''
    const s = typeof v === 'object' ? JSON.stringify(v) : String(v)
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  return cols.join(',') + '\n' + rows.map(r => cols.map(c => cell(r[c])).join(',')).join('\n') + '\n'
}

async function readAll(table) {
  const out = []
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabaseAdmin
      .from(table).select('*')
      .eq('brand_id', BRAND).eq('snapshot_date', SNAP)
      .order('id', { ascending: true })
      .range(from, from + PAGE - 1)
    if (error) throw new Error(`${table} read @${from}: ${error.message}`)
    out.push(...(data ?? []))
    if ((data?.length ?? 0) < PAGE) break
  }
  return out
}

let failed = false
for (const { table, expect } of TARGETS) {
  const path = join(homedir(), 'Downloads', `smartscout-1008-baseline-2026-11-09-${table}.csv`)
  if (existsSync(path)) {
    console.error(`ABORT: restore point already exists, not overwriting: ${path}`)
    process.exit(1)
  }
  const rows = await readAll(table)
  if (rows.length === 0) { console.error(`ABORT: ${table} returned 0 rows at ${SNAP}`); process.exit(1) }
  writeFileSync(path, toCsv(rows))

  const byIngest = rows.reduce((a, r) => {
    const d = String(r.ingested_at ?? r.created_at ?? '').slice(0, 10)
    a[d] = (a[d] ?? 0) + 1
    return a
  }, {})
  console.log(`\n${table}`)
  console.log(`  dumped ${rows.length} rows (expected ${expect})${rows.length === expect ? ' OK' : ' MISMATCH'}`)
  console.log(`  columns: ${Object.keys(rows[0]).length}`)
  console.log(`  by insert date: ${Object.entries(byIngest).sort().map(([d, n]) => `${d}=${n}`).join(', ')}`)
  console.log(`  -> ${path}`)
  if (rows.length !== expect) failed = true
}

console.log(failed
  ? '\nRow counts differ from the expected baseline — stop and report before any delete.'
  : '\nRestore point complete. No database writes were made.')
