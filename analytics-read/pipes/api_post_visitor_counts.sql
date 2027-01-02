SELECT post_uuid, uniqExact(session_id) AS visits
FROM analytics._mv_hits
WHERE site_uuid = getSetting('analytics_site')
  AND post_uuid IN {post_uuids:Array(String)}
GROUP BY post_uuid
ORDER BY visits DESC
