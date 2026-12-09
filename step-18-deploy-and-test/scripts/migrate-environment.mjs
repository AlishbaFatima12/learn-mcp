// npm run db:migrate:env -- dev|staging|production: applies the numbered
// migrations (db/migrations) to every tenant database of ONE environment,
// before its deploy (CI does this; so does RELEASE.md). Owner connection
// strings come from the Neon CLI (NEON_API_KEY in CI, or `npx neon auth`
// locally) with NEON_PROJECT_ID, and are never printed.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { NEON_BRANCH, NEON_DATABASES } from "./environments.mjs";
import { migrateAll } from "./migrate-all.mjs";

const name = process.argv[2];
const databases = NEON_DATABASES[name];
if (!databases || !process.env.NEON_PROJECT_ID) {
  console.error("Usage: npm run db:migrate:env -- dev|staging|production   (needs NEON_PROJECT_ID)");
  process.exit(1);
}

const require = createRequire(import.meta.url);
const cli = join(dirname(require.resolve("neon/package.json")), "dist", "cli.js");
function ownerUrl(database) {
  const r = spawnSync(process.execPath, [cli, "connection-string", NEON_BRANCH, "--database-name", database, "--project-id", process.env.NEON_PROJECT_ID], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`Neon connection string for ${database}: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
  const url = new URL(r.stdout.trim());
  url.searchParams.delete("channel_binding");
  url.searchParams.set("sslmode", "verify-full");
  return url.href;
}

// DATABASE_OWNER_URL is the shared database; DATABASE_OWNER_URL_<NAME> a
// dedicated one, named after its binding (HYPERDRIVE_ENTERPRISE -> _ENTERPRISE).
const owners = {};
for (const [binding, database] of Object.entries(databases)) {
  owners[binding === "HYPERDRIVE" ? "DATABASE_OWNER_URL" : `DATABASE_OWNER_URL_${binding.slice("HYPERDRIVE_".length)}`] = ownerUrl(database);
}
console.log(`${name}: ${Object.values(databases).join(", ")} on ${NEON_BRANCH}`);
migrateAll(owners).catch((error) => {
  console.error(error.message);
  process.exit(1);
});
