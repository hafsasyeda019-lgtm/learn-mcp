-- 010: remember which draft an order came from (step 11), so submit_draft is
-- safe to retry.
--
-- submit_draft saves the order in Neon and THEN clears the draft in the
-- user's Durable Object. If the connection drops between the two, the user
-- retries with the same draft. The draft's id is stored with the order, and
-- the unique index below lets each draft become at most ONE order per
-- company: the retry finds the order that was already saved instead of
-- creating a second one.
--
-- Orders made by create_order (not from a draft) keep draft_id NULL; the
-- partial index ignores them. Row-level security on orders (006) still applies.
--
-- This runs on EVERY tenant database (the shared one and each dedicated
-- one): `npm run db:migrate:all`.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS draft_id uuid;
CREATE UNIQUE INDEX IF NOT EXISTS orders_org_draft_id_key ON orders (org_id, draft_id) WHERE draft_id IS NOT NULL;
