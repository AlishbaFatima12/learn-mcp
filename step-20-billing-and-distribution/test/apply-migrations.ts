import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { Client } from "pg";

// Creates Better Auth's tables in the test D1 database before the tests run.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

// Step 20: every tool call now counts against the company's monthly plan
// limit. The demo company is shared by many test files, so it is on Team
// (10,000 units) and never reaches its limit by accident; every other test
// company starts on Free, and test/billing.test.ts tests the limits on
// companies of its own. Skipped when no test database is set (no npm test).
if (!env.TEST_OWNER_URL.includes("missing-test-database")) {
  const owner = new Client({ connectionString: env.TEST_OWNER_URL });
  owner.on("error", () => {});
  await owner.connect();
  try {
    await owner.query(
      "INSERT INTO company_plans (org_id, plan_id, status, stripe_event_at) VALUES ('demo-stockroom', 'team', 'active', now()) ON CONFLICT (org_id) DO NOTHING",
    );
  } finally {
    await owner.end().catch(() => {});
  }
}
