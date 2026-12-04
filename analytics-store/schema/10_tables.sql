-- Analytics store: one row per page view, keyed by the site the edge stamped.
-- The expiry token below is rendered from config/retention.env; it is empty until the owner sets the period.
CREATE TABLE IF NOT EXISTS analytics.analytics_events
(
    `timestamp` DateTime,
    `site_uuid` LowCardinality(String),
    `session_id` String,
    `action` LowCardinality(String),
    `version` LowCardinality(String),
    `payload` String,
    `inserted_at` DateTime64(3) DEFAULT now64(3)
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(timestamp)
ORDER BY (site_uuid, timestamp)
{EXPIRY}
SETTINGS non_replicated_deduplication_window = 1000;

CREATE TABLE IF NOT EXISTS analytics._mv_hits
(
    `site_uuid` LowCardinality(String),
    `timestamp` DateTime,
    `inserted_at` DateTime64(3),
    `action` LowCardinality(String),
    `version` LowCardinality(String),
    `session_id` String,
    `pathname` String,
    `post_uuid` String,
    `source` String,
    `device` String
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(timestamp)
ORDER BY (site_uuid, timestamp, session_id)
{EXPIRY}
SETTINGS non_replicated_deduplication_window = 1000;
