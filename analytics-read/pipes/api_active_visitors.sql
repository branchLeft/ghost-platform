SELECT uniqExact(session_id) AS active_visitors
FROM analytics._mv_hits
WHERE site_uuid = getSetting('analytics_site')
  AND timestamp >= (now() - INTERVAL 5 MINUTE)
  AND ({post_uuid:Nullable(String)} IS NULL OR post_uuid = {post_uuid:Nullable(String)})
  AND ({gift_link:Nullable(String)} IS NULL OR if({gift_link:Nullable(String)} IN ('false', '0'), gift_link = '', gift_link != ''))
