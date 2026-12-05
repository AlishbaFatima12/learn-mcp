// npm test: runs the tests against a real Postgres that this run owns.
//
// 1. Creates a temporary Neon branch from `main` (the project's empty root
//    branch), set to expire in an hour in case this script is killed before
//    it cleans up.
// 2. Applies every migration to it as the owner, so each run also proves the
//    migrations work on a fresh database (0006 creates stockroom_app, 0007
//    turns on row-level security).
// 3. Creates a second database on that branch, tenant_dedicated, stands it up
//    as a dedicated (enterprise) tenant database for one test company with the
//    same script operators use (scripts/provision-dedicated.mjs), so the
//    cross-tenant suite has a shared company AND a dedicated one.
// 4. Gives stockroom_app a random password for this run only (a role belongs
//    to the whole branch, so one password covers both databases).
// 5. Runs vitest with the app role's connection strings (TEST_DATABASE_URL and
//    TEST_DEDICATED_URL, handed to the HYPERDRIVE and HYPERDRIVE_ENTERPRISE
//    bindings, so the tools run exactly as in production, under RLS) and the
//    owner's (TEST_OWNER_URL and TEST_DEDICATED_OWNER_URL, for test setup and
//    for checks that need RLS bypassed).
// 6. Deletes the branch (and with it both databases).
//
// A mock database can't catch a wrong SQL statement or a missing policy; this can.
// If all four TEST_* URLs are already set (for example a local Postgres you
// migrated and provisioned yourself), steps 1 to 4 and 6 are skipped.
// Needs NEON_PROJECT_ID in .env and a signed-in Neon CLI (npx neon auth).

import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { migrate } from "./migrate.mjs";
import { setAppPassword } from "./set-app-password.mjs";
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

const neon = (...args) => run(neonCli, [...args, "--project-id", process.env.NEON_PROJECT_ID]);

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

async function main() {
  let testUrl = process.env.TEST_DATABASE_URL;
  let ownerUrl = process.env.TEST_OWNER_URL;
  let dedicatedUrl = process.env.TEST_DEDICATED_URL;
  let dedicatedOwnerUrl = process.env.TEST_DEDICATED_OWNER_URL;
  let branch;

  if (!testUrl || !ownerUrl || !dedicatedUrl || !dedicatedOwnerUrl) {
    if (!process.env.NEON_PROJECT_ID) throw new Error("Set NEON_PROJECT_ID in .env (see .env.example), or set TEST_DATABASE_URL.");
    branch = `test-${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}`;
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    console.log(`Creating Neon branch ${branch} from main…`);
    neon("branches", "create", "--name", branch, "--parent", "main", "--expires-at", expiresAt, "-o", "json");
    try {
      ownerUrl = withoutChannelBinding(neon("connection-string", branch, "--database-name", "neondb"));
      console.log("Shared database (neondb):");
      await migrate(ownerUrl, (line) => console.log(`  ${line}`));
      console.log(`Dedicated database (tenant_dedicated) for ${DEDICATED_ORG}:`);
      neon("databases", "create", "--name", "tenant_dedicated", "--branch", branch, "--owner-name", "neondb_owner");
      dedicatedOwnerUrl = withoutChannelBinding(neon("connection-string", branch, "--database-name", "tenant_dedicated"));
      await provisionDedicated(dedicatedOwnerUrl, DEDICATED_ORG, (line) => console.log(line));
      // The app role, with a password that lives only as long as this run.
      const password = randomBytes(24).toString("base64url");
      await setAppPassword(ownerUrl, password);
      const asApp = (url) => {
        const app = new URL(url);
        app.username = "stockroom_app";
        app.password = password;
        return app.href;
      };
      testUrl = asApp(ownerUrl);
      dedicatedUrl = asApp(dedicatedOwnerUrl);
    } catch (error) {
      neon("branches", "delete", branch);
      throw error;
    }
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
      // .env's local Hyperdrive strings point at the dev branch; never use them in tests.
      CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: testUrl,
      CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE: dedicatedUrl,
    },
  });

  if (branch) {
    console.log(`Deleting Neon branch ${branch}…`);
    neon("branches", "delete", branch);
  }
  process.exit(result.status ?? 1);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
