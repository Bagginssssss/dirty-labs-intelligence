-- 064: INB-240 — remember Amazon's own ID for each campaign and ad group.
--
-- campaigns.campaign_id and ad_groups.ad_group_id hold NAMES. A campaign renamed in Amazon therefore
-- became a second campaign here, and re-exported days were counted under both names (22 campaigns,
-- $11.9K of spend, May-June 2026). With Amazon's ID stored, the loader renames the row in place.
--
-- Additive only: no existing row changes and the current loader keeps working. IDs fill in from the
-- next upload of each unified report. previous_names lets files without IDs (Scale Insights bid log)
-- find a campaign by a name it used to have.
--
-- Apply BEFORE deploying the matching loader change. To undo: drop the two indexes and four columns.
BEGIN;

ALTER TABLE public.campaigns
  ADD COLUMN amazon_campaign_id text CHECK (amazon_campaign_id ~ '^[0-9]+$'),
  ADD COLUMN previous_names text[] NOT NULL DEFAULT '{}';

ALTER TABLE public.ad_groups
  ADD COLUMN amazon_ad_group_id text CHECK (amazon_ad_group_id ~ '^[0-9]+$'),
  ADD COLUMN previous_names text[] NOT NULL DEFAULT '{}';

-- One row per Amazon ID. Rows without an ID yet are not restricted.
CREATE UNIQUE INDEX uq_campaigns_amazon_id ON public.campaigns (brand_id, amazon_campaign_id);
CREATE UNIQUE INDEX uq_ad_groups_amazon_id ON public.ad_groups (campaign_id, amazon_ad_group_id);

COMMIT;
