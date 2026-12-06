// npm run db:migrate:all: applies the same numbered migrations to EVERY
// tenant database: the shared one and each dedicated (enterprise) one.
//
// Every database is listed in the git-ignored .env as an owner connection
// string (direct host, no -pooler):
//   DATABASE_OWNER_URL               the shared database (most companies)
//   DATABASE_OWNER_URL_<NAME>        one per dedicated company, e.g.
//   DATABASE_OWNER_URL_ENTERPRISE    for the HYPERDRIVE_ENTERPRISE binding
//
// One schema for every tier is what keeps "no tool code knows which tier it
// is using" true: a tool's query works in any tenant database.
// It stops at the first database that fails, so no database runs ahead.

import { pathToFileURL } from "node:url";
import { migrate } from "./migrate.mjs";

/** Every tenant database's owner URL, by name ("shared" or the suffix). */
export function tenantDatabases(environment = process.env) {
  return Object.entries(environment)
    .filter(([key, value]) => value && /^DATABASE_OWNER_URL(_[A-Z0-9_]+)?$/.test(key))
    .map(([key, url]) => ({ name: key === "DATABASE_OWNER_URL" ? "shared" : key.slice("DATABASE_OWNER_URL_".length).toLowerCase(), url }))
    .sort((a, b) => (a.name === "shared" ? -1 : b.name === "shared" ? 1 : a.name.localeCompare(b.name)));
}

export async function migrateAll(environment = process.env, log = console.log) {
  const databases = tenantDatabases(environment);
  if (databases.length === 0) throw new Error("No DATABASE_OWNER_URL* found. See .env.example.");
  for (const { name, url } of databases) {
    log(`${name} (${new URL(url).pathname.slice(1)}):`);
    await migrate(url, (line) => log(`  ${line}`));
  }
  log(`Migrated ${databases.length} tenant database(s).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  migrateAll().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
