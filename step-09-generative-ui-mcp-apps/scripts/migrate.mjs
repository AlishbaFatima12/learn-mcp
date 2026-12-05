// Applies the numbered SQL files in db/migrations/ in order, once each.
//
//   npm run db:migrate
//
// It connects with DATABASE_OWNER_URL (the Neon owner role, a DIRECT
// connection without "-pooler", from the git-ignored .env file), because
// migrations create tables and the Worker's read-only role can't.
// Each file runs in its own transaction and is recorded in
// public.schema_migrations, so running this again applies only new files,
// and a file that fails leaves no half-made change behind.

import { readdir, readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import pg from "pg";

const MIGRATIONS_DIR = new URL("../db/migrations/", import.meta.url);

export async function migrate(connectionString, log = console.log) {
  if (!connectionString) {
    throw new Error("DATABASE_OWNER_URL is not set. Put the Neon owner's direct connection string in .env (see .env.example).");
  }
  if (new URL(connectionString).hostname.includes("-pooler")) {
    log("Warning: this is a pooled connection string. Migrations should use the direct one (no -pooler).");
  }

  const client = new pg.Client({ connectionString });
  // A dropped connection is reported here instead of crashing the process.
  client.on("error", (error) => log(`Postgres connection error: ${error.message}`));
  await client.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        name       text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
    // Only one migration run at a time, even if two are started together.
    await client.query("SELECT pg_advisory_lock(20261203)");

    const done = new Set((await client.query("SELECT name FROM public.schema_migrations")).rows.map((r) => r.name));
    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort();

    let applied = 0;
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = await readFile(new URL(file, MIGRATIONS_DIR), "utf8");
      try {
        await client.query("BEGIN");
        await client.query(sql);
        await client.query("INSERT INTO public.schema_migrations (name) VALUES ($1)", [file]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`Migration ${file} failed and was rolled back: ${error.message}`);
      }
      log(`Applied ${file}`);
      applied++;
    }
    log(applied ? `${applied} migration(s) applied.` : "Already up to date.");
  } finally {
    await client.query("SELECT pg_advisory_unlock(20261203)").catch(() => {});
    await client.end();
  }
}

// Run directly: npm run db:migrate
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  migrate(process.env.DATABASE_OWNER_URL).catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
