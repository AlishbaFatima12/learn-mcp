import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";

// Creates Better Auth's tables in the test D1 database before the tests run.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
