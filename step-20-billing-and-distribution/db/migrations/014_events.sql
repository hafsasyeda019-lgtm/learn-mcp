-- 014: the EVENT OUTBOX (step 15, the MCP Events extension).
--
-- Every event the server announces (order.created, sales.threshold_reached)
-- is first written here, IN THE SAME TRANSACTION as the change that caused
-- it (the transactional outbox pattern):
--   - the order rolls back  -> its event rolls back too, so we never announce
--                              an order that doesn't exist;
--   - the commit succeeds   -> the event is saved, so even if sending it to
--                              the events queue fails a moment later, the
--                              hourly sweep (src/event-delivery.ts) finds it
--                              (published_at still NULL) and sends it again.
-- The events queue then delivers it to webhooks, and events/poll and
-- list_recent_events read it straight from this table.
--
-- Columns:
--   seq          the order events were written in; the poll cursor is built
--                from it (opaque to clients)
--   event_id     the event's unique ID (EventOccurrence.eventId): a client
--                that receives the same ID twice ignores the copy
--   org_id       the company, as on every business table (row-level security)
--   user_id      who caused it (the tenant envelope), and request_id
--   name, data   the event type and its small payload (IDs and totals, never
--                phone numbers, emails or addresses)
--   dedupe_key   set for events that may happen only ONCE, e.g.
--                'sales.threshold_reached:2026-12:500000.00' (one per company,
--                month and threshold). The unique index below makes a second
--                insert do nothing, even when two orders commit at once.
--   published_at set when delivery finished (or gave up), so the sweep skips it
--
-- Only adds, so step 14's code still works on this database. Runs on every
-- tenant database: `npm run db:migrate:all`.
CREATE TABLE IF NOT EXISTS event_outbox (
  seq          bigserial PRIMARY KEY,
  event_id     uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  org_id       text NOT NULL,
  user_id      text NOT NULL,
  request_id   text NOT NULL,
  name         text NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  data         jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object' AND length(data::text) <= 2000),
  dedupe_key   text CHECK (dedupe_key IS NULL OR length(dedupe_key) <= 200),
  created_at   timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz
);

-- At most one event per company and dedupe key (NULL keys are never equal).
CREATE UNIQUE INDEX IF NOT EXISTS event_outbox_once ON event_outbox (org_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
-- events/poll and list_recent_events: one company's events in order.
CREATE INDEX IF NOT EXISTS event_outbox_org_seq ON event_outbox (org_id, seq);
-- The sweep: events not yet delivered.
CREATE INDEX IF NOT EXISTS event_outbox_unpublished ON event_outbox (org_id, created_at) WHERE published_at IS NULL;

ALTER TABLE event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_outbox FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON event_outbox;
CREATE POLICY tenant_isolation ON event_outbox FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The connector role may add events and mark them delivered, nothing more:
-- no DELETE, and UPDATE only of published_at, so an event's content can
-- never be changed after it was written. Never TRUNCATE.
GRANT SELECT, INSERT ON event_outbox TO stockroom_app;
GRANT UPDATE (published_at) ON event_outbox TO stockroom_app;
GRANT USAGE ON SEQUENCE event_outbox_seq_seq TO stockroom_app;
REVOKE TRUNCATE ON event_outbox FROM PUBLIC, stockroom_app, CURRENT_USER;
