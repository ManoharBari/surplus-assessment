/**
 * Idempotent schema. Applied at startup under an advisory lock so that the API and all
 * workers can boot simultaneously. (A real migration tool is on the "next steps" list.)
 */
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS events (
  event_id               text PRIMARY KEY,
  type                   text        NOT NULL,
  -- the FIRST payload received for this eventId; later deliveries never overwrite it
  payload                jsonb       NOT NULL,
  status                 text        NOT NULL DEFAULT 'pending'
                         CHECK (status IN ('pending','processing','succeeded','failed')),
  -- monotonically increasing attempt counter (never reset, also not by manual retry)
  attempts               integer     NOT NULL DEFAULT 0,
  -- value of "attempts" when the current retry budget started (0, or bumped by manual retry)
  attempt_base           integer     NOT NULL DEFAULT 0,
  next_run_at            timestamptz NOT NULL DEFAULT now(),
  locked_by              text,
  lease_expires_at       timestamptz,
  last_error             text,
  delivery_count         integer     NOT NULL DEFAULT 1,
  conflicting_deliveries integer     NOT NULL DEFAULT 0,
  received_at            timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  completed_at           timestamptz
);

CREATE INDEX IF NOT EXISTS events_pending_idx    ON events (next_run_at)      WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS events_lease_idx      ON events (lease_expires_at) WHERE status = 'processing';
CREATE INDEX IF NOT EXISTS events_received_idx   ON events (received_at DESC);

-- The record of real business work. PRIMARY KEY on event_id is the last line of defence
-- against duplicates: even a buggy worker cannot create a second row for the same event.
CREATE TABLE IF NOT EXISTS processed_orders (
  order_id     text        NOT NULL,
  event_id     text        PRIMARY KEY REFERENCES events (event_id),
  processed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS event_attempts (
  id             bigserial   PRIMARY KEY,
  event_id       text        NOT NULL REFERENCES events (event_id),
  attempt_number integer     NOT NULL,
  worker_id      text        NOT NULL,
  started_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz,
  result         text        NOT NULL DEFAULT 'running'
                 CHECK (result IN ('running','succeeded','failed','abandoned')),
  error          text,
  UNIQUE (event_id, attempt_number)
);
`;
