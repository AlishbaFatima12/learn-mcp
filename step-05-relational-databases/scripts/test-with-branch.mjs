// npm test: runs the tests against a real Postgres that this run owns.
//
// 1. Creates a temporary Neon branch from `main` (the project's empty root
//    branch, which already has the stockroom_reader role), set to expire in
//    an hour in case this script is killed before it cleans up.
// 2. Applies every migration to it, so each run also proves the migrations
//    work on a fresh database.
// 3. Runs vitest with the branch's read-only, pooled connection string, the
//    same kind the Worker uses.
// 4. Deletes the branch.
//
// A mock database can't catch a wrong SQL statement; this can.
// If TEST_DATABASE_URL is already set (for example a local Postgres you
// migrated yourself), steps 1, 2 and 4 are skipped.
// Needs NEON_PROJECT_ID in .env and a signed-in Neon CLI (npx neon auth).

import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { migrate } from "./migrate.mjs";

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
  let branch;

  if (!testUrl) {
    if (!process.env.NEON_PROJECT_ID) throw new Error("Set NEON_PROJECT_ID in .env (see .env.example), or set TEST_DATABASE_URL.");
    branch = `test-${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}`;
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    console.log(`Creating Neon branch ${branch} from main…`);
    neon("branches", "create", "--name", branch, "--parent", "main", "--expires-at", expiresAt, "-o", "json");
    try {
      const ownerUrl = withoutChannelBinding(neon("connection-string", branch));
      testUrl = withoutChannelBinding(neon("connection-string", branch, "--role-name", "stockroom_reader", "--pooled"));
      await migrate(ownerUrl, (line) => console.log(`  ${line}`));
    } catch (error) {
      neon("branches", "delete", branch);
      throw error;
    }
  }

  const result = spawnSync(process.execPath, [vitestCli, "run", ...process.argv.slice(2)], {
    stdio: "inherit",
    env: { ...process.env, TEST_DATABASE_URL: testUrl },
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
