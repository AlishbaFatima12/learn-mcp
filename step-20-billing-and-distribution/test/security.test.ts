import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db";
import { testEmbed, toPgVector } from "../src/embedding";
import { DEMO_ORG, callTool } from "./helpers";
import { BILLING_TABLES, BUSINESS_TABLES, REFERENCE_TABLES, asApp, asOwner, freshOrgId, makeCompany } from "./tenants";

// Row-level security and the gaps it leaves (book lessons 19.8 to 19.10),
// checked against the real database the tools use.

type Company = Awaited<ReturnType<typeof makeCompany>>;
let a: Company;
let b: Company;

beforeAll(async () => {
  a = await makeCompany(freshOrgId("a"));
  b = await makeCompany(freshOrgId("b"));
});

const asTenant = <T>(orgId: string, work: Parameters<typeof forTenant<T>>[2], write = false) =>
  forTenant(env.HYPERDRIVE.connectionString, orgId, work, { write });

describe("the connector role", () => {
  it("is the role the Worker connects as, with no BYPASSRLS and no superuser", async () => {
    const me = await asApp(async (db) => (await db.query("SELECT current_user AS name")).rows[0].name);
    expect(me).toBe("stockroom_app");
    const role = await asOwner(async (db) =>
      (await db.query("SELECT rolbypassrls, rolsuper, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = 'stockroom_app'")).rows[0],
    );
    expect(role).toEqual({ rolbypassrls: false, rolsuper: false, rolcreaterole: false, rolcreatedb: false });
  });

  it("may read the business tables and add orders, and nothing else", async () => {
    const rights = await asOwner(async (db) =>
      (
        await db.query(
          `SELECT t AS table,
                  has_table_privilege('stockroom_app', t, 'SELECT') AS can_select,
                  has_table_privilege('stockroom_app', t, 'INSERT') AS can_insert,
                  has_table_privilege('stockroom_app', t, 'UPDATE') AS can_update,
                  has_table_privilege('stockroom_app', t, 'DELETE') AS can_delete
           FROM unnest($1::text[]) AS t`,
          [BUSINESS_TABLES],
        )
      ).rows,
    );
    for (const r of rights) {
      expect(r.can_select).toBe(true);
      expect(r.can_insert, r.table).toBe(
        ["public.orders", "public.order_items", "public.company_settings", "public.company_playbook", "public.policy_documents", "public.policy_passages", "public.imports", "public.import_rows", "public.sales_reports"].includes(r.table),
      );
      // Step 12: an import is marked done or refused; a line's outcome is only ever added.
      expect(r.can_update, r.table).toBe(["public.company_settings", "public.company_playbook", "public.policy_documents", "public.imports", "public.sales_reports"].includes(r.table));
      // add_policy_document replaces a document's passages: delete, then insert.
      expect(r.can_delete, r.table).toBe(r.table === "public.policy_passages");
    }
    await asApp(async (db) => {
      await expect(db.query("SELECT * FROM schema_migrations")).rejects.toThrow(/permission denied/);
      await expect(db.query("SELECT * FROM staging.sales_1nf")).rejects.toThrow(/permission denied/);
      await expect(db.query("DROP TABLE order_items")).rejects.toThrow(/owner|permission denied/);
      await expect(db.query("CREATE TABLE public.sneaky (id int)")).rejects.toThrow(/permission denied/);
    });
  });
});

