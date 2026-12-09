// npm run db:copy -- <source database> <target database>
//
// Step 19: how this step got tenant databases of its own (step19 and
// step19_enterprise) on Neon branch step-13, instead of sharing neondb and
// tenant_enterprise with steps 13 to 18. The project has all 10 of the free
// plan's branches, so a new branch isn't possible; a new database on the same
// branch is, and a migration here can then never break an earlier step.
//
// 1. Migrates the target with this step's migrations (scripts/migrate.mjs).
// 2. Empties every table the migrations seeded in the target (DELETE).
//    It refuses to touch a target that isn't named step19*.
// 3. Copies every row of every table in the public and staging schemas from
//    the source, parents before children (foreign keys), embeddings included,
//    then moves each sequence past the copied ids.
//
// Runs as the owner (neondb_owner), whose connection strings come from the
// Neon CLI (NEON_PROJECT_ID in .env and `npx neon auth`) and are never printed.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import pg from "pg";
import { migrate } from "./migrate.mjs";

const [source, target] = process.argv.slice(2);
if (!source || !target || !process.env.NEON_PROJECT_ID) {
  console.error("Usage: npm run db:copy -- <source database> <target database>   (needs NEON_PROJECT_ID)");
  process.exit(1);
}
if (!/^step19[a-z0-9_]*$/.test(target)) {
  console.error(`Refusing to empty "${target}": the target must be one of this step's own databases (step19*).`);
  process.exit(1);
}

const BRANCH = "step-13";
const require = createRequire(import.meta.url);
const cli = join(dirname(require.resolve("neon/package.json")), "dist", "cli.js");
function ownerUrl(database) {
  const r = spawnSync(process.execPath, [cli, "connection-string", BRANCH, "--database-name", database, "--project-id", process.env.NEON_PROJECT_ID], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`Neon connection string for ${database}: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
  const url = new URL(r.stdout.trim());
  url.searchParams.delete("channel_binding");
  url.searchParams.set("sslmode", "verify-full");
  return url.href;
}

// Keep dates and times exactly as stored (no time-zone round trip through JS Date).
for (const oid of [1082, 1083, 1114, 1184, 1266]) pg.types.setTypeParser(oid, (v) => v);

const TABLES = `
  SELECT format('%I.%I', n.nspname, c.relname) AS name, c.oid
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r', 'p') AND n.nspname IN ('public', 'staging') AND c.relname <> 'schema_migrations'`;
const FOREIGN_KEYS = `
  SELECT conrelid AS child, confrelid AS parent FROM pg_constraint
  WHERE contype = 'f' AND conrelid <> confrelid`;
const COLUMNS = `
  SELECT a.attname AS name, a.attidentity = 'a' AS always_identity
  FROM pg_attribute a WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
  ORDER BY a.attnum`;

/** Parents before children. */
function ordered(tables, keys) {
  const byOid = new Map(tables.map((t) => [t.oid, t]));
  const done = new Set();
  const out = [];
  const visit = (oid, path = new Set()) => {
    if (done.has(oid) || path.has(oid) || !byOid.has(oid)) return;
    path.add(oid);
    for (const k of keys) if (k.child === oid) visit(k.parent, path);
    done.add(oid);
    out.push(byOid.get(oid));
  };
  for (const t of tables) visit(t.oid);
  return out;
}

const from = new pg.Client({ connectionString: ownerUrl(source) });
const toUrl = ownerUrl(target);
console.log(`${source} -> ${target} on ${BRANCH}`);
await migrate(toUrl, (line) => console.log(`  ${line}`));
const to = new pg.Client({ connectionString: toUrl });
await from.connect();
await to.connect();
try {
  const tables = ordered((await to.query(TABLES)).rows, (await to.query(FOREIGN_KEYS)).rows);
  const sourceTables = new Set((await from.query(TABLES)).rows.map((t) => t.name));
  // The owner must bypass row-level security, or it would copy (and empty) nothing.
  for (const [db, name] of [[from, source], [to, target]]) {
    const { rows } = await db.query("SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user");
    if (!rows[0]?.rolbypassrls) throw new Error(`The owner role on ${name} doesn't bypass row-level security, so it can't copy every company's rows.`);
  }
  await to.query("BEGIN");
  // DELETE, children first: the migrations revoke TRUNCATE from everyone,
  // the owner included, because row-level security doesn't cover TRUNCATE.
  for (const table of [...tables].reverse()) await to.query(`DELETE FROM ${table.name}`);
  for (const table of tables) {
    if (!sourceTables.has(table.name)) {
      console.log(`  ${table.name}: not in ${source}, left empty`);
      continue;
    }
    const columns = (await to.query(COLUMNS, [table.oid])).rows;
    const list = columns.map((c) => `"${c.name}"`).join(", ");
    // ::text keeps vectors and other extension types as their text form.
    const rows = (await from.query(`SELECT ${columns.map((c) => `"${c.name}"::text AS "${c.name}"`).join(", ")} FROM ${table.name}`)).rows;
    const overriding = columns.some((c) => c.always_identity) ? " OVERRIDING SYSTEM VALUE" : "";
    for (let i = 0; i < rows.length; i += 200) {
      const chunk = rows.slice(i, i + 200);
      const values = [];
      const tuples = chunk.map((row, r) => `(${columns.map((c, k) => (values.push(row[c.name]), `$${r * columns.length + k + 1}`)).join(", ")})`);
      await to.query(`INSERT INTO ${table.name} (${list})${overriding} VALUES ${tuples.join(", ")}`, values);
    }
    console.log(`  ${table.name}: ${rows.length} row(s)`);
  }
  // Each sequence continues after the largest copied id.
  const sequences = (
    await to.query(`
      SELECT format('%I.%I', sn.nspname, s.relname) AS seq, format('%I.%I', tn.nspname, t.relname) AS tbl, a.attname AS col
      FROM pg_depend d
      JOIN pg_class s ON s.oid = d.objid AND s.relkind = 'S' JOIN pg_namespace sn ON sn.oid = s.relnamespace
      JOIN pg_class t ON t.oid = d.refobjid JOIN pg_namespace tn ON tn.oid = t.relnamespace
      JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.refobjsubid
      WHERE d.deptype IN ('a', 'i') AND tn.nspname IN ('public', 'staging')`)
  ).rows;
  for (const s of sequences) {
    await to.query(`SELECT setval('${s.seq}', COALESCE((SELECT max("${s.col}") FROM ${s.tbl}), 0) + 1, false)`);
  }
  await to.query("COMMIT");
  console.log(`Copied ${tables.length} tables; ${sequences.length} sequence(s) moved on.`);
} catch (error) {
  await to.query("ROLLBACK").catch(() => {});
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await from.end();
  await to.end();
}
