// SmartScout renamed two Subcategory Brands columns in June 2026: "Estimated Monthly Revenue" →
// "Monthly Revenue" and "Average Number of Sellers" → "Avg. Number of Sellers". The mapper only
// knew the old names, so est_monthly_revenue and avg_num_sellers were silently stored NULL.
// The header row and the data row below are copied from a real December 2026 export.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseCSV } from '../lib/csv-parser.ts'
import { detectReportType } from '../lib/report-detector.ts'
import { mapSmartscoutSubcategoryBrands } from '../lib/mappers/smartscout-subcategory-brands.ts'

const CURRENT_HEADERS =
  '"","Brand","Monthly Revenue","Market Share","Market Share Change","Ad Spend Share","Dominant Seller Country","Avg. Number of Sellers","Average Package Volume","Estimated Monthly Units Sold","Number of ASINs","Total Review Count","Average Review Count","Average Rating","Average Page Score","Average Price"'
const LEGACY_HEADERS = CURRENT_HEADERS
  .replace('"Monthly Revenue"', '"Estimated Monthly Revenue"')
  .replace('"Avg. Number of Sellers"', '"Average Number of Sellers"')
const DATA_ROW =
  '"","Tide","8573071.200000001","0.1846881678100542","-0.017","0.089","US","3.3764044943820224","0.31414772727272744","496408","178","3722818","20914.70786516854","4.729775280898866","7.25","27.54887640449434"'

const EXPECTED = {
  brand_id: 'brand-1',
  snapshot_date: '2026-12-30',
  brand_name: 'Tide',
  subcategory: 'laundry_detergent',
  est_monthly_revenue: 8573071.200000001,
  market_share: 0.1846881678100542,
  market_share_change: -0.017,
  ad_spend_share: 0.089,
  dominant_seller_country: 'US',
  avg_num_sellers: 3.3764044943820224,
  avg_package_volume: 0.31414772727272744,
  est_monthly_units: 496408,
  num_asins: 178,
  total_review_count: 3722818,
  avg_review_count: 20914.70786516854,
  avg_rating: 4.729775280898866,
  avg_page_score: 7.25,
  avg_price: 27.54887640449434,
}

for (const [label, headers] of [['current', CURRENT_HEADERS], ['legacy', LEGACY_HEADERS]] as const) {
  test(`SmartScout Subcategory Brands: every column maps from the ${label} headers`, () => {
    const parsed = parseCSV('\uFEFF' + headers + '\n' + DATA_ROW + '\n')
    const mapped = mapSmartscoutSubcategoryBrands(parsed.rows[0], 'brand-1', {
      date_range_start: '2026-12-30',
      subcategory: 'laundry_detergent',
    })
    assert.deepEqual(mapped, [EXPECTED])
  })

  test(`SmartScout Subcategory Brands: ${label} headers are detected`, () => {
    const parsed = parseCSV('\uFEFF' + headers + '\n' + DATA_ROW + '\n')
    assert.equal(detectReportType(parsed.headers)?.reportType, 'smartscout_subcategory_brands')
  })
}
