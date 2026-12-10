// npm test: runs the tests against a real Postgres that this run owns.
//
// Step 13 change: Neon's free plan allows 10 branches, and this project has
// all 10 (main, then step-05 to step-13, one chain; Neon won't delete a
// branch that has children). So instead of a temporary branch, each run
// makes two throwaway DATABASES on branch step-13 (no step 14 to 17 branch fits the free plan):
//
// 1. Creates test_<time> and test_dedicated_<time> on branch step-13.
// 2. Applies every migration to test_<time> as the owner, so each run also
//    proves the migrations work on a fresh database.
// 3. Stands test_dedicated_<time> up as a dedicated (enterprise) tenant
//    database for one test company with the same script operators use
//    (scripts/provision-dedicated.mjs), so the cross-tenant suite has a shared
//    company AND a dedicated one.
// 4. Connects the tests as stockroom_app with its EXISTING password
//    (APP_DB_PASSWORD in .env): a role belongs to the whole branch, so
//    changing it here would break the live Worker's Hyperdrive configs.
// 5. Runs vitest with the app role's connection strings (TEST_DATABASE_URL and
//    TEST_DEDICATED_URL, handed to the HYPERDRIVE and HYPERDRIVE_ENTERPRISE
//    bindings, so the tools run exactly as in production, under RLS) and the
//    owner's (TEST_OWNER_URL and TEST_DEDICATED_OWNER_URL, for test setup and
//    for checks that need RLS bypassed).
// 6. Drops both databases in a finally block. It only ever drops databases
//    whose names start with "test_" and that this run created; never neondb
//    or tenant_enterprise. An interrupted run leaves at most test_* databases,
//    which are safe to drop by hand.
//
// A mock database can't catch a wrong SQL statement or a missing policy; this can.
// If all four TEST_* URLs are already set (for example a local Postgres you
// migrated and provisioned yourself), steps 1 to 4 and 6 are skipped.
// Needs NEON_PROJECT_ID and APP_DB_PASSWORD in .env and a signed-in Neon CLI (npx neon auth).

import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { migrate } from "./migrate.mjs";
import { provisionDedicated } from "./provision-dedicated.mjs";

/** The one company the test dedicated database is provisioned for (test/tenancy uses it). */
const DEDICATED_ORG = "test-dedicated-co";

const require = createRequire(import.meta.url);
const neonCli = join(dirname(require.resolve("neon/package.json")), "dist", "cli.js");
const vitestCli = join(dirname(require.resolve("vitest/package.json")), "vitest.mjs");

function run(command, args, env = process.env) {
  const result = spawnSync(process.execPath, [command, ...args], { encoding: "utf8", env });
  if (result.status !== 0) throw new Error(`${args.slice(0, 2).join(" ")} failed: ${(result.stderr || result.stdout).trim()}`);
  return result.stdout.trim();
}

/**
 * One Neon CLI call. Each call is its own process that refreshes the CLI's
 * session, and on a flaky connection one of them can fail to reach Neon. Only
 * that error ("Could not reach ...": the request never got through) is retried,
 * twice, a few seconds apart; any other error stops the run as before.
 */
function neon(...args) {
  for (let attempt = 1; ; attempt++) {
    try {
      return run(neonCli, [...args, "--project-id", process.env.NEON_PROJECT_ID]);
    } catch (error) {
      if (attempt >= 3 || !/Could not reach/i.test(String(error?.message))) throw error;
      console.log(`  Neon unreachable (${args.slice(0, 2).join(" ")}), retrying in ${attempt * 5}s…`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, attempt * 5000);
    }
  }
}

/**
 * Neon adds channel_binding=require, which the Workers TLS socket can't do,
 * and sslmode=require, which pg treats as verify-full anyway; say so plainly.
 */
const withoutChannelBinding = (url) => {
  const u = new URL(url);
  u.searchParams.delete("channel_binding");
  u.searchParams.set("sslmode", "verify-full");
  return u.href;
};

