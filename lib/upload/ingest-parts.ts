import { parseCSV, decodeFileContent } from '@/lib/csv-parser'
import { isUnifiedAdsFile, splitUnifiedAdsFile } from '@/lib/unified-ads'

// INB-236 — one Amazon unified ads export holds Sponsored Products and Sponsored Brands together,
// but each is its own report in the tracker. The upload page sends one request per ad product and
// shows a single combined result.

export interface IngestResult {
  status: string
  report_type?: string
  table?: string
  rows_received?: number
  rows_stored?: number
  rows_rejected?: number
  rows_deduplicated?: number
  parse_errors?: string[]
  error?: string
  granularity_detected?: string
}

export interface UploadPart { label: string | null; file: File }

/** The requests to send for a file: itself, or one part per ad product for a mixed unified export. */
export async function uploadParts(file: File): Promise<UploadPart[]> {
  const whole = [{ label: null, file }]
  // The header region is enough to rule out every other report without parsing the whole file.
  const head = parseCSV(await decodeFileContent(file.slice(0, 64 * 1024)))
  if (!isUnifiedAdsFile(head.headers)) return whole
  const { headers, rows } = parseCSV(await decodeFileContent(file))
  const parts = splitUnifiedAdsFile(headers, rows)
  return parts?.length ? parts.map(p => ({ label: p.label, file: new File([p.csv], file.name, { type: 'text/csv' }) })) : whole
}

/** Combines the results sent so far. A failed part is an error that says what was already stored. */
export function mergeResults(parts: { label: string | null; result: IngestResult }[]): IngestResult {
  if (parts.length === 1 && parts[0].label === null) return parts[0].result
  const sum = (key: 'rows_received' | 'rows_stored' | 'rows_rejected' | 'rows_deduplicated') =>
    parts.reduce((total, p) => total + (p.result[key] ?? 0), 0)
  const failed = parts.filter(p => p.result.status !== 'ok')
  const stored = parts.filter(p => p.result.status === 'ok')
  return {
    status: failed.length ? 'error' : 'ok',
    report_type: [...new Set(parts.map(p => p.result.report_type).filter(Boolean))].join(' + '),
    table: [...new Set(parts.map(p => p.result.table).filter(Boolean))].join(' + '),
    rows_received: sum('rows_received'),
    rows_stored: sum('rows_stored'),
    rows_rejected: sum('rows_rejected'),
    rows_deduplicated: sum('rows_deduplicated'),
    // The severity tag stays first: deriveBannerTone reads it.
    parse_errors: parts.flatMap(p => (p.result.parse_errors ?? []).map(e =>
      e.startsWith('[info]') ? `[info] ${p.label}:${e.slice('[info]'.length)}` : `${p.label}: ${e}`)),
    ...(failed.length ? {
      error: [
        ...failed.map(p => `${p.label} failed: ${p.result.error ?? 'unknown error'}`),
        ...stored.map(p => `${p.label} was stored (${p.result.rows_stored ?? 0} rows).`),
      ].join(' '),
    } : {}),
  }
}
