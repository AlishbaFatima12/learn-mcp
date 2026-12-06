-- The tenant registry: which isolation tier each company uses, and for a
-- dedicated company, which Hyperdrive binding reaches its own database.
--
-- A company with no row here is on the shared tier (the default): shared
-- tables in the "neondb" database, kept apart by row-level security.
-- Only the operator writes this table (wrangler d1 execute); no tool can,
-- so no request can move a company to another database.
CREATE TABLE "tenant" (
  "organizationId" text NOT NULL PRIMARY KEY REFERENCES "organization" ("id") ON DELETE CASCADE,
  "tier" text NOT NULL CHECK ("tier" IN ('shared', 'dedicated')),
  -- e.g. HYPERDRIVE_ENTERPRISE; required for dedicated, empty for shared.
  "databaseBinding" text CHECK ("databaseBinding" GLOB 'HYPERDRIVE_[A-Z0-9_]*'),
  "createdAt" date NOT NULL,
  CHECK (("tier" = 'shared' AND "databaseBinding" IS NULL) OR ("tier" = 'dedicated' AND "databaseBinding" IS NOT NULL))
);
