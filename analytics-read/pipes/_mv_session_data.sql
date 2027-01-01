-- query-time pipe mv_session_data (not a materialisation in Ghost's tree)
SELECT
    site_uuid, session_id, pageviews, first_pageview, last_pageview,
    last_pageview - first_pageview AS duration,
    pageviews = 1 AS is_bounce,
    source, device, utm_source, utm_medium, utm_campaign, utm_term, utm_content
FROM (
    SELECT
        site_uuid, session_id,
        count() AS pageviews,
        min(timestamp) AS first_pageview,
        max(timestamp) AS last_pageview,
        argMin(source, timestamp) AS source,
        argMin(device, timestamp) AS device,
        argMin(utm_source, timestamp) AS utm_source,
        argMin(utm_medium, timestamp) AS utm_medium,
        argMin(utm_campaign, timestamp) AS utm_campaign,
        argMin(utm_term, timestamp) AS utm_term,
        argMin(utm_content, timestamp) AS utm_content
    FROM analytics._mv_hits
    WHERE site_uuid = getSetting('analytics_site')
      AND ({date_from:Nullable(Date)} IS NULL OR timestamp >= toDateTime({date_from:Nullable(Date)}, {timezone:String}))
      AND ({date_to:Nullable(Date)} IS NULL OR timestamp < toDateTime({date_to:Nullable(Date)}, {timezone:String}) + INTERVAL 1 DAY)
    GROUP BY site_uuid, session_id
)