describe("row-level security (lessons 19.8 and 19.9)", () => {
  it("is enabled and forced on every business table, for all roles, on USING and WITH CHECK", async () => {
    const tables = await asOwner(async (db) =>
      (
        await db.query(
          `SELECT c.oid::regclass::text AS table, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
                  p.roles::text[] AS roles, p.qual, p.with_check
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           LEFT JOIN pg_policies p ON p.schemaname = n.nspname AND p.tablename = c.relname
           WHERE c.relkind = 'r' AND n.nspname IN ('public', 'staging')
             AND has_table_privilege('stockroom_app', c.oid, 'SELECT')`,
        )
      ).rows,
    );
    // Every table the Worker can read is a business or billing table (step 20),
    // or the plans list, which holds nothing about any company...
    const name = (t: { table: string }) => t.table.replace(/^(?!staging\.)/, "public.");
    expect(tables.map(name).sort()).toEqual([...BUSINESS_TABLES, ...BILLING_TABLES, ...REFERENCE_TABLES].sort());
    const planColumns = await asOwner(async (db) => (await db.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'plans'")).rows.map((r) => r.column_name));
    expect(planColumns).not.toContain("org_id");
    // ...and each company table is locked to the company setting, both ways.
    for (const t of tables.filter((t) => !(REFERENCE_TABLES as readonly string[]).includes(name(t)))) {
      expect(t.enabled && t.forced).toBe(true);
      expect(t.roles).toEqual(["public"]);
      expect(t.qual).toMatch(/org_id = current_setting\('app\.tenant_id'::text, true\)/);
      expect(t.with_check).toMatch(/org_id = current_setting\('app\.tenant_id'::text, true\)/);
    }
  });

  it("fails closed: with no company set, the Worker's role sees nothing and can write nothing", async () => {
    await asApp(async (db) => {
      for (const table of [...BUSINESS_TABLES, ...BILLING_TABLES]) {
        const { rows } = await db.query(`SELECT count(*)::int AS n FROM ${table}`);
        expect(rows[0].n, table).toBe(0);
      }
      const customer = await asOwner(async (o) => (await o.query("SELECT customer_id FROM customers WHERE org_id = $1", [a.orgId])).rows[0]);
      await expect(
        db.query("INSERT INTO orders (org_id, order_number, customer_id, order_date) VALUES ($1, 'SO-9999', $2, current_date)", [
          a.orgId,
          customer.customer_id,
        ]),
      ).rejects.toThrow(/row-level security/);
    });
  });
});

describe("the gaps row-level security leaves (lesson 19.10)", () => {
  it("lets neither role TRUNCATE a business table", async () => {
    const rights = await asOwner(async (db) =>
      (
        await db.query(
          `SELECT t, has_table_privilege('stockroom_app', t, 'TRUNCATE') AS app, has_table_privilege(current_user, t, 'TRUNCATE') AS owner
           FROM unnest($1::text[]) AS t`,
          [[...BUSINESS_TABLES, ...BILLING_TABLES]],
        )
      ).rows,
    );
    for (const r of rights) expect({ table: r.t, app: r.app, owner: r.owner }).toEqual({ table: r.t, app: false, owner: false });
    await asApp(async (db) => {
      await expect(db.query("TRUNCATE orders CASCADE")).rejects.toThrow(/permission denied/);
    });
  });

  it("gives the Worker's role no SECURITY DEFINER function but the two billing lookups, no non-invoker view and no materialized view", async () => {
    const reachable = await asOwner(async (db) => {
      const definer = await db.query(
        `SELECT p.oid::regprocedure::text AS name
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema')
           AND has_schema_privilege('stockroom_app', n.oid, 'USAGE')
           AND has_function_privilege('stockroom_app', p.oid, 'EXECUTE')`,
      );
      const views = await db.query(
        `SELECT c.oid::regclass::text AS name, c.relkind
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
           AND has_schema_privilege('stockroom_app', n.oid, 'USAGE')
           AND has_table_privilege('stockroom_app', c.oid, 'SELECT')
           AND (c.relkind = 'm'
                OR (c.relkind = 'v' AND NOT coalesce(c.reloptions @> ARRAY['security_invoker=true'], false)))`,
      );
      return { definer: definer.rows.map((r) => r.name), views: views.rows.map((r) => r.name) };
    });
    // Step 20: the Stripe webhook's two narrow lookups (migration 0015) are the
    // only exception. Each takes one Stripe ID and returns only the company
    // our own record holds for it (text), nothing else; test/billing.test.ts
    // checks they reveal nothing more.
    expect(reachable).toEqual({ definer: ["billing_company_for_checkout(text)", "billing_company_for_subscription(text)"], views: [] });
  });

  it("answers 'not found' the same way whether the customer is missing or another company's", async () => {
    const order = (email: string) =>
      callTool(b.token, "create_order", { customer_email: email, items: [{ product: "Rice 1kg", quantity: 1 }] });
    const othersCustomer = await order(a.customerEmail);
    const missing = await order("nobody@nowhere.test");
    expect(othersCustomer.isError).toBe(true);
    expect(missing.isError).toBe(true);
    const shape = (r: any, email: string) => r.content[0].text.replace(email, "<email>");
    expect(shape(othersCustomer, a.customerEmail)).toBe(shape(missing, "nobody@nowhere.test"));
  });
});

// The data matrix (lesson 19.12): act as one company against every table and
// every tool, and find nothing of another company's. It must fail if a policy's
// WITH CHECK is `true` or a tool's query runs outside forTenant.
describe("data matrix", () => {
  it("every table: company B reads only its own rows, and none of A's even by asking for them", async () => {
    for (const table of BUSINESS_TABLES) {
      const own = await asOwner(async (db) => (await db.query(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [b.orgId])).rows[0].n);
      const seen = await asTenant(b.orgId, async (db) => {
        const all = await db.query(`SELECT count(*)::int AS n, count(*) FILTER (WHERE org_id <> $1)::int AS others FROM ${table}`, [b.orgId]);
        const asked = await db.query(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = ANY($1::text[])`, [[a.orgId, DEMO_ORG]]);
        return { rows: all.rows[0].n, others: all.rows[0].others, askedForOthers: asked.rows[0].n };
      });
      expect(own, table).toBeGreaterThan(0);
      expect(seen, table).toEqual({ rows: own, others: 0, askedForOthers: 0 });
    }
  });

  it("every writable table: company B can't write a row for company A", async () => {
    const aIds = await asOwner(async (db) => ({
      customer: (await db.query("SELECT customer_id FROM customers WHERE org_id = $1", [a.orgId])).rows[0].customer_id,
      order: (await db.query("SELECT order_id FROM orders WHERE org_id = $1 AND order_number = 'SO-1001'", [a.orgId])).rows[0].order_id,
      product: (await db.query("SELECT product_id FROM products WHERE org_id = $1 AND name = 'Salt 800g'", [a.orgId])).rows[0].product_id,
    }));
    await expect(
      asTenant(b.orgId, (db) =>
        db.query("INSERT INTO orders (org_id, order_number, customer_id, order_date) VALUES ($1, 'SO-6666', $2, current_date)", [a.orgId, aIds.customer]),
      true),
    ).rejects.toThrow(/row-level security/);
    await expect(
      asTenant(b.orgId, (db) =>
        db.query("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, 1, 0)", [a.orgId, aIds.order, aIds.product]),
      true),
    ).rejects.toThrow(/row-level security/);
    await expect(
      asTenant(b.orgId, (db) => db.query("INSERT INTO company_settings (org_id, currency) VALUES ($1, 'XXX')", [a.orgId]), true),
    ).rejects.toThrow(/row-level security/);
    // An UPDATE aimed at A's settings finds no rows: A's row is invisible to B.
    const updated = await asTenant(b.orgId, (db) => db.query("UPDATE company_settings SET currency = 'XXX' WHERE org_id = $1", [a.orgId]), true);
    expect(updated.rowCount).toBe(0);
    // The same for policies: B can't add a document or a passage to A, nor
    // change or delete A's (they are invisible, so 0 rows).
    await expect(
      asTenant(b.orgId, (db) => db.query("INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, 'planted', 'x')", [a.orgId]), true),
    ).rejects.toThrow(/row-level security/);
    await expect(
      asTenant(b.orgId, (db) =>
        db.query("INSERT INTO policy_passages (org_id, document_id, line, content, embedding) VALUES ($1, 'discounts', 99, 'x', $2::vector)", [
          a.orgId,
          toPgVector(testEmbed(["x"])[0]!),
        ]),
      true),
    ).rejects.toThrow(/row-level security/);
    const renamed = await asTenant(b.orgId, (db) => db.query("UPDATE policy_documents SET title = 'hacked' WHERE org_id = $1", [a.orgId]), true);
    const wiped = await asTenant(b.orgId, (db) => db.query("DELETE FROM policy_passages WHERE org_id = $1", [a.orgId]), true);
    expect([renamed.rowCount, wiped.rowCount]).toEqual([0, 0]);
    // Imports (step 12): B can't start an import for A, add a line outcome to
    // A's import, or mark A's import done or refused.
    await expect(
      asTenant(b.orgId, (db) =>
        db.query("INSERT INTO imports (org_id, import_id, started_by, total_rows, batch_count) VALUES ($1, $2, 'x', 1, 1)", [a.orgId, crypto.randomUUID()]),
      true),
    ).rejects.toThrow(/row-level security/);
    await expect(
      asTenant(b.orgId, (db) =>
        db.query("INSERT INTO import_rows (org_id, import_id, line, outcome) VALUES ($1, $2, 3, 'done')", [a.orgId, a.importId]),
      true),
    ).rejects.toThrow(/row-level security/);
    const stopped = await asTenant(b.orgId, (db) => db.query("UPDATE imports SET status = 'refused' WHERE org_id = $1", [a.orgId]), true);
    expect(stopped.rowCount).toBe(0);
    // Reports (step 13): B can't add a report for A, or publish or refuse A's.
    await expect(
      asTenant(b.orgId, (db) =>
        db.query("INSERT INTO sales_reports (org_id, report_id, started_by, year) VALUES ($1, $2, 'x', 2026)", [a.orgId, crypto.randomUUID()]),
      true),
    ).rejects.toThrow(/row-level security/);
    const published = await asTenant(b.orgId, (db) => db.query("UPDATE sales_reports SET status = 'published' WHERE org_id = $1", [a.orgId]), true);
    expect(published.rowCount).toBe(0);
    // The other tables aren't writable by the Worker's role at all.
    for (const table of ["categories", "products", "customers"]) {
      await expect(asTenant(b.orgId, (db) => db.query(`DELETE FROM ${table} WHERE org_id = $1`, [a.orgId]), true)).rejects.toThrow(
        /permission denied/,
      );
    }
    // And nothing changed in A.
    const aOrders = await asOwner(async (db) => (await db.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [a.orgId])).rows[0].n);
    expect(aOrders).toBe(2);
  });

  it("every tool: company B sees exactly its own data", async () => {
    const list = await callTool(b.token, "list_orders", {});
    expect(list.structuredContent.orders.map((o: any) => o.order_number)).toEqual(["SO-1002", "SO-1001"]);
    expect(list.structuredContent.orders.every((o: any) => o.customer === "Test Shop")).toBe(true);
    expect((await callTool(b.token, "list_orders", { customer: "Karachi" })).structuredContent.orders).toEqual([]);
    expect((await callTool(b.token, "list_orders", { product: "Basmati" })).structuredContent.orders).toEqual([]);

    for (const group_by of ["month", "product", "customer"]) {
      const summary = (await callTool(b.token, "get_sales_summary", { group_by })).structuredContent;
      expect(summary.totals, group_by).toEqual({ orders: 2, units: 6, revenue: 2400 });
    }

    const schema = (await callTool(b.token, "describe_schema")).structuredContent;
    expect(schema.tables.map((t: any) => t.rowsInYourCompany)).toEqual([1, 3, 1, 2, 3]);
    expect(schema.flatSalesRowsInYourCompany).toBe(1);

    const best = (await callTool(b.token, "answer_business_question", { question: "best_customers" })).structuredContent.rows;
    expect(best.map((r: any) => r.customer)).toEqual(["Test Shop"]);
    const counts = (await callTool(b.token, "compare_designs", { comparison: "customer_count" })).structuredContent;
    expect(counts.flat[0].distinct_emails).toBe(1);
    expect(counts.normalized[0].customers).toBe(1);
  });

  it("every tool: a cursor or a product name from another company leads to nothing of theirs", async () => {
    const demoPage = await asTenant(DEMO_ORG, async (db) => {
      const { listOrders } = await import("../src/orders");
      return listOrders(db, DEMO_ORG, { limit: 1 });
    });
    const replayed = await callTool(b.token, "list_orders", { cursor: demoPage.nextCursor });
    for (const o of replayed.structuredContent.orders) expect(o.customer).toBe("Test Shop");

    const foreignProduct = await callTool(b.token, "create_order", {
      customer_email: b.customerEmail,
      items: [{ product: "Basmati Rice 5kg", quantity: 1 }],
    });
    expect(foreignProduct.isError).toBe(true);
    expect(foreignProduct.content[0].text).toContain("Rice 1kg, Salt 800g, Tea 100g.");
    expect(foreignProduct.content[0].text).not.toContain("Jasmine");
  });
});
