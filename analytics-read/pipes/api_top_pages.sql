SELECT
    case when post_uuid = 'undefined' then '' else post_uuid end AS post_uuid,
    pathname,
    uniqExact(session_id) AS visits
FROM analytics._mv_hits h
INNER JOIN (@@filtered_sessions@@) fs ON fs.session_id = h.session_id
WHERE site_uuid = getSetting('analytics_site')
  AND (empty({member_status:Array(String)}) OR member_status IN (
        SELECT arrayJoin({member_status:Array(String)} || if(has({member_status:Array(String)}, 'paid'), ['comped', 'gift'], []))))
  AND ({location:Nullable(String)} IS NULL OR location = {location:Nullable(String)})
  AND ({pathname:Nullable(String)} IS NULL OR pathname = {pathname:Nullable(String)})
  AND ({post_uuid:Nullable(String)} IS NULL OR post_uuid = {post_uuid:Nullable(String)})
  AND ({gift_link:Nullable(String)} IS NULL OR if({gift_link:Nullable(String)} IN ('false', '0'), gift_link = '', gift_link != ''))
  AND ({post_type:Nullable(String)} IS NULL OR if({post_type:Nullable(String)} = 'post', post_type = 'post', (post_type != 'post' OR post_type IS NULL)))
GROUP BY post_uuid, pathname
ORDER BY visits DESC
LIMIT {skip:Int32}, {limit:Int32}
