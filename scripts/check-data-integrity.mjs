// Runs the cross-report integrity check over a date range. Exit codes: 0 no errors (warnings are
// printed), 1 errors found, 2 unavailable. Read-only.
//
// Run via: npm run check:integrity -- 2026-03-01 2026-12-29   (default: the last 60 days)

const { checkDataIntegrity, describeFinding } = await import('../lib/data-integrity-check.ts')

const day = n => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10)
const [from = day(60), to = day(1)] = process.argv.slice(2)
const result = await checkDataIntegrity('47a96175-ed58-4104-a2ff-c925d6143309', from, to)

for (const f of result.findings) console.log(describeFinding(f))
if (result.status === 'unavailable') {
  console.error(`UNAVAILABLE: ${result.message}`)
  process.exit(2)
}
const errors = result.findings.filter(f => f.severity === 'error').length
console.log(`${from} to ${to}: ${errors} error(s), ${result.findings.length - errors} warning(s)`)
process.exit(errors ? 1 : 0)
