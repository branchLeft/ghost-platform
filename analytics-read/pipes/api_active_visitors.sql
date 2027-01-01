SELECT uniqExact(session_id) AS active_visitors
FROM ghost_analytics._mv_hits
WHERE site_uuid = {site_uuid:String}
  AND timestamp >= (now() - INTERVAL 5 MINUTE)
  AND ({post_uuid:Nullable(String)} IS NULL OR post_uuid = {post_uuid:Nullable(String)})
  AND ({gift_link:Nullable(String)} IS NULL OR if({gift_link:Nullable(String)} IN ('false', '0'), gift_link = '', gift_link != ''))
