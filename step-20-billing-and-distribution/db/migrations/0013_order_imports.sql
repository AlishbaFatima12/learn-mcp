-- 0013: background order imports (step 12). Works in every tenant database,
-- shared or dedicated (npm run db:migrate:all), like 0008.
--
-- bulk_import_orders records an import here, then puts its rows on a queue
-- in batches of 50. The Worker's queue consumer writes each row as an order
-- and records the row's outcome in import_rows. get_import_status reads both.
--
--   imports       one row per import: who started it, how many rows, and
--                 whether it is running, done, or refused (the user lost the
--                 right to import while it ran)
--   import_rows   one row per CSV line once it is handled: done (with the
--                 order it made), failed (with the reason) or refused
--
-- Idempotent by design. Queues deliver at least once, so a batch can arrive
-- twice. The key (org_id, import_id, line) of import_rows means a line is
-- handled once: the consumer skips lines already recorded, in the same
-- transaction that writes the orders. orders.(import_id, import_line) is a
-- second guard: one line can never make two orders, even if two deliveries
-- of the same batch race each other.

CREATE TABLE imports (
  org_id         text        NOT NULL,
  import_id      uuid        NOT NULL,
  started_by     text        NOT NULL,
  total_rows     integer     NOT NULL CHECK (total_rows BETWEEN 1 AND 1000),
  batch_count    integer     NOT NULL CHECK (batch_count >= 1),
  status         text        NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'refused')),
  refused_reason text        CHECK (length(refused_reason) <= 300),
  created_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz,
  PRIMARY KEY (org_id, import_id)
);

CREATE TABLE import_rows (
  org_id       text        NOT NULL,
  import_id    uuid        NOT NULL,
  line         integer     NOT NULL CHECK (line >= 2),
  outcome      text        NOT NULL CHECK (outcome IN ('done', 'failed', 'refused')),
  order_number text,
  reason       text        CHECK (length(reason) <= 300),
  handled_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, line),
  FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id)
);

-- Which import line an order came from (NULL for orders made any other way).
ALTER TABLE orders ADD COLUMN import_id uuid, ADD COLUMN import_line integer;
CREATE UNIQUE INDEX orders_org_import_line_key ON orders (org_id, import_id, import_line) WHERE import_id IS NOT NULL;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.imports', 'public.import_rows']
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
    EXECUTE format('REVOKE TRUNCATE ON %s FROM PUBLIC, stockroom_app, CURRENT_USER', t);
  END LOOP;
END
$$;

-- The tool adds imports; the consumer marks them done or refused. Outcomes
-- are only ever added (never changed or deleted), so a handled line stays handled.
GRANT SELECT, INSERT, UPDATE ON imports TO stockroom_app;
GRANT SELECT, INSERT ON import_rows TO stockroom_app;

-- As in 0008: CONNECT on whichever database this migration runs in.
DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO stockroom_app', current_database());
END
$$;
