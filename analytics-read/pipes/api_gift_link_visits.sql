SELECT gift_link, uniqExact(session_id) AS visits, count() AS views, max(timestamp) AS last_seen
FROM analytics._mv_hits
WHERE site_uuid = getSetting('analytics_site')
  AND gift_link != ''
  AND ({date_from:Nullable(Date)} IS NULL OR timestamp >= toDateTime({date_from:Nullable(Date)}, {timezone:String}))
  AND ({date_to:Nullable(Date)} IS NULL OR timestamp < toDateTime({date_to:Nullable(Date)}, {timezone:String}) + INTERVAL 1 DAY)
  AND ({post_uuid:Nullable(String)} IS NULL OR post_uuid = {post_uuid:Nullable(String)})
  AND ({gift_link:Nullable(String)} IS NULL OR gift_link = {gift_link:Nullable(String)})
GROUP BY gift_link
ORDER BY visits DESC