/** The branch whose databases the tests borrow, and the prefix every throwaway database has. */
const TEST_BRANCH = process.env.TEST_NEON_BRANCH ?? "step-13";
const TEST_PREFIX = "test_";

async function main() {
  let testUrl = process.env.TEST_DATABASE_URL;
  let ownerUrl = process.env.TEST_OWNER_URL;
  let dedicatedUrl = process.env.TEST_DEDICATED_URL;
  let dedicatedOwnerUrl = process.env.TEST_DEDICATED_OWNER_URL;
  /** Databases this run created, dropped in the finally block below. */
  const created = [];

  const dropCreated = () => {
    for (const name of created.splice(0)) {
      // Never anything but a test_ database this run made.
      if (!name.startsWith(TEST_PREFIX)) continue;
      console.log(`Dropping database ${name} on ${TEST_BRANCH}…`);
      try {
        neon("databases", "delete", name, "--branch", TEST_BRANCH);
      } catch (error) {
        console.error(`Couldn't drop ${name}: ${error.message}. Drop it by hand (only test_* databases).`);
      }
    }
  };
  // Ctrl+C: still clean up before exiting.
  process.on("SIGINT", () => {
    dropCreated();
    process.exit(130);
  });

  let status = 1;
  try {
    if (!testUrl || !ownerUrl || !dedicatedUrl || !dedicatedOwnerUrl) {
      if (!process.env.NEON_PROJECT_ID) throw new Error("Set NEON_PROJECT_ID in .env (see .env.example), or set TEST_DATABASE_URL.");
      const password = process.env.APP_DB_PASSWORD;
      if (!password) throw new Error("Set APP_DB_PASSWORD in .env: the tests connect as stockroom_app with the branch's existing password.");
      const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
      const shared = `${TEST_PREFIX}${stamp}`;
      const dedicated = `${TEST_PREFIX}dedicated_${stamp}`;

      console.log(`Creating database ${shared} on branch ${TEST_BRANCH}…`);
      neon("databases", "create", "--name", shared, "--branch", TEST_BRANCH, "--owner-name", "neondb_owner");
      created.push(shared);
      ownerUrl = withoutChannelBinding(neon("connection-string", TEST_BRANCH, "--database-name", shared));
      await migrate(ownerUrl, (line) => console.log(`  ${line}`));

      console.log(`Dedicated database ${dedicated} for ${DEDICATED_ORG}:`);
      neon("databases", "create", "--name", dedicated, "--branch", TEST_BRANCH, "--owner-name", "neondb_owner");
      created.push(dedicated);
      dedicatedOwnerUrl = withoutChannelBinding(neon("connection-string", TEST_BRANCH, "--database-name", dedicated));
      await provisionDedicated(dedicatedOwnerUrl, DEDICATED_ORG, (line) => console.log(line));

      const asApp = (url) => {
        const app = new URL(url);
        app.username = "stockroom_app";
        app.password = password;
        return app.href;
      };
      testUrl = asApp(ownerUrl);
      dedicatedUrl = asApp(dedicatedOwnerUrl);
    }

    const result = spawnSync(process.execPath, [vitestCli, "run", ...process.argv.slice(2)], {
      stdio: "inherit",
      env: {
        ...process.env,
        TEST_DATABASE_URL: testUrl,
        TEST_OWNER_URL: ownerUrl,
        TEST_DEDICATED_URL: dedicatedUrl,
        TEST_DEDICATED_OWNER_URL: dedicatedOwnerUrl,
        TEST_DEDICATED_ORG: process.env.TEST_DEDICATED_ORG ?? DEDICATED_ORG,
        // .env's local Hyperdrive strings point at the live databases; never use them in tests.
        CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: testUrl,
        CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE: dedicatedUrl,
      },
    });
    status = result.status ?? 1;
  } finally {
    dropCreated();
  }
  process.exit(status);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
