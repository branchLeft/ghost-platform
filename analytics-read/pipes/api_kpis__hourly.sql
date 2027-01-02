WITH
    toStartOfDay(toDate(coalesce({date_from:Nullable(Date)}, today() - 7))) AS start,
    toStartOfDay(toDate(coalesce({date_to:Nullable(Date)}, today()))) AS end_,
    ({pathname:Nullable(String)} IS NOT NULL OR {post_uuid:Nullable(String)} IS NOT NULL OR {gift_link:Nullable(String)} IS NOT NULL) AS hit_scoped,
    if({current_time:Nullable(String)} IS NULL, toTimezone(now(), {timezone:String}), toDateTime(assumeNotNull({current_time:Nullable(String)}), {timezone:String})) AS current_time_,
    if(toDate(end_) = toDate(current_time_), least(timestampAdd(end_, INTERVAL 1 DAY), timestampAdd(start, toIntervalHour(toHour(current_time_) + 1))), timestampAdd(end_, INTERVAL 1 DAY)) AS end_exclusive,
    timeseries AS (
        SELECT arrayJoin(arrayMap(x -> toDateTime(toString(toDateTime(x)), {timezone:String}), range(toUInt32(toDateTime(start)), toUInt32(end_exclusive), 3600))) AS date
    ),
    session_metrics AS (
        SELECT site_uuid, toStartOfHour(toTimezone(first_pageview, {timezone:String})) AS date, session_id, pageviews, is_bounce, duration AS session_sec
        FROM (@@mv_session_data@@) sd
        INNER JOIN (@@filtered_sessions@@) fs ON fs.session_id = sd.session_id
        WHERE site_uuid = getSetting('analytics_site')
    ),
    data AS (
        SELECT a.date, uniq(DISTINCT s.session_id) AS visits, sum(s.pageviews) AS pageviews,
               truncate(avg(s.is_bounce), 2) AS bounce_rate, truncate(avg(s.session_sec), 2) AS avg_session_sec
        FROM timeseries a INNER JOIN session_metrics s ON a.date = s.date
        GROUP BY a.date ORDER BY a.date
    ),
    pathname_pageviews AS (
        SELECT toStartOfHour(toTimezone(timestamp, {timezone:String})) AS date, count() AS pageviews
        FROM timeseries a
        INNER JOIN analytics._mv_hits h ON a.date = toStartOfHour(toTimezone(timestamp, {timezone:String}))
        INNER JOIN (@@filtered_sessions@@) fs ON fs.session_id = h.session_id
        WHERE site_uuid = getSetting('analytics_site')
          AND (empty({member_status:Array(String)}) OR member_status IN (
                SELECT arrayJoin({member_status:Array(String)} || if(has({member_status:Array(String)}, 'paid'), ['comped', 'gift'], []))))
          AND ({location:Nullable(String)} IS NULL OR location = {location:Nullable(String)})
          AND ({pathname:Nullable(String)} IS NULL OR pathname = {pathname:Nullable(String)})
          AND ({post_uuid:Nullable(String)} IS NULL OR post_uuid = {post_uuid:Nullable(String)})
          AND ({gift_link:Nullable(String)} IS NULL OR if({gift_link:Nullable(String)} IN ('false', '0'), gift_link = '', gift_link != ''))
        GROUP BY date ORDER BY date
    )
SELECT a.date AS date,
       coalesce(b.visits, 0) AS visits,
       if(hit_scoped, coalesce(c.pageviews, 0), coalesce(b.pageviews, 0)) AS pageviews,
       coalesce(b.bounce_rate, 0) AS bounce_rate,
       coalesce(b.avg_session_sec, 0) AS avg_session_sec
FROM timeseries a
LEFT JOIN data b ON a.date = b.date
LEFT JOIN pathname_pageviews c ON a.date = c.date
ORDER BY date
