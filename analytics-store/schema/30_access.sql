-- Analytics store: two users and one row policy. Passwords are supplied at apply time from the
-- environment; the rendered file never holds a real value.
-- The ingest user's inserts into the materialisation are deduplicated with the raw table's blocks, so a
-- retried insert (same insert_deduplication_token) leaves one row per event in the view too.
CREATE USER IF NOT EXISTS analytics_ingest IDENTIFIED BY '{INGEST_PASSWORD}'
SETTINGS deduplicate_blocks_in_dependent_materialized_views = 1;
CREATE USER IF NOT EXISTS analytics_query IDENTIFIED BY '{QUERY_PASSWORD}';

-- Query settings profile: the query user may change no setting except analytics_site, which names
-- the one site a query reads. Created before the user is assigned to it, so the read listener never
-- connects as analytics_query without it. The query cache is off, so one site's rows are never served
-- to a query that named another.
CREATE SETTINGS PROFILE IF NOT EXISTS analytics_query_profile
SETTINGS readonly = 1, use_query_cache = 0 READONLY, analytics_site CHANGEABLE_IN_READONLY TO analytics_query;
ALTER USER analytics_query SETTINGS PROFILE 'analytics_query_profile';

-- Ingest: insert only, on the raw table and the materialisation it feeds.
GRANT INSERT ON analytics.analytics_events TO analytics_ingest;
GRANT INSERT ON analytics._mv_hits TO analytics_ingest;

-- The materialisation's definer: reads the raw table it is fed from, writes the view it fills.
GRANT SELECT ON analytics.analytics_events TO analytics_definer;
GRANT INSERT ON analytics._mv_hits TO analytics_definer;

-- Query: select only. The row policy filters every select to the site named by the per-query
-- setting; a query that names no site is expected to fail, since getSetting has no value to read; the live check must show it.
GRANT SELECT ON analytics.analytics_events TO analytics_query;
GRANT SELECT ON analytics._mv_hits TO analytics_query;
CREATE ROW POLICY IF NOT EXISTS site_isolation_events ON analytics.analytics_events USING site_uuid = getSetting('analytics_site') TO analytics_query;
CREATE ROW POLICY IF NOT EXISTS site_isolation_hits ON analytics._mv_hits USING site_uuid = getSetting('analytics_site') TO analytics_query;
