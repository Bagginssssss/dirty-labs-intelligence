// Cross-report integrity check: runs the read-only data_integrity_check() RPC (migration 065), which
// compares reports that must agree with each other. Server only (service-role client). Never throws:
// a missing function or an unreachable DB is reported as 'unavailable', never as clean.

import { supabaseAdmin } from './supabase-admin'

export interface IntegrityFinding {
  check_key: string
  severity: 'error' | 'warning'
  table_name: string
  period_start: string
  period_end: string
  actual: number | null
  expected: number | null
  detail: string
}

export interface IntegrityResult {
  status: 'ok' | 'findings' | 'unavailable'
  findings: IntegrityFinding[]
  message?: string
}

// Tables the RPC reads. An upload to any other table can't change its result.
export const INTEGRITY_TABLES = new Set([
  'sp_campaign_performance', 'sp_targeting_report', 'sp_search_term_report', 'purchased_product_report',
  'business_report', 'business_report_daily', 'sku_economics_weekly', 'sns_dashboard_daily',
])

// Calendar-month pieces: one call per month stays inside the function's 60 s limit (migration 065).
export function monthChunks(from: string, to: string): [string, string][] {
  const out: [string, string][] = []
  for (let start = from; start <= to;) {
    const [y, m] = start.split('-').map(Number)
    const monthEnd = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10)
    out.push([start, monthEnd < to ? monthEnd : to])
    start = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10)
  }
  return out
}

export async function checkDataIntegrity(brandId: string, from: string, to: string): Promise<IntegrityResult> {
  const findings: IntegrityFinding[] = []
  try {
    for (const [p_from, p_to] of monthChunks(from, to)) {
      const { data, error } = await supabaseAdmin.rpc('data_integrity_check', { p_brand_id: brandId, p_from, p_to })
      if (error) return { status: 'unavailable', findings, message: error.message }
      findings.push(...((data ?? []) as IntegrityFinding[]))
    }
  } catch (e) {
    return { status: 'unavailable', findings, message: (e as Error).message }
  }
  return { status: findings.length ? 'findings' : 'ok', findings }
}

const fmt = (n: number | null) => n === null ? 'none' : Number(n).toLocaleString('en-US', { maximumFractionDigits: 0 })

export function describeFinding(f: IntegrityFinding): string {
  const when = f.period_start === f.period_end ? f.period_start : `${f.period_start} to ${f.period_end}`
  return `[${f.severity}] Data check, ${f.table_name}, ${when}: ${f.detail} (stored ${fmt(f.actual)}, expected ${fmt(f.expected)}).`
}
