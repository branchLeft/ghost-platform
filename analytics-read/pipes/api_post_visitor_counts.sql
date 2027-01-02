SELECT post_uuid, uniqExact(session_id) AS visits
FROM ghost_analytics._mv_hits
WHERE site_uuid = {site_uuid:String}
  AND post_uuid IN {post_uuids:Array(String)}
GROUP BY post_uuid
ORDER BY visits DESC
