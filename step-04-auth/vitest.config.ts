import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (workerd), using this step's
// wrangler config, with a local D1 and KV. The auth migrations are read here
// (in Node) and applied inside the runtime by test/apply-migrations.ts.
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
          },
        },
      }),
    ],
    test: { setupFiles: ["./test/apply-migrations.ts"] },
  };
});
