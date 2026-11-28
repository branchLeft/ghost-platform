-- Analytics store: the one materialisation. Every raw row becomes one _mv_hits row, site carried unchanged.
CREATE MATERIALIZED VIEW IF NOT EXISTS analytics.mv_hits TO analytics._mv_hits AS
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
