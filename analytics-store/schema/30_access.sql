-- Analytics store: two users and one row policy. Passwords are supplied at apply time from the
-- environment; the rendered file never holds a real value.
CREATE USER IF NOT EXISTS analytics_ingest IDENTIFIED BY '{INGEST_PASSWORD}';
CREATE USER IF NOT EXISTS analytics_query IDENTIFIED BY '{QUERY_PASSWORD}';

-- Ingest: insert only, on the raw table and the materialisation it feeds.
GRANT INSERT ON analytics.analytics_events TO analytics_ingest;
GRANT INSERT ON analytics._mv_hits TO analytics_ingest;

-- Query: select only. The row policy filters every select to the site named by the per-query
-- setting; a query that names no site is expected to fail, since getSetting has no value to read; the live check must show it.
GRANT SELECT ON analytics.analytics_events TO analytics_query;
GRANT SELECT ON analytics._mv_hits TO analytics_query;
CREATE ROW POLICY IF NOT EXISTS site_isolation_events ON analytics.analytics_events USING site_uuid = getSetting('analytics_site') TO analytics_query;
CREATE ROW POLICY IF NOT EXISTS site_isolation_hits ON analytics._mv_hits USING site_uuid = getSetting('analytics_site') TO analytics_query;
