// Bindings that exist only in the tests (see vitest.config.ts).
declare namespace Cloudflare {
  interface Env {
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
    /** The Neon owner role (BYPASSRLS): test setup and the query check only. */
    TEST_OWNER_URL: string;
  }
}
