import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";

// Creates Better Auth's tables in the test D1 database before the tests run.
// The Neon business tables are migrated by scripts/test-with-branch.mjs, and
// every test makes the companies it needs (test/tenants.ts makeCompany).
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
