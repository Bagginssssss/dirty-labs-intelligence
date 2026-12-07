export type Severity = 'critical' | 'warning' | 'watch' | 'info';
export type Domain = 'PPC' | 'BUSINESS' | 'SEO';

export type DashboardPeriod = {
  start: string;
  end: string;
  label: string;
  effectiveLabel: string;
  fellBack: boolean;
};

export type GoalCardId =
  | 'total_sales' | 'ad_spend' | 'ppc_roas' | 'mer'
  | 'aov' | 'ntb_customers' | 'cac' | 'ss_revenue';

export type GoalCard = {
  id: GoalCardId;
  label: string;
  value: string;
  target: string;
  /** Number for percentage variance, or string like "on track" */
  variance: number | string | null;
  pacing: number | null;
  freshnessDate: string;
  sourceTag?: string;
  warning?: string;
};

export type Alert = {
  id: string;
  severity: Severity;
  domain: Domain;
  entity: string;
  figure: string;
  description: string;
  recommendation: string;
  href: string;
  metric: string;
};

export type AlertSummary = {
  total: number;
  critical: number;
  warning: number;
  watch: number;
};

export type SubcategoryRankRow = {
  key: 'dishwasher' | 'laundry' | 'stain_remover' | 'toilet';
  label: string;
  rank: number | null;
  rankChange: number | null;        // prior_rank - current_rank; positive = improved
  priorSnapshotDate: string | null; // ISO date of the snapshot used for rankChange
  topTitle: string | null;          // title of the best-ranked DL product in this subcategory
  snapshotDate: string;
};

export type MarketShareRow = {
  brand: string;
  share: number;
  mom: number | null;
  isOurs: boolean;
};

export type MarketShareView = {
  subcategory: 'dishwasher' | 'laundry' | 'stain_remover' | 'toilet';
  label: string;
  dlRow: MarketShareRow | null;  // Dirty Labs' own row; null when not ranked in this subcategory
  dlRank: number | null;         // 1-indexed rank by market_share; null when absent
  totalBrands: number;           // total brands with data in this subcategory
  rows: MarketShareRow[];        // top competitors by market_share (DL excluded)
  snapshotDate: string;
};

export type CVRBuyBoxRow = {
  asinShortName: string;
  asin: string;
  cvr: number;
  cvrTrend: 'above' | 'average' | 'below';
  cvrDelta: number | null;     // pp delta vs prior period; null when no prior data
  priorPeriodLabel: string;    // e.g. "Prior March 2026"
  buyBox: number;
};

export type SSCards = {
  activeSubs: number | null; // NULL = no balance in the period (INB-206 G5); 0 is a real zero
  activeSubsMoM: number | null;
  ssRevenue: number;
  ssRevenueMoM: number | null;
  penetration: number | null;
  penetrationMoM: number | null;
};

export type BundleCards = {
  revenue: number;
  revenueWoW: number | null;
  shareOfTotal: number | null;
  shareOfTotalChange: number | null;
  units: number;
  unitsWoW: number | null;
  windowLabel: string;
  lastUploadDate: string | null;
};

export type BusinessHealthData = {
  subcategoryRanks: SubcategoryRankRow[];
  marketShare: MarketShareView[];
  defaultMarketShareKey: MarketShareView['subcategory'];
  cvrBuyBox: CVRBuyBoxRow[];
  ss: SSCards;
  bundles: BundleCards;
};

export type PPCStatRow = {
  id: 'spend' | 'paid_sales' | 'roas' | 'sb_share' | 'organic';
  label: string;
  primary: string;
  secondary: string;
  tone?: 'neutral' | 'positive' | 'warning' | 'critical';
};

export type HarvestRow = {
  search_term: string;
  campaign_name: string | null;
  roas: number | null;
  orders: number;
  clicks: number;
  spend: number;
  sales: number;
};

export type CampaignStatus = 'top' | 'watching' | 'waste' | 'new';

export type CampaignRow = {
  id: string;
  name: string;
  adType: 'SP' | 'SB' | 'SBV';
  spend: number;
  roas: number | null;
  orders: number;
  impressions: number;
  status: CampaignStatus;
  pinned?: boolean;
};

export type PPCDataCompleteness = {
  sbAvailableFrom: string | null;
  isComplete: boolean;
};

export type PPCSnapshot = {
  stats: PPCStatRow[];
  campaigns: CampaignRow[];
  ppcDataCompleteness: PPCDataCompleteness;
  harvestReady: HarvestRow[];
  harvestInvestigation: HarvestRow[];
};

export type SQPRow = {
  query: string;
  purchaseShare: number;
  searchVolume: number;
};

export type RankMover = {
  rank: number;
  keyword: string;
  asinShortName: string;
  asin: string;
  delta: number;
};

export type SearchIntelData = {
  brandQueries: SQPRow[];
  shareGaps: SQPRow[];
  sqpReportPeriod: string;
  /** Cadence of the SQP rows in the window ('wk' | 'mo'); null = mixed/unknown → omit the unit (INB-143). */
  volumeUnit: 'wk' | 'mo' | null;
  rankMovers: RankMover[];
  rankWindowLabel: string;
};

export type IngestStatus = {
  monthsLoaded: number;
  backfillStatus: string;
  spApiConnected: boolean;
};

export type VirtualBundlePerBundle = {
  bundle_asin: string;
  bundle_name: string | null;
  sales_90d: number;
  margin_pct: number | null;
  profit_90d: number | null;
};

export type VirtualBundleSnapshot = {
  snapshot_date: string;
  week_number: number;
  total_sales_90d: number;
  per_bundle: VirtualBundlePerBundle[];
};

export type VirtualBundleData = {
  latest: VirtualBundleSnapshot | null;
  wow: { prior: VirtualBundleSnapshot | null; change_pct: number | null };
  qoq: { prior: VirtualBundleSnapshot | null; change_pct: number | null };
  timeSeries: Array<{ snapshot_date: string; week_number: number; total_sales_90d: number }>;
  perBundleTimeSeries: Array<{
    bundle_asin: string;
    bundle_name: string | null;
    points: Array<{ snapshot_date: string; sales_90d: number }>;
  }>;
};

export type DashboardData = {
  period: DashboardPeriod;
  goals: GoalCard[];
  alerts: Alert[];
  alertSummary: AlertSummary;
  businessHealth: BusinessHealthData;
  ppc: PPCSnapshot;
  search: SearchIntelData;
  virtualBundles: VirtualBundleData;
  status: IngestStatus;
};
