// npm test: runs the tests against a real Postgres that this run owns.
//
// 1. Creates a temporary Neon branch from `main` (the project's empty root
//    branch), set to expire in an hour in case this script is killed before
//    it cleans up.
// 2. Applies every migration to it as the owner, so each run also proves the
//    migrations work on a fresh database (0006 creates stockroom_app, 0007
//    turns on row-level security).
// 3. Gives stockroom_app a random password for this run only.
// 4. Runs vitest with two connection strings: the app role's (TEST_DATABASE_URL,
//    handed to the HYPERDRIVE binding, so the tools run exactly as in
//    production, under RLS) and the owner's (TEST_OWNER_URL, for test setup and
//    for the query check, which compares results with RLS bypassed).
// 5. Deletes the branch.
//
// A mock database can't catch a wrong SQL statement or a missing policy; this can.
// If TEST_DATABASE_URL and TEST_OWNER_URL are already set (for example a local
// Postgres you migrated yourself), steps 1 to 3 and 5 are skipped.
// Needs NEON_PROJECT_ID in .env and a signed-in Neon CLI (npx neon auth).

import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { migrate } from "./migrate.mjs";
import { setAppPassword } from "./set-app-password.mjs";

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
  let branch;

  if (!testUrl || !ownerUrl) {
    if (!process.env.NEON_PROJECT_ID) throw new Error("Set NEON_PROJECT_ID in .env (see .env.example), or set TEST_DATABASE_URL.");
    branch = `test-${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}`;
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    console.log(`Creating Neon branch ${branch} from main…`);
    neon("branches", "create", "--name", branch, "--parent", "main", "--expires-at", expiresAt, "-o", "json");
    try {
      ownerUrl = withoutChannelBinding(neon("connection-string", branch));
      await migrate(ownerUrl, (line) => console.log(`  ${line}`));
      // The app role, with a password that lives only as long as this run.
      const password = randomBytes(24).toString("base64url");
      await setAppPassword(ownerUrl, password);
      const app = new URL(ownerUrl);
      app.username = "stockroom_app";
      app.password = password;
      testUrl = app.href;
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
      // .env's local Hyperdrive string points at the dev branch; never use it in tests.
      CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: testUrl,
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
