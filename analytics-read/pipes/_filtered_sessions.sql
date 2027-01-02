-- query-time pipe filtered_sessions: two nodes -> two subqueries
SELECT session_id FROM (
    SELECT DISTINCT session_id
    FROM analytics._mv_hits
    WHERE site_uuid = getSetting('analytics_site')
      AND timestamp >= toDateTime(coalesce({date_from:Nullable(Date)}, dateAdd(day, -7, today())), {timezone:String})
      AND timestamp <  toDateTime(coalesce({date_to:Nullable(Date)}, today()), {timezone:String}) + INTERVAL 1 DAY
      AND (empty({member_status:Array(String)}) OR member_status IN (
            SELECT arrayJoin({member_status:Array(String)} || if(has({member_status:Array(String)}, 'paid'), ['comped', 'gift'], []))))
      AND ({location:Nullable(String)} IS NULL OR location = {location:Nullable(String)})
      AND ({pathname:Nullable(String)} IS NULL OR pathname = {pathname:Nullable(String)})
      AND ({post_uuid:Nullable(String)} IS NULL OR post_uuid = {post_uuid:Nullable(String)})
      AND ({gift_link:Nullable(String)} IS NULL OR if({gift_link:Nullable(String)} IN ('false', '0'), gift_link = '', gift_link != ''))
) sfha
WHERE
    ({source:Nullable(String)} IS NULL AND {device:Nullable(String)} IS NULL AND {utm_source:Nullable(String)} IS NULL
     AND {utm_medium:Nullable(String)} IS NULL AND {utm_campaign:Nullable(String)} IS NULL
     AND {utm_term:Nullable(String)} IS NULL AND {utm_content:Nullable(String)} IS NULL)
    OR session_id IN (
        SELECT session_id FROM (@@mv_session_data@@) sd
        WHERE first_pageview >= toDateTime(coalesce({date_from:Nullable(Date)}, dateAdd(day, -7, today())), {timezone:String})
          AND first_pageview <  toDateTime(coalesce({date_to:Nullable(Date)}, today()), {timezone:String}) + INTERVAL 1 DAY
          AND ({source:Nullable(String)} IS NULL OR source = {source:Nullable(String)})
          AND ({device:Nullable(String)} IS NULL OR device = {device:Nullable(String)})
          AND ({utm_source:Nullable(String)} IS NULL OR utm_source = {utm_source:Nullable(String)})
          AND ({utm_medium:Nullable(String)} IS NULL OR utm_medium = {utm_medium:Nullable(String)})
          AND ({utm_campaign:Nullable(String)} IS NULL OR utm_campaign = {utm_campaign:Nullable(String)})
          AND ({utm_term:Nullable(String)} IS NULL OR utm_term = {utm_term:Nullable(String)})
          AND ({utm_content:Nullable(String)} IS NULL OR utm_content = {utm_content:Nullable(String)})
    )
