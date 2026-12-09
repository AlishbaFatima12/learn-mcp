// Bindings that exist only in the tests (see vitest.config.ts).
declare namespace Cloudflare {
  interface Env {
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
    /** The Neon owner role (BYPASSRLS): test setup and the query check only. */
    TEST_OWNER_URL: string;
    /** The owner role on the dedicated (enterprise) test database. */
    TEST_DEDICATED_OWNER_URL: string;
    /** The one company the dedicated test database was provisioned for. */
    TEST_DEDICATED_ORG: string;
  }
}
