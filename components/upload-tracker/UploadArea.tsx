'use client'

import { useState, useRef, useCallback } from 'react'
import { useRouter } from 'next/navigation'
import { refreshTrackerCache } from '@/app/upload/actions'
import { parseCSV, decodeFileContent } from '@/lib/csv-parser'
import { detectReportType } from '@/lib/report-detector'
import { requiresPeriodDates } from '@/lib/ingest-validation'
import { COVERAGE_CONFIG } from '@/lib/coverage/config'
import { deriveBannerTone } from '@/lib/upload/banner-tone'
import { mergeResults, uploadParts, type IngestResult, type UploadPart } from '@/lib/upload/ingest-parts'

export function UploadArea({ defaultBrandId }: { defaultBrandId: string }) {
  const router = useRouter()
  const [brandId, setBrandId] = useState(defaultBrandId)
  const [dateStart, setDateStart] = useState('')
  const [dateEnd, setDateEnd] = useState('')
  const [subcategory, setSubcategory] = useState('')
  const [file, setFile] = useState<File | null>(null)
  const [detectedType, setDetectedType] = useState<string | null>(null)
  const [isDragging, setIsDragging] = useState(false)
  const [loading, setLoading] = useState(false)
  const [result, setResult] = useState<IngestResult | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  // INB-109: period-aggregate types (business_report, SmartScout snapshots) carry
  // no row dates in the CSV — the form's date range stamps every row, so those
  // fields become required. Detection reuses the exact server pipeline on just the
  // header region of the file; if it's inconclusive the fields stay optional and
  // the /api/ingest gate remains authoritative.
  async function selectFile(f: File | null) {
    setFile(f)
    setDetectedType(null)
    if (!f) return
    try {
      const content = await decodeFileContent(f.slice(0, 64 * 1024))
      const parsed = parseCSV(content)
      // Pass the first data row so content-gated detection (INB-148 rule change
      // logs, which share a header with the bidding-rule log) resolves client-side.
      const det = detectReportType(parsed.headers, parsed.rows[0])
      setDetectedType(det.reportType)
      // Snapshot-type reports (SmartScout, rule assignments) carry no row dates and were
      // repeatedly filed under wrong typed dates — default the fields to today (editable).
      if (COVERAGE_CONFIG[det.tableName]?.mode === 'snapshot') {
        const today = new Date().toISOString().slice(0, 10)
        setDateStart(prev => prev || today)
        setDateEnd(prev => prev || today)
      }
    } catch {
      // Unreadable header region — leave fields optional; the server still gates.
    }
  }

  const datesRequired = detectedType !== null && requiresPeriodDates(detectedType)
  const datesMissing = datesRequired && (!dateStart || !dateEnd)

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    setIsDragging(true)
  }, [])

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    setIsDragging(false)
  }, [])

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    setIsDragging(false)
    const dropped = e.dataTransfer.files?.[0]
    if (dropped) void selectFile(dropped)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!file || !brandId || datesMissing) return

    setLoading(true)
    setResult(null)

    const send = async (part: UploadPart): Promise<IngestResult> => {
      const body = new FormData()
      body.append('file', part.file)
      body.append('brand_id', brandId)
      body.append('date_range_start', dateStart)
      body.append('date_range_end', dateEnd)
      if (subcategory) body.append('subcategory', subcategory)
      try {
        const res = await fetch('/api/ingest', { method: 'POST', body })
        return await res.json()
      } catch (err) {
        return { status: 'error', error: String(err) }
      }
    }

    try {
      const sent: { label: string | null; result: IngestResult }[] = []
      for (const part of await uploadParts(file)) sent.push({ label: part.label, result: await send(part) })
      const json = mergeResults(sent)
      setResult(json)
      if (sent.some(p => p.result.status === 'ok')) {
        await refreshTrackerCache()
        router.refresh()
      }
      if (json.status === 'ok') {
        // INB-152: clear the subcategory so a sticky selection can't leak into the next file
        // (a leftover choice ingested a Toilet Cleaners file as Stain Removers). Force an active
        // choice per file. Reset only on success — a failed upload keeps it for retry.
        setSubcategory('')
      }
    } catch (err) {
      setResult({ status: 'error', error: String(err) })
    } finally {
      setLoading(false)
    }
  }

  const success = result?.status === 'ok'
  // INB-174: amber when a warning was surfaced (a repair/notice), not only on row rejections — a
  // zeroed-balance S&S repair rejects nothing but NULLs a column. [info] notes stay green. See
  // lib/upload/banner-tone.ts.
  const partial = result != null && deriveBannerTone(result) === 'partial'

  return (
    <div id="upload-area" className="border-t border-[#1e1e2e] pt-5 mt-8">
      <div className="text-[10px] tracking-[0.1em] text-[#3b82f6] mb-4">UPLOAD · INGEST</div>

      <form onSubmit={handleSubmit} className="bg-[#16161a] border border-[#1e1e2e] rounded-[6px] p-5 space-y-4 max-w-2xl">
        {/* Brand ID */}
        <div>
          <label className="block text-[9px] text-[#64748b] mb-1 tracking-[0.08em] uppercase">
            Brand ID (UUID)
          </label>
          <input
            type="text"
            value={brandId}
            onChange={e => setBrandId(e.target.value)}
            placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
            required
            className="w-full bg-[#111113] border border-[#1e1e2e] rounded-[3px] px-3 py-1.5 text-[11px] text-[#e2e8f0] font-mono focus:outline-none focus:border-[#3b82f6]"
          />
        </div>

        {/* Date range */}
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="block text-[9px] text-[#64748b] mb-1 tracking-[0.08em] uppercase">
              Date Range Start
              {datesRequired && <span className="text-[#ef4444]"> *</span>}
            </label>
            <input
              type="date"
              value={dateStart}
              onChange={e => setDateStart(e.target.value)}
              required={datesRequired}
              className="w-full bg-[#111113] border border-[#1e1e2e] rounded-[3px] px-3 py-1.5 text-[11px] text-[#e2e8f0] font-mono focus:outline-none focus:border-[#3b82f6]"
            />
          </div>
          <div>
            <label className="block text-[9px] text-[#64748b] mb-1 tracking-[0.08em] uppercase">
              Date Range End
              {datesRequired && <span className="text-[#ef4444]"> *</span>}
            </label>
            <input
              type="date"
              value={dateEnd}
              onChange={e => setDateEnd(e.target.value)}
              required={datesRequired}
              className="w-full bg-[#111113] border border-[#1e1e2e] rounded-[3px] px-3 py-1.5 text-[11px] text-[#e2e8f0] font-mono focus:outline-none focus:border-[#3b82f6]"
            />
          </div>
        </div>
        {datesRequired && (
          <p className="text-[9px] text-[#f59e0b] -mt-2">
            This report is period-aggregate — enter the period start/end you selected in the source UI.
          </p>
        )}

        {/* Subcategory — required for SmartScout Subcategory Brands reports */}
        <div>
          <label className="block text-[9px] text-[#64748b] mb-1 tracking-[0.08em] uppercase">
            Subcategory{' '}
            <span className="text-[#475569] normal-case tracking-normal">(SmartScout Subcategory Brands only)</span>
          </label>
          <select
            value={subcategory}
            onChange={e => setSubcategory(e.target.value)}
            className="w-full bg-[#111113] border border-[#1e1e2e] rounded-[3px] px-3 py-1.5 text-[11px] text-[#e2e8f0] font-mono focus:outline-none focus:border-[#3b82f6]"
          >
            <option value="">— not applicable —</option>
            <option value="dishwasher_detergent">Dishwasher Detergent</option>
            <option value="laundry_detergent">Laundry Detergent</option>
            <option value="laundry_stain_remover">Laundry Stain Remover</option>
            <option value="toilet_bowl_cleaner">Toilet Bowl Cleaner</option>
          </select>
        </div>

        {/* File — drag-drop + click */}
        <div>
          <label className="block text-[9px] text-[#64748b] mb-1 tracking-[0.08em] uppercase">
            CSV / JSON File
          </label>
          <div
            onClick={() => fileRef.current?.click()}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
            style={{ borderColor: isDragging ? '#3b82f6' : '#1e1e2e' }}
            className="border-2 border-dashed rounded-[3px] p-5 text-center cursor-pointer transition-colors"
          >
            {file ? (
              <div>
                <p className="text-[11px] text-[#e2e8f0]">{file.name}</p>
                <p className="text-[9px] text-[#64748b] mt-1">{(file.size / 1024).toFixed(1)} KB</p>
              </div>
            ) : (
              <div>
                <p className="text-[11px] text-[#94a3b8]">Drop a CSV or Axesso reviews JSON here, or click to select</p>
                <p className="text-[9px] text-[#475569] mt-1">All report types supported</p>
              </div>
            )}
          </div>
          <input
            ref={fileRef}
            type="file"
            accept=".csv,.json"
            className="hidden"
            onChange={e => void selectFile(e.target.files?.[0] ?? null)}
          />
        </div>

        {/* Submit */}
        <button
          type="submit"
          disabled={loading || !file || !brandId || datesMissing}
          className="w-full bg-[#3b82f6] text-[#0f0f0f] rounded-[3px] py-2 text-[11px] font-medium tracking-[0.06em] disabled:opacity-40 hover:bg-[#60a5fa] transition-colors"
        >
          {loading ? 'UPLOADING…' : 'UPLOAD & INGEST'}
        </button>

        {loading && (
          <div className="flex items-center gap-2 text-[10px] text-[#64748b]">
            <div className="w-3 h-3 border border-[#475569] border-t-[#3b82f6] rounded-full animate-spin" />
            Parsing and inserting rows — this may take a moment for large files…
          </div>
        )}
      </form>

      {result && (
        <div
          className="mt-4 rounded-[6px] border p-4 max-w-2xl"
          style={{
            borderColor: result.error ? '#ef444430' : partial ? '#f59e0b30' : '#10b98130',
            backgroundColor: result.error ? '#ef44440d' : partial ? '#f59e0b0d' : '#10b9810d',
          }}
        >
          <p
            className="text-[10px] font-medium mb-3 tracking-[0.05em]"
            style={{ color: result.error ? '#ef4444' : partial ? '#f59e0b' : '#10b981' }}
          >
            {result.error ? 'INGEST FAILED' : partial ? 'PARTIAL SUCCESS' : 'INGEST COMPLETE'}
          </p>

          {result.error ? (
            <p className="text-[10px] text-[#ef4444]">{result.error}</p>
          ) : (
            <dl className="space-y-1.5 text-[10px]">
              <ResultRow label="Report type" value={result.report_type ?? '—'} />
              {result.granularity_detected && (
                <ResultRow
                  label="Detected as"
                  value={result.granularity_detected}
                  highlight={result.granularity_detected === 'monthly' ? 'green' : undefined}
                />
              )}
              <ResultRow label="Target table" value={result.table ?? '—'} />
              {/* Four labeled facts (INB-91). Deliberately NOT presented as an
                  equation: some mappers expand one CSV row into many stored rows,
                  so received − deduped − rejected ≠ stored in general. The
                  persisted counter model lives in INB-68. The visible caption
                  below the list is the primary explanation of the received↔stored
                  gap; the title tooltips are supplementary only. */}
              <ResultRow
                label="Rows received"
                value={String(result.rows_received ?? 0)}
                title="Data rows parsed from the uploaded CSV."
              />
              {(result.rows_deduplicated ?? 0) > 0 && (
                <ResultRow
                  label="Within-batch deduped"
                  value={String(result.rows_deduplicated)}
                  title="Rows collapsed before storage because they share the table's natural key within this upload (last occurrence wins). Expected for Amazon/SmartScout exports — not an error, distinct from rejection."
                />
              )}
              {(result.rows_rejected ?? 0) > 0 && (
                <ResultRow
                  label="Validation rejected"
                  value={String(result.rows_rejected)}
                  highlight="red"
                  title="Rows that failed validation or FK resolution and were NOT stored — unlike deduped rows, these represent lost data; see Errors below."
                />
              )}
              <ResultRow
                label="Rows stored"
                value={String(result.rows_stored ?? 0)}
                highlight={success && !partial ? 'green' : undefined}
                title="Rows written to the database. May be lower than received (within-batch dedup) or higher (some reports expand one CSV row into many, e.g. keyword-rank date columns) — a gap in either direction is normal."
              />
            </dl>
          )}

          {!result.error && (
            <p className="text-[9px] text-[#64748b] mt-3 leading-relaxed">
              Received and stored counts often differ — some reports collapse duplicate or variation
              rows during processing, others expand one row into several. A difference in either
              direction is expected; only <span className="text-[#ef4444]">Validation rejected</span>{' '}
              means rows failed and were lost.
            </p>
          )}

          {result.parse_errors && result.parse_errors.length > 0 && (
            // INB-174: on a partial (a warning/repair or rejection) the block reads amber, not a muted
            // grey footnote on a green card — the whole point of item 3 is the operator sees the repair.
            <div className="mt-3">
              <p className="text-[9px] mb-1" style={{ color: partial ? '#f59e0b' : '#64748b' }}>
                {partial ? 'Warnings' : 'Notes'}
              </p>
              <ul
                className="text-[9px] space-y-0.5 max-h-24 overflow-y-auto"
                style={{ color: partial ? '#f59e0b' : '#64748b' }}
              >
                {result.parse_errors.map((e, i) => <li key={i}>{e}</li>)}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function ResultRow({
  label,
  value,
  highlight,
  title,
}: {
  label: string
  value: string
  highlight?: 'green' | 'red'
  title?: string
}) {
  return (
    <div className="flex justify-between" title={title}>
      <dt className="text-[#64748b]">{label}</dt>
      <dd
        style={{
          color: highlight === 'green' ? '#10b981' : highlight === 'red' ? '#ef4444' : '#e2e8f0',
        }}
      >
        {value}
      </dd>
    </div>
  )
}
