// Prepares a dedicated (enterprise) tenant database for exactly one company.
//
//   npm run db:provision-dedicated -- --org <companyId> --db ENTERPRISE
//
// 1. Applies every migration to it (the same ones as the shared database).
// 2. Deletes every row that belongs to any other company. The early
//    migrations load the sample spreadsheet for the demo company; a
//    dedicated database must hold its own company's rows and nothing else.
//    A test checks this.
//
// Runs as the owner, with DATABASE_OWNER_URL_<DB> from the git-ignored .env.
// Then point the tenant registry at it (D1 "tenant" table, see
// migrations/0002_tenants.sql): tier "dedicated", binding HYPERDRIVE_<DB>.

import { pathToFileURL } from "node:url";
import pg from "pg";
import { migrate } from "./migrate.mjs";

/** Every table, in any schema we own, that has an org_id column. */
const TABLES_WITH_ORG = `
  SELECT format('%I.%I', c.table_schema, c.table_name) AS name
  FROM information_schema.columns c
  JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
  WHERE c.column_name = 'org_id' AND t.table_type = 'BASE TABLE' AND c.table_schema IN ('public', 'staging')`;

// Children before parents, so foreign keys never block a delete.
const ORDER = [
  "public.policy_passages", "public.policy_documents",
  "public.order_items", "public.orders", "public.products", "public.categories", "public.customers",
  "staging.order_lines_2nf", "staging.orders_2nf", "staging.products_2nf",
];

export async function provisionDedicated(ownerUrl, orgId, log = console.log) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(orgId)) throw new Error("A company id is letters, digits, - and _ only.");
  await migrate(ownerUrl, (line) => log(`  ${line}`));
  const client = new pg.Client({ connectionString: ownerUrl });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query("BEGIN");
    const tables = (await client.query(TABLES_WITH_ORG)).rows.map((r) => r.name);
    const ordered = [...ORDER.filter((t) => tables.includes(t)), ...tables.filter((t) => !ORDER.includes(t))];
    for (const table of ordered) {
      const { rowCount } = await client.query(`DELETE FROM ${table} WHERE org_id IS DISTINCT FROM $1`, [orgId]);
      if (rowCount) log(`  removed ${rowCount} other-company row(s) from ${table}`);
    }
    await client.query("COMMIT");
    log(`This database now holds only company ${orgId}'s rows.`);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const value = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
  const org = value("--org");
  const db = value("--db")?.toUpperCase();
  const url = db ? process.env[`DATABASE_OWNER_URL_${db}`] : undefined;
  if (!org || !db || !url) {
    console.error("Usage: npm run db:provision-dedicated -- --org <companyId> --db <NAME>  (needs DATABASE_OWNER_URL_<NAME> in .env)");
    process.exit(1);
  }
  provisionDedicated(url, org).catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
