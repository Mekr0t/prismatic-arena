-- Admit PUUIDs observed in the live set. Preserve historical account data.
ALTER TABLE accounts ADD COLUMN crawl_set integer, ADD COLUMN crawl_platform text;

WITH seen AS (
  SELECT DISTINCT ON (mp.puuid) mp.puuid, m.set_number, lower(m.region) AS platform
    FROM patches p JOIN matches m ON m.set_number = p.set_number
    JOIN match_participants mp ON mp.match_id = m.match_id
   WHERE p.is_current AND mp.puuid <> 'BOT'
   ORDER BY mp.puuid, m.game_datetime DESC NULLS LAST, m.match_id DESC
)
UPDATE accounts a SET crawl_set = s.set_number, crawl_platform = s.platform
  FROM seen s WHERE s.puuid = a.puuid;

CREATE INDEX accounts_crawl_set_platform ON accounts (crawl_set, crawl_platform)
  WHERE crawl_set IS NOT NULL;
