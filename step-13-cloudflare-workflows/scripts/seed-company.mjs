// Copies the sample sales data (the demo company) into one real company, so
// a signed-in account sees data in Claude and ChatGPT.
//
//   npm run db:seed -- --org <companyId>            (fails if it has data)
//   npm run db:seed -- --org <companyId> --replace  (replaces its sales data)
//
// Find your company's ID in the sign-in database, for example:
//   npx wrangler d1 execute learn-mcp-step-13-auth --remote --command "SELECT o.id, o.name, u.email FROM organization o JOIN member m ON m.organizationId = o.id JOIN user u ON u.id = m.userId"
//
// The IDs are copied as they are: they only need to be unique within a
// company, because org_id is part of every key. Runs as the owner role
// (DATABASE_OWNER_URL in .env), in one transaction.
//
// Row-level security: like the Worker, this sets the company for each part
// of the work with set_config(..., true), so it would still be right if it
// ran as a role without BYPASSRLS. It reads the demo company's rows into
// temporary tables with the company set to the demo, then switches the
// company to the target and writes only there.

import pg from "pg";

const DEMO_ORG = "demo-stockroom";

const args = process.argv.slice(2);
const org = args[args.indexOf("--org") + 1];
const replace = args.includes("--replace");

if (!args.includes("--org") || !org || !/^[A-Za-z0-9_-]{1,64}$/.test(org) || org === DEMO_ORG) {
  console.error("Usage: npm run db:seed -- --org <companyId> [--replace]");
  process.exit(1);
}
if (!process.env.DATABASE_OWNER_URL) {
  console.error("DATABASE_OWNER_URL is not set. Put the Neon owner's direct connection string in .env.");
  process.exit(1);
}

const client = new pg.Client({ connectionString: process.env.DATABASE_OWNER_URL });
client.on("error", (error) => console.error(`Postgres connection error: ${error.message}`));
await client.connect();

try {
  await client.query("BEGIN");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
  const existing = await client.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [org]);
  if (existing.rows[0].n > 0 && !replace) {
    throw new Error(`Company ${org} already has ${existing.rows[0].n} orders. Add --replace to overwrite its sales data.`);
  }

  const setCompany = (id) => client.query("SELECT set_config('app.tenant_id', $1, true)", [id]);
  const TABLES = ["staging.flat_sales", "categories", "products", "customers", "orders", "order_items"];

  // 1. Read the demo company's rows, as the demo company.
  await setCompany(DEMO_ORG);
  for (const table of TABLES) {
    const copy = `copy_${table.replace("staging.", "")}`;
    await client.query(`CREATE TEMP TABLE ${copy} ON COMMIT DROP AS SELECT * FROM ${table} WHERE org_id = $1`, [DEMO_ORG]);
  }

  // 2. Write the target company's rows, as the target company.
  await setCompany(org);
  // Children first, so no foreign key is left pointing at a deleted row.
  for (const table of ["order_items", "orders", "products", "categories", "customers", "staging.flat_sales"]) {
    await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [org]);
  }
  // Parents first, the reverse order.
  const copies = [
    `INSERT INTO staging.flat_sales (org_id, order_number, order_date, customer_name, customer_email, customer_city,
       product, category, category_tax_rate, unit_price, quantity)
     SELECT $1, order_number, order_date, customer_name, customer_email, customer_city,
       product, category, category_tax_rate, unit_price, quantity
     FROM copy_flat_sales ORDER BY row_id`,
    `INSERT INTO categories (org_id, category_id, name, tax_rate)
     SELECT $1, category_id, name, tax_rate FROM copy_categories`,
    `INSERT INTO products (org_id, product_id, category_id, name, list_price, description, description_embedding)
     SELECT $1, product_id, category_id, name, list_price, description, description_embedding FROM copy_products`,
    `INSERT INTO customers (org_id, customer_id, name, email, city)
     SELECT $1, customer_id, name, email, city FROM copy_customers`,
    `INSERT INTO orders (org_id, order_id, order_number, customer_id, order_date)
     SELECT $1, order_id, order_number, customer_id, order_date FROM copy_orders`,
    `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
     SELECT $1, order_id, product_id, quantity, unit_price FROM copy_order_items`,
  ];
  for (const sql of copies) await client.query(sql, [org]);

  await client.query("COMMIT");
  // Counted as the target company, in a read-only transaction of its own.
  await client.query("BEGIN READ ONLY");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
  const counts = await client.query(
    `SELECT (SELECT count(*) FROM customers WHERE org_id = $1)::int AS customers,
            (SELECT count(*) FROM products WHERE org_id = $1)::int AS products,
            (SELECT count(*) FROM orders WHERE org_id = $1)::int AS orders`,
    [org],
  );
  await client.query("COMMIT");
  const c = counts.rows[0];
  console.log(`Copied the sample data into company ${org}: ${c.customers} customers, ${c.products} products, ${c.orders} orders.`);
} catch (error) {
  await client.query("ROLLBACK").catch(() => {});
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await client.end();
}
