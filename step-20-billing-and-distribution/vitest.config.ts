import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (workerd), using this step's
// wrangler config, with a local D1 for sign-in. The auth migrations are read
// here (in Node) and applied inside the runtime by test/apply-migrations.ts.
// Sales data comes from a real Postgres: `npm test` creates a temporary Neon
// branch, migrates it and passes two URLs (see scripts/test-with-branch.mjs):
// TEST_DATABASE_URL, stockroom_app's, becomes the HYPERDRIVE binding, so the
// tools run as in production under row-level security; TEST_OWNER_URL is the
// owner's, for test setup and for checks that need RLS bypassed. Step 7 adds
// a second database on the same branch, provisioned for one dedicated
// company: TEST_DEDICATED_URL becomes HYPERDRIVE_ENTERPRISE.
// The Node.js modules pg requires; the Workers runtime provides them.
const NODE_BUILTINS = ["buffer", "crypto", "dns", "events", "fs", "net", "os", "path", "stream", "string_decoder", "tls", "util", "util/types"];

const MISSING = "postgresql://missing:run-npm-test@missing-test-database.invalid:5432/run-npm-test";

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        // No remote bindings: the AI binding is never called (EMBEDDER=test
        // below), so the tests and CI need no network and no Cloudflare login.
        remoteBindings: false,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // The deterministic test embedder instead of bge-m3 (src/embedding.ts).
            EMBEDDER: "test",
            // Test-only values, so the tests never need your .dev.vars.
            BETTER_AUTH_URL: "http://localhost",
            BETTER_AUTH_SECRET: "test-only-secret-0123456789abcdefghijklmnop",
            CONFIRM_STATE_KEY: "test-only-confirm-key-0123456789abcdefghijkl",
            // Step 20: test-only Stripe values. The tests never reach Stripe:
            // they stub fetch, and sign webhook bodies with this secret.
            STRIPE_SECRET_KEY: "sk_test_onlyForTheTestRunnerNotARealKey",
            STRIPE_WEBHOOK_SECRET: "whsec_testOnlyWebhookSecret0123456789",
            TEST_OWNER_URL: process.env.TEST_OWNER_URL ?? MISSING,
            TEST_DEDICATED_OWNER_URL: process.env.TEST_DEDICATED_OWNER_URL ?? MISSING,
            TEST_DEDICATED_ORG: process.env.TEST_DEDICATED_ORG ?? "test-dedicated-co",
          },
          // Locally, a Hyperdrive binding connects straight to this database:
          // the shared tenant database, and the dedicated (enterprise) one.
          hyperdrives: {
            HYPERDRIVE: process.env.TEST_DATABASE_URL ?? MISSING,
            HYPERDRIVE_ENTERPRISE: process.env.TEST_DEDICATED_URL ?? MISSING,
          },
        },
      }),
    ],
    test: {
      setupFiles: ["./test/apply-migrations.ts"],
      // Locally there is no Hyperdrive pool near Neon: every tool call opens
      // its own connection across the internet, so allow for round trips.
      testTimeout: 90_000,
      // One test file at a time. Every tool call opens its own connection to
      // the small test compute, and with eight files at once Neon dropped
      // connections mid-query ("Connection terminated unexpectedly"), which
      // looks like a failing tool. Slower (about 6 minutes), but every run
      // means the same thing.
      fileParallelism: false,
      hookTimeout: 60_000,
      // pg is CommonJS with relative requires the Workers test runner can't
      // resolve, so Vite pre-bundles it (Cloudflare's known-issues page).
      deps: {
        optimizer: {
          ssr: {
            enabled: true,
            include: ["pg"],
            // Node's built-ins come from the Workers runtime (Node.js
            // compatibility), so the bundle leaves them as imports.
            rolldownOptions: { external: [/^node:/, ...NODE_BUILTINS] },
          },
        },
      },
    },
  };
});
