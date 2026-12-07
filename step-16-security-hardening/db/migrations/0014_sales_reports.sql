-- 0014: year-end sales reports built by a Cloudflare Workflow (step 13).
-- Works in every tenant database, shared or dedicated (npm run db:migrate:all).
--
-- start_sales_report records a report here, then starts a Workflow instance
-- whose ID is the report_id. The Workflow reads the year's orders in pages,
-- computes the summaries, saves them in `report`, waits for an admin's
-- approval and publishes. get_report_status reads this row.
--
--   status   running            the Workflow is reading or computing
--            awaiting_approval  the report is saved and waits for an admin
--            published          approved, and the approver was still an admin
--            refused            someone lost the right while it ran (see reason)
--            expired            nobody approved it in time
--            failed             a step kept failing after its retries
--
-- Idempotent by design: every Workflow step may run twice (a retry, or a
-- replay after a crash), so each write is keyed by (org_id, report_id) and
-- guarded by the status it expects, e.g. "publish only if still awaiting
-- approval". Running a step again changes nothing.

CREATE TABLE sales_reports (
  org_id        text        NOT NULL,
  report_id     uuid        NOT NULL,
  started_by    text        NOT NULL,
  year          integer     NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  status        text        NOT NULL DEFAULT 'running'
                            CHECK (status IN ('running', 'awaiting_approval', 'published', 'refused', 'expired', 'failed')),
  current_step  text        NOT NULL DEFAULT 'starting' CHECK (length(current_step) <= 100),
  pages_read    integer     NOT NULL DEFAULT 0 CHECK (pages_read >= 0),
  report        jsonb,
  approved_by   text,
  reason        text        CHECK (length(reason) <= 300),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  published_at  timestamptz,
  PRIMARY KEY (org_id, report_id)
);

CREATE INDEX sales_reports_by_starter ON sales_reports (org_id, started_by, created_at DESC);

ALTER TABLE sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sales_reports
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON sales_reports FROM PUBLIC, stockroom_app, CURRENT_USER;

-- The tool adds a report; the Workflow moves it along. Never deleted.
GRANT SELECT, INSERT, UPDATE ON sales_reports TO stockroom_app;

-- As in 0008: CONNECT on whichever database this migration runs in.
DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO stockroom_app', current_database());
END
$$;
