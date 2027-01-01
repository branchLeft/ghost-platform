SELECT utm_campaign, count() AS visits
FROM (@@mv_session_data@@) sd
INNER JOIN (@@filtered_sessions@@) fs ON fs.session_id = sd.session_id
WHERE site_uuid = getSetting('analytics_site')
  AND utm_campaign != ''
GROUP BY utm_campaign
ORDER BY visits DESC
LIMIT {skip:Int32}, {limit:Int32}
