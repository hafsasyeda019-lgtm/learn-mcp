-- 008: search by meaning with pgvector (book lessons 19.13 to 19.16).
--
-- pgvector adds a `vector` column type and the distance operators, so the
-- embeddings live in the SAME Neon database as the business rows, under the
-- SAME row-level security. No separate vector database, no second copy of
-- every company's data, no second place to enforce tenancy.
--
-- This runs on EVERY tenant database (the shared one and each dedicated
-- one): `npm run db:migrate:all`.
CREATE EXTENSION IF NOT EXISTS vector;

-- Migration 006 took EXECUTE on new functions away from everyone by default.
-- The connector needs pgvector's own functions (reading a vector, the <=>
-- distance), so grant those, and only those: none of them is SECURITY DEFINER.
DO $$
DECLARE
  f regprocedure;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure FROM pg_proc p
    JOIN pg_depend d ON d.objid = p.oid AND d.deptype = 'e'
    JOIN pg_extension e ON e.oid = d.refobjid
    WHERE e.extname = 'vector'
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO stockroom_app', f);
  END LOOP;
END
$$;

-- One row per policy document, per company.
CREATE TABLE IF NOT EXISTS policy_documents (
  org_id      text NOT NULL,
  -- A short name like 'returns' or 'credit-terms', used in citations.
  document_id text NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  title       text NOT NULL CHECK (title <> '' AND length(title) <= 200),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

-- One row per passage (one numbered rule), with its line number for the
-- citation and its embedding. vector(1024) matches bge-m3's 1,024 numbers;
-- a vector of any other length is refused by Postgres.
CREATE TABLE IF NOT EXISTS policy_passages (
  org_id          text    NOT NULL,
  document_id     text    NOT NULL,
  line            integer NOT NULL CHECK (line > 0),
  content         text    NOT NULL CHECK (content <> '' AND length(content) <= 1000),
  embedding       vector(1024) NOT NULL,
  -- Which model made the embedding. A search compares only rows made by its
  -- own model, because vectors from two models can't be compared.
  embedding_model text    NOT NULL,
  -- The company is in every key, and the link to the document includes it,
  -- so a passage can never belong to another company's document.
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- An HNSW index finds near neighbours fast on big tables, at the cost of
-- being approximate. At our size (tens of rows) Postgres ignores it and scans,
-- which is fast AND exact; it starts to matter at many thousands of passages.
-- `vector_cosine_ops` because we search with cosine distance (<=>).
CREATE INDEX IF NOT EXISTS policy_passages_embedding_idx ON policy_passages USING hnsw (embedding vector_cosine_ops);

-- Products by meaning: one plain sentence per product, and its embedding.
ALTER TABLE products ADD COLUMN IF NOT EXISTS description text CHECK (length(description) <= 500);
ALTER TABLE products ADD COLUMN IF NOT EXISTS description_embedding vector(1024);
ALTER TABLE products ADD COLUMN IF NOT EXISTS description_model text;

-- The demo company's descriptions. db:seed copies them into each company;
-- `npm run embed` embeds them.
UPDATE products SET description = d.description
FROM (VALUES
  ('Gel Pen (Blue)',      'A smooth blue gel ink pen for everyday writing and signing forms.'),
  ('Gel Pen (Black)',     'A black gel ink pen for writing, signing documents and filling in forms.'),
  ('Highlighter Set',     'A set of bright fluorescent markers for marking important lines in a text.'),
  ('A5 Notebook',         'A small ruled notebook for taking notes in meetings or class.'),
  ('A4 Copy Paper (500)', 'A ream of 500 white sheets for printers and photocopiers.'),
  ('Sticky Notes',        'Small self-adhesive paper squares for quick reminders on desks and screens.'),
  ('Stapler',             'A desk tool that fastens sheets of paper together with metal staples.'),
  ('Paper Clips (100)',   'A box of 100 metal clips that hold papers together without staples or holes.'),
  ('File Folder (10)',    'A pack of ten card folders for organising and storing loose documents.')
) AS d(name, description)
WHERE products.org_id = 'stockroom-demo' AND products.name = d.name;

-- Row-level security, exactly like step 6: forced, for all roles, with
-- USING (what you may read, change or delete) and WITH CHECK (what you may write).
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.policy_documents', 'public.policy_passages']
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s FOR ALL
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
  END LOOP;
END
$$;

-- Rows only, never TRUNCATE (row-level security doesn't apply to it).
GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents, policy_passages TO stockroom_app;
REVOKE TRUNCATE ON policy_documents, policy_passages FROM PUBLIC, stockroom_app, CURRENT_USER;
