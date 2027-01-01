import type { SupabaseClient } from '@supabase/supabase-js'

// INB-240 — keeps one row per Amazon campaign / ad group when it is renamed in Amazon.
//
// Unified ads files carry Amazon's ID next to the name. Before any row is stored, this step
//   • renames the stored row when a known ID arrives with a new name, and
//   • records the ID on a row that was stored by name only.
// Every check runs before the first write, and an unreadable table throws, so a file is either
// matched for certain or not stored.

export interface AmazonIds {
  campaigns: Map<string, string>              // campaign name → Amazon campaign ID
  adGroups: Map<string, Map<string, string>>  // campaign name → ad group name → Amazon ad group ID
}

interface Stored { id: string; name: string; amazonId: string | null; previous: string[] }
interface Change { id: string; from: string; patch: Record<string, unknown> }

interface Level {
  table: 'campaigns' | 'ad_groups'
  label: string
  parent: 'brand_id' | 'campaign_id'
  key: 'campaign_id' | 'ad_group_id'
  nameColumn: 'campaign_name' | 'ad_group_name'
  amazonColumn: 'amazon_campaign_id' | 'amazon_ad_group_id'
  resultTables: string[]
}
const CAMPAIGN: Level = {
  table: 'campaigns', label: 'campaign', parent: 'brand_id', key: 'campaign_id',
  nameColumn: 'campaign_name', amazonColumn: 'amazon_campaign_id',
  resultTables: ['sp_campaign_performance', 'sp_targeting_report', 'sp_search_term_report', 'purchased_product_report'],
}
const AD_GROUP: Level = {
  table: 'ad_groups', label: 'ad group', parent: 'campaign_id', key: 'ad_group_id',
  nameColumn: 'ad_group_name', amazonColumn: 'amazon_ad_group_id',
  resultTables: ['sp_targeting_report', 'sp_search_term_report'],
}

const PAGE = 1000

// A first upload records hundreds of IDs one by one, and one dropped connection used to stop the whole
// file. Reads and updates by row ID are safe to repeat. Errors the database itself returns are not retried.
async function withRetry<T extends { error: { message: string } | null }>(send: () => PromiseLike<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const result = await send()
    if (!result.error?.message.includes('fetch failed') || attempt === 4) return result
    await new Promise(resolve => setTimeout(resolve, 250 * 2 ** (attempt - 1)))
  }
}

async function readStored(db: SupabaseClient, level: Level, parentId: string): Promise<Stored[]> {
  const out: Stored[] = []
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await withRetry(() => db.from(level.table)
      .select(`id, ${level.key}, ${level.amazonColumn}, previous_names`)
      .eq(level.parent, parentId).order('id').range(from, from + PAGE - 1))
    if (error) throw new Error(`could not read ${level.table} to match Amazon IDs: ${error.message}`)
    const rows = (data ?? []) as unknown as Record<string, unknown>[]
    out.push(...rows.map(r => ({
      id: r.id as string,
      name: r[level.key] as string,
      amazonId: (r[level.amazonColumn] as string | null) ?? null,
      previous: (r.previous_names as string[] | null) ?? [],
    })))
    if (rows.length < PAGE) return out
  }
}

async function holdsResults(db: SupabaseClient, level: Level, id: string): Promise<boolean> {
  for (const table of level.resultTables) {
    const { data, error } = await withRetry(() => db.from(table).select('id').eq(level.key, id).limit(1))
    if (error) throw new Error(`could not check ${table} for ${level.label} results: ${error.message}`)
    if (data && data.length > 0) return true
  }
  return false
}

async function planLevel(db: SupabaseClient, level: Level, stored: Stored[], wanted: Map<string, string>) {
  const changes: Change[] = []
  for (const [name, amazonId] of wanted) {
    const known = stored.find(r => r.amazonId === amazonId)
    const unclaimed = stored.find(r => r.name === name && r.amazonId === null)
    if (known && known.name !== name) {
      if (unclaimed && await holdsResults(db, level, unclaimed.id)) {
        return { error: `the ${level.label} "${known.name}" was renamed to "${name}" in Amazon, and both names already hold results here. Storing this file could count them twice. The two need to be merged first.` }
      }
      const previous = [...new Set([...known.previous, known.name])].filter(n => n !== name)
      changes.push({ id: known.id, from: known.name, patch: { [level.key]: name, [level.nameColumn]: name, previous_names: previous } })
    } else if (!known && unclaimed) {
      changes.push({ id: unclaimed.id, from: name, patch: { [level.amazonColumn]: amazonId } })
    }
  }
  return { changes }
}

/** Matches stored campaigns and ad groups to Amazon's IDs. An error means nothing was written. */
export async function reconcileAmazonIds(
  db: SupabaseClient, brandId: string, ids: AmazonIds,
): Promise<{ error: string } | { notes: string[] }> {
  const plans: { level: Level; changes: Change[] }[] = []

  const campaigns = await readStored(db, CAMPAIGN, brandId)
  const campaignPlan = await planLevel(db, CAMPAIGN, campaigns, ids.campaigns)
  if ('error' in campaignPlan) return { error: campaignPlan.error as string }
  plans.push({ level: CAMPAIGN, changes: campaignPlan.changes })

  const jobs = [...ids.adGroups].flatMap(([campaignName, wanted]) => {
    const amazonId = ids.campaigns.get(campaignName)
    const row = campaigns.find(c => c.amazonId === amazonId) ??
      campaigns.find(c => c.name === campaignName && c.amazonId === null)
    return row ? [{ row, wanted }] : []
  })
  for (let i = 0; i < jobs.length; i += 10) {
    const results = await Promise.all(jobs.slice(i, i + 10).map(async ({ row, wanted }) =>
      planLevel(db, AD_GROUP, await readStored(db, AD_GROUP, row.id), wanted)))
    for (const plan of results) {
      if ('error' in plan) return { error: plan.error as string }
      plans.push({ level: AD_GROUP, changes: plan.changes })
    }
  }

  const notes: string[] = []
  for (const { level, changes } of plans) {
    for (const { id, from, patch } of changes) {
      const { error } = await withRetry(() => db.from(level.table).update(patch).eq('id', id))
      if (error) throw new Error(`could not update ${level.label} "${from}": ${error.message}`)
      if (patch[level.key]) notes.push(`[info] Amazon renamed the ${level.label} "${from}" to "${patch[level.key]}". Its history was kept together.`)
    }
  }
  return { notes }
}
