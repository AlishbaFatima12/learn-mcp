import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (workerd), using this step's
// wrangler config, with a local D1 for sign-in. The auth migrations are read
// here (in Node) and applied inside the runtime by test/apply-migrations.ts.
// Sales data comes from a real Postgres: `npm test` creates a temporary Neon
// branch, migrates it and passes its read-only URL in TEST_DATABASE_URL
// (see scripts/test-with-branch.mjs).
// The Node.js modules pg requires; the Workers runtime provides them.
const NODE_BUILTINS = ["buffer", "crypto", "dns", "events", "fs", "net", "os", "path", "stream", "string_decoder", "tls", "util", "util/types"];

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Test-only values, so the tests never need your .dev.vars.
            BETTER_AUTH_URL: "http://localhost",
            BETTER_AUTH_SECRET: "test-only-secret-0123456789abcdefghijklmnop",
            DATABASE_URL: process.env.TEST_DATABASE_URL ?? "postgresql://missing-test-database.invalid/run-npm-test",
          },
        },
      }),
    ],
    test: {
      setupFiles: ["./test/apply-migrations.ts"],
      // Every tool call opens its own connection to Neon (no pool until
      // Hyperdrive in step 6), so allow for network round trips.
      testTimeout: 30_000,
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
