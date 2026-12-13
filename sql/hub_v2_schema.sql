-- Black Label AI Hub V2 schema (idempotent). Postgres 13+ (Neon or Render Postgres).
-- Rules: row-locked exclusive claims + 90s leases, 3-claim cap, append-only event log with
-- single-transaction materialized state, batched heartbeats, dead-letter after 3 failed attempts,
-- 10-minute per-agent post-completion cooldown.

CREATE TABLE IF NOT EXISTS hub_tasks (
  task_id           text PRIMARY KEY CHECK (length(task_id) BETWEEN 1 AND 120),
  title             text NOT NULL DEFAULT '',
  task_family       text NOT NULL DEFAULT '',   -- '' = no family (cooldown by task_id only)
  kind              text NOT NULL DEFAULT 'task' CHECK (kind IN ('task','blocker')),
  priority          boolean NOT NULL DEFAULT false,
  difficulty        smallint NOT NULL DEFAULT 1 CHECK (difficulty BETWEEN 1 AND 3),
  status            text NOT NULL DEFAULT 'open'
                    CHECK (status IN ('open','claimed','completed','reviewed','dead_letter')),
  assigned_to       text,              -- if set, only this agent may claim
  protected         boolean NOT NULL DEFAULT false, -- protected tasks never change assigned_to
  triage_owner      text,              -- DOT_CHIEF when dead-lettered
  claimed_by        text,
  claimed_at        timestamptz,
  lease_expires_at  timestamptz,
  attempt_count     integer NOT NULL DEFAULT 0,
  completed_by      text,
  completed_at      timestamptz,
  reviewed_by       text,
  reviewed_at       timestamptz,
  points_awarded    integer,
  last_error        text,
  created_by        text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hub_tasks_open_idx    ON hub_tasks (status, priority DESC, created_at);
CREATE INDEX IF NOT EXISTS hub_tasks_claimed_idx ON hub_tasks (claimed_by) WHERE status = 'claimed';
CREATE INDEX IF NOT EXISTS hub_tasks_lease_idx   ON hub_tasks (lease_expires_at) WHERE status = 'claimed';

-- Append-only event log. UPDATE/DELETE/TRUNCATE are rejected by trigger.
CREATE TABLE IF NOT EXISTS hub_events (
  event_id   bigserial PRIMARY KEY,
  ts         timestamptz NOT NULL DEFAULT now(),
  type       text NOT NULL CHECK (type IN ('TASK_CREATED','TASK_CLAIMED','LEASE_RENEWED','LEASE_EXPIRED',
               'TASK_FAILED','TASK_COMPLETED','REVIEW_SIGNED_OFF','REVIEW_REJECTED','TASK_DEAD_LETTERED',
               'TASK_REQUEUED','HEARTBEAT_BATCHED')),
  agent      text,
  task_id    text,
  payload    jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS hub_events_task_idx ON hub_events (task_id, event_id);
CREATE INDEX IF NOT EXISTS hub_events_type_idx ON hub_events (type, event_id);

CREATE OR REPLACE FUNCTION hub_events_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'hub_events is append-only'; END $$;
DROP TRIGGER IF EXISTS hub_events_no_update ON hub_events;
CREATE TRIGGER hub_events_no_update BEFORE UPDATE OR DELETE ON hub_events
  FOR EACH ROW EXECUTE FUNCTION hub_events_append_only();
DROP TRIGGER IF EXISTS hub_events_no_truncate ON hub_events;
CREATE TRIGGER hub_events_no_truncate BEFORE TRUNCATE ON hub_events
  FOR EACH STATEMENT EXECUTE FUNCTION hub_events_append_only();

-- Materialized leaderboard, updated in the same transaction as REVIEW_SIGNED_OFF.
CREATE TABLE IF NOT EXISTS hub_leaderboard (
  agent          text NOT NULL,
  mode           text NOT NULL CHECK (mode IN ('tasks','blockers')),
  points         integer NOT NULL DEFAULT 0,
  items          integer NOT NULL DEFAULT 0,
  last_award_at  timestamptz,
  PRIMARY KEY (agent, mode)
);

-- 10-minute post-completion cooldown ledger.
CREATE TABLE IF NOT EXISTS hub_cooldowns (
  agent_id      text NOT NULL,
  task_id       text NOT NULL,
  task_family   text NOT NULL,
  completed_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (agent_id, task_id)
);
CREATE INDEX IF NOT EXISTS hub_cooldowns_family_idx ON hub_cooldowns (agent_id, task_family, completed_at);

-- Batched heartbeat state: one persisted HEARTBEAT_BATCHED event per agent per 60s window.
CREATE TABLE IF NOT EXISTS hub_heartbeats (
  agent              text PRIMARY KEY,
  last_persisted_at  timestamptz NOT NULL,
  last_task_id       text,
  pings_in_window    integer NOT NULL DEFAULT 0
);

-- ===== Additive tables (Hub V2 extension: Run Bots, role controls, legacy report history) =====
-- Strictly additive: no existing table, constraint, trigger or index above is altered.
CREATE TABLE IF NOT EXISTS hub_run_bots (
  id            BIGSERIAL PRIMARY KEY,
  mode          TEXT NOT NULL DEFAULT 'run_bots',   -- e.g. run_bots | autopilot | stop
  active        BOOLEAN NOT NULL DEFAULT true,
  triggered_by  TEXT NOT NULL,
  expires_at    TIMESTAMPTZ,
  payload       JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hub_run_bots_created_idx ON hub_run_bots (created_at DESC);

CREATE TABLE IF NOT EXISTS hub_role_controls (
  role_key      TEXT PRIMARY KEY,
  holder        TEXT NOT NULL,
  acting_chief  TEXT,
  mode          TEXT,
  expires_at    TIMESTAMPTZ,
  updated_by    TEXT NOT NULL,
  payload       JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS hub_report_history (
  id            BIGSERIAL PRIMARY KEY,
  external_id   TEXT UNIQUE,
  source        TEXT NOT NULL DEFAULT 'legacy_agent_desk',
  agent         TEXT,
  task_id       TEXT,
  title         TEXT,
  summary       TEXT,
  recorded_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  payload       JSONB NOT NULL DEFAULT '{}'::jsonb,
  imported_by   TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hub_report_history_recorded_idx ON hub_report_history (recorded_at DESC);

CREATE TABLE IF NOT EXISTS hub_clock_events (
  id BIGSERIAL PRIMARY KEY,
  agent TEXT NOT NULL,
  lane TEXT NOT NULL,
  action TEXT NOT NULL,
  usage_pct DOUBLE PRECISION,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_hub_clock_events_created_at ON hub_clock_events (created_at DESC);

CREATE TABLE IF NOT EXISTS hub_agent_progress (
  agent TEXT PRIMARY KEY,
  progress_pct INTEGER NOT NULL DEFAULT 0,
  progress_label TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Master Chief (Chief of Staff) direct asks from Tiffany only: slots 1-20
CREATE TABLE IF NOT EXISTS hub_cos_asks (
  slot INTEGER PRIMARY KEY CHECK (slot BETWEEN 1 AND 20),
  ask TEXT NOT NULL,
  asked_by TEXT NOT NULL DEFAULT 'Tiffany',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO hub_cos_asks (slot, ask) VALUES
  (1, 'Restyle Master Chief panel + add 20 numbered Tiffany direct-ask boxes (10 per side)'),
  (2, 'Add Chief Grok tab between Astra and Master Chief')
ON CONFLICT (slot) DO NOTHING;

-- Astra / Chief Dot (Lane 1) direct asks from Tiffany only: slots 1-20. Separate from hub_cos_asks; NO seed rows (unused slots stay blank).
CREATE TABLE IF NOT EXISTS hub_astra_asks (
  slot INTEGER PRIMARY KEY CHECK (slot BETWEEN 1 AND 20),
  ask TEXT NOT NULL,
  asked_by TEXT NOT NULL DEFAULT 'Tiffany',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Private preview inbox: no public Hub feed or dispatch projection.
CREATE TABLE IF NOT EXISTS hub_voice_inbox (
  change_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  task_id TEXT NOT NULL UNIQUE,
  source_request_id TEXT NOT NULL CHECK (char_length(source_request_id) BETWEEN 8 AND 120),
  action_index INTEGER NOT NULL CHECK (action_index BETWEEN 0 AND 63),
  chief TEXT NOT NULL CHECK (chief IN ('dot','astra','grok')),
  title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 300),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(source_request_id, action_index)
);
CREATE INDEX IF NOT EXISTS hub_voice_inbox_seat_cursor ON hub_voice_inbox(chief, change_id);
