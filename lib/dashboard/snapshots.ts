// Latest-covered-day snapshot selection for stock metrics (INB-138).
//
// derived_metrics_daily.ss_active_subscriptions is a point-in-time balance
// carried from the covering S&S period (INB-136). Never sum this column: it is a
// stock, not a flow.
//
// INB-206 G5: "no balance" is NULL, not 0. derived-metrics.ts now writes NULL for a
// day no covering window has a balance for, so "latest" means the latest day with a
// NON-NULL value — and a genuine 0 is a real value that wins and renders. (The old
// rule skipped every 0 as "uncovered", so a true zero could never be shown.)

export interface ActiveSubsRow {
  metric_date: string
  ss_active_subscriptions: number | null
}

// MoM between two snapshots. Defined only when BOTH are present (non-null) and the
// prior is non-zero: a missing snapshot yields null ("first snapshot") rather than
// a fake −100% (the July-MTD defect). A genuine 0 against a real prior is a real
// −100%.
export function snapshotMoM(current: number | null, prior: number | null): number | null {
  if (current == null || prior == null || prior === 0) return null
  return (current - prior) / prior
}

export function latestCoveredActiveSubs(rows: ActiveSubsRow[]): number | null {
  let bestDate = ''
  let bestValue: number | null = null
  for (const r of rows) {
    if (r.ss_active_subscriptions == null) continue
    const value = Number(r.ss_active_subscriptions)
    if (Number.isNaN(value)) continue
    if (r.metric_date > bestDate) {
      bestDate = r.metric_date
      bestValue = value
    }
  }
  return bestValue
}
