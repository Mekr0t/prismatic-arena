-- Admin control plane: settings the panel can change, a record of who changed
-- what, and the failure detail the panel previously had no way to show.

-- One row per OVERRIDE, not one row per setting. An absent key means "use the
-- environment default", so resetting a field is a DELETE and .env keeps its
-- meaning for everything the admin has never touched.
CREATE TABLE crawl_settings (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Every mutating admin action, refused and failed ones included. There is one
-- shared admin password, so this records WHAT happened and when, not who.
CREATE TABLE admin_actions (
  id         bigserial PRIMARY KEY,
  action     text NOT NULL,
  detail     jsonb NOT NULL DEFAULT '{}'::jsonb,
  ok         boolean NOT NULL,
  message    text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX admin_actions_created_idx ON admin_actions (created_at DESC);

-- error_count says THAT a run failed. On 2026-12-22 the queue failed hundreds of
-- jobs with HTTP 400 and the only place the reason existed was the worker's log.
ALTER TABLE ingestion_jobs ADD COLUMN error text;

-- api_usage only counted 429s, so a dead key (401/403) and PUUIDs minted under a
-- previous key (400) both looked like healthy traffic. 404 stays uncounted: it
-- is a normal answer (unknown Riot ID, player with no matches).
ALTER TABLE api_usage
  ADD COLUMN err_400  int NOT NULL DEFAULT 0,
  ADD COLUMN err_auth int NOT NULL DEFAULT 0,
  ADD COLUMN err_5xx  int NOT NULL DEFAULT 0;
