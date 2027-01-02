SELECT post_uuid, pathname, sum(visits) AS visits
FROM (
    SELECT post_uuid, pathname, uniqExact(session_id) AS visits
    FROM analytics._mv_hits
    WHERE site_uuid = getSetting('analytics_site')
      AND ({date_from:Nullable(Date)} IS NULL OR toDate(timestamp, {timezone:String}) >= toDate(assumeNotNull({date_from:Nullable(Date)}), {timezone:String}))
      AND toDate(timestamp, {timezone:String}) <= if({date_to:Nullable(Date)} IS NULL, toDate(now(), {timezone:String}), toDate(assumeNotNull({date_to:Nullable(Date)}), {timezone:String}))
      AND toDate(timestamp, {timezone:String}) != toDate(now(), {timezone:String})
      AND (empty({member_status:Array(String)}) OR member_status IN (
            SELECT arrayJoin({member_status:Array(String)} || if(has({member_status:Array(String)}, 'paid'), ['comped', 'gift'], []))))
      AND ({pathname:Nullable(String)} IS NULL OR pathname = {pathname:Nullable(String)})
      AND ({post_uuid:Nullable(String)} IS NULL OR post_uuid = {post_uuid:Nullable(String)})
      AND ({post_type:Nullable(String)} IS NULL OR if({post_type:Nullable(String)} = 'post', post_type = 'post', (post_type != 'post' OR post_type = '')))
    GROUP BY post_uuid, pathname
    UNION ALL
    SELECT case when post_uuid = 'undefined' then '' else post_uuid end AS post_uuid, pathname, uniqExact(session_id) AS visits
    FROM analytics._mv_hits
    WHERE site_uuid = getSetting('analytics_site')
      AND toDate(timestamp, {timezone:String}) = toDate(now(), {timezone:String})
      AND ({date_from:Nullable(Date)} IS NULL OR timestamp >= toDateTime(assumeNotNull({date_from:Nullable(Date)}), {timezone:String}))
      AND timestamp < if({date_to:Nullable(Date)} IS NULL, toDateTime(now(), {timezone:String}), toDateTime(assumeNotNull({date_to:Nullable(Date)}), {timezone:String})) + INTERVAL 1 DAY
      AND (empty({member_status:Array(String)}) OR member_status IN (
            SELECT arrayJoin({member_status:Array(String)} || if(has({member_status:Array(String)}, 'paid'), ['comped', 'gift'], []))))
      AND ({pathname:Nullable(String)} IS NULL OR pathname = {pathname:Nullable(String)})
      AND ({post_uuid:Nullable(String)} IS NULL OR post_uuid = {post_uuid:Nullable(String)})
      AND ({post_type:Nullable(String)} IS NULL OR if({post_type:Nullable(String)} = 'post', post_type = 'post', (post_type != 'post' OR post_type = '')))
    GROUP BY post_uuid, pathname
)
GROUP BY post_uuid, pathname
ORDER BY visits DESC
LIMIT {skip:Int32}, {limit:Int32}
