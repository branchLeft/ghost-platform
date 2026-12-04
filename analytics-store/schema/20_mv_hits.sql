-- Analytics store: the one materialisation. Every raw row becomes one _mv_hits row, site carried unchanged.
-- It runs as its definer, not as the ingest user, which holds INSERT only: the definer reads the raw table
-- and writes the view (grants in 30_access.sql). The definer has no login: HOST NONE admits no connection.
CREATE USER IF NOT EXISTS analytics_definer HOST NONE;
CREATE MATERIALIZED VIEW IF NOT EXISTS analytics.mv_hits TO analytics._mv_hits
DEFINER = analytics_definer SQL SECURITY DEFINER AS
SELECT
    site_uuid,
    timestamp,
    inserted_at,
    action,
    version,
    session_id,
    JSONExtractString(payload, 'pathname') AS pathname,
    JSONExtractString(payload, 'post_uuid') AS post_uuid,
    JSONExtractString(payload, 'referrer') AS source,
    JSONExtractString(payload, 'device') AS device
FROM analytics.analytics_events;
