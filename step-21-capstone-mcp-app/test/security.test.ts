import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db";
import { callTool } from "./helpers";
import { BUSINESS_TABLES, asApp, asOwner, freshOrgId, makeCompany, onHand } from "./tenants";

// Row-level security and the gaps it leaves (book lessons 19.8 to 19.10),
// checked against the real database the tools use. Threat model: SECURITY.md
// (risks T1 to T3 are tested here).

type Company = Awaited<ReturnType<typeof makeCompany>>;
let a: Company;
let b: Company;

beforeAll(async () => {
  a = await makeCompany(freshOrgId("a"));
  b = await makeCompany(freshOrgId("b"));
});

const asTenant = <T>(orgId: string, work: Parameters<typeof forTenant<T>>[2], write = false) =>
  forTenant(env.HYPERDRIVE.connectionString, orgId, work, { write });

/** One of A's ids, read past RLS as the owner. */
const idOf = (sql: string) => asOwner(async (db) => Object.values((await db.query(sql, [a.orgId])).rows[0])[0] as string);

describe("the connector role", () => {
  it("is the role the Worker connects as, with no BYPASSRLS and no superuser", async () => {
    const me = await asApp(async (db) => (await db.query("SELECT current_user AS name")).rows[0].name);
    expect(me).toBe("stockroom_app");
    const role = await asOwner(async (db) =>
      (await db.query("SELECT rolbypassrls, rolsuper, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = 'stockroom_app'")).rows[0],
    );
    expect(role).toEqual({ rolbypassrls: false, rolsuper: false, rolcreaterole: false, rolcreatedb: false });
  });

  it("may read every business table, add rows, update only named columns, and delete nothing", async () => {
    const rights = await asOwner(async (db) =>
      (
        await db.query(
          `SELECT t AS table,
                  has_table_privilege('stockroom_app', t, 'SELECT') AS can_select,
                  has_table_privilege('stockroom_app', t, 'INSERT') AS can_insert,
                  has_any_column_privilege('stockroom_app', t, 'UPDATE') AS can_update,
                  has_table_privilege('stockroom_app', t, 'DELETE') AS can_delete
           FROM unnest($1::text[]) AS t`,
          [BUSINESS_TABLES],
        )
      ).rows,
    );
    for (const r of rights) {
      expect(r.can_select, r.table).toBe(true);
      expect(r.can_insert, r.table).toBe(true);
      // Stock is never edited: a correction is a new movement. A line is never edited either.
      expect(r.can_update, r.table).toBe(
        ["public.products", "public.suppliers", "public.purchase_orders", "public.company_settings", "public.company_playbook"].includes(r.table),
      );
      // History stays complete: nothing is ever deleted (orders are cancelled by status).
      expect(r.can_delete, r.table).toBe(false);
    }
    await asApp(async (db) => {
      await expect(db.query("SELECT * FROM schema_migrations")).rejects.toThrow(/permission denied/);
      await expect(db.query("DROP TABLE stock_movements")).rejects.toThrow(/owner|permission denied/);
      await expect(db.query("CREATE TABLE public.sneaky (id int)")).rejects.toThrow(/permission denied/);
    });
    // Column-level: the Worker can change an order's status but never its company, supplier or number.
    await expect(asTenant(a.orgId, (db) => db.query("UPDATE purchase_orders SET po_number = 'PO-7777' WHERE org_id = $1", [a.orgId]), true)).rejects.toThrow(/permission denied/);
    await expect(asTenant(a.orgId, (db) => db.query("UPDATE stock_movements SET quantity = 999 WHERE org_id = $1", [a.orgId]), true)).rejects.toThrow(/permission denied/);
  });
});

describe("row-level security (lessons 19.8 and 19.9)", () => {
  it("is enabled and forced on every table the Worker can read, for all roles, on USING and WITH CHECK", async () => {
    const tables = await asOwner(async (db) =>
      (
        await db.query(
          `SELECT c.oid::regclass::text AS table, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
                  p.roles::text[] AS roles, p.qual, p.with_check
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           LEFT JOIN pg_policies p ON p.schemaname = n.nspname AND p.tablename = c.relname
           WHERE c.relkind = 'r' AND n.nspname NOT IN ('pg_catalog', 'information_schema')
             AND has_table_privilege('stockroom_app', c.oid, 'SELECT')`,
        )
      ).rows,
    );
    // Every table the Worker can read is a business table: nothing else is reachable.
    expect(tables.map((t) => `public.${t.table}`).sort()).toEqual([...BUSINESS_TABLES].sort());
    for (const t of tables) {
      expect(t.enabled && t.forced, t.table).toBe(true);
      expect(t.roles).toEqual(["public"]);
      expect(t.qual).toMatch(/org_id = current_setting\('app\.tenant_id'::text, true\)/);
      expect(t.with_check).toMatch(/org_id = current_setting\('app\.tenant_id'::text, true\)/);
    }
  });

  it("fails closed: with no company set, the Worker's role sees nothing and can write nothing", async () => {
    const product = await idOf("SELECT product_id FROM products WHERE org_id = $1 AND sku = 'TP-100'");
    await asApp(async (db) => {
      for (const table of BUSINESS_TABLES) {
        const { rows } = await db.query(`SELECT count(*)::int AS n FROM ${table}`);
        expect(rows[0].n, table).toBe(0);
      }
      await expect(
        db.query("INSERT INTO stock_movements (org_id, product_id, quantity, kind, created_by) VALUES ($1, $2, 5, 'return', 'x')", [a.orgId, product]),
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
          [BUSINESS_TABLES],
        )
      ).rows,
    );
    for (const r of rights) expect({ table: r.t, app: r.app, owner: r.owner }).toEqual({ table: r.t, app: false, owner: false });
    await asApp(async (db) => {
      await expect(db.query("TRUNCATE stock_movements CASCADE")).rejects.toThrow(/permission denied/);
    });
  });

  it("gives the Worker's role no SECURITY DEFINER function, no non-invoker view and no materialized view", async () => {
    const reachable = await asOwner(async (db) => {
      const definer = await db.query(
        `SELECT p.oid::regprocedure::text AS name
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema')
           AND has_schema_privilege('stockroom_app', n.oid, 'USAGE')
           AND has_function_privilege('stockroom_app', p.oid, 'EXECUTE')`,
      );
      const views = await db.query(
        `SELECT c.oid::regclass::text AS name
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
           AND has_schema_privilege('stockroom_app', n.oid, 'USAGE')
           AND has_table_privilege('stockroom_app', c.oid, 'SELECT')
           AND (c.relkind = 'm'
                OR (c.relkind = 'v' AND NOT coalesce(c.reloptions @> ARRAY['security_invoker=true'], false)))`,
      );
      return { definer: definer.rows.map((r) => r.name), views: views.rows.map((r) => r.name) };
    });
    expect(reachable).toEqual({ definer: [], views: [] });
  });

  it("answers 'not found' the same way whether a SKU, supplier or order is missing or another company's", async () => {
    const same = async (tool: string, theirs: Record<string, unknown>, missing: Record<string, unknown>, swap: [string, string]) => {
      const r1 = await callTool(b.token, tool, theirs);
      const r2 = await callTool(b.token, tool, missing);
      expect(r1.isError, tool).toBe(true);
      expect(r2.isError, tool).toBe(true);
      expect(r1.content[0].text.replace(swap[0], "<x>")).toBe(r2.content[0].text.replace(swap[1], "<x>"));
    };
    // B and A have the same SKUs and PO numbers, so ask for A's supplier, which only A has.
    await same("create_purchase_order", { supplier: a.supplier, lines: [{ sku: "TP-100", quantity: 1 }] }, { supplier: "Nobody Ltd", lines: [{ sku: "TP-100", quantity: 1 }] }, [a.supplier, "Nobody Ltd"]);
    await same("get_product", { sku: "ZZ-OTHER" }, { sku: "ZZ-NONE" }, ["ZZ-OTHER", "ZZ-NONE"]);
    await same("get_purchase_order", { po_number: "PO-8001" }, { po_number: "PO-8002" }, ["PO-8001", "PO-8002"]);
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
        const asked = await db.query(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [a.orgId]);
        return { rows: all.rows[0].n, others: all.rows[0].others, askedForOthers: asked.rows[0].n };
      });
      expect(own, table).toBeGreaterThan(0);
      expect(seen, table).toEqual({ rows: own, others: 0, askedForOthers: 0 });
    }
  });

  it("every writable table: company B can't write a row for company A, or change A's", async () => {
    const ids = {
      product: await idOf("SELECT product_id FROM products WHERE org_id = $1 AND sku = 'TP-100'"),
      supplier: await idOf("SELECT supplier_id FROM suppliers WHERE org_id = $1"),
      category: await idOf("SELECT category_id FROM categories WHERE org_id = $1"),
      po: await idOf("SELECT po_id FROM purchase_orders WHERE org_id = $1 AND po_number = 'PO-1001'"),
    };
    const inserts: [string, unknown[]][] = [
      ["INSERT INTO categories (org_id, name) VALUES ($1, 'Planted')", [a.orgId]],
      ["INSERT INTO suppliers (org_id, name) VALUES ($1, 'Planted supplier')", [a.orgId]],
      ["INSERT INTO products (org_id, sku, name, category_id, unit_cost, sale_price) VALUES ($1, 'PLANT-1', 'Planted', $2, 1, 1)", [a.orgId, ids.category]],
      ["INSERT INTO stock_movements (org_id, product_id, quantity, kind, created_by) VALUES ($1, $2, 5, 'return', 'x')", [a.orgId, ids.product]],
      ["INSERT INTO purchase_orders (org_id, po_number, supplier_id, created_by) VALUES ($1, 'PO-6666', $2, 'x')", [a.orgId, ids.supplier]],
      ["INSERT INTO purchase_order_lines (org_id, po_id, line_no, product_id, quantity, unit_cost) VALUES ($1, $2, 9, $3, 1, 1)", [a.orgId, ids.po, ids.product]],
      ["INSERT INTO company_settings (org_id, currency) VALUES ($1, 'XXX')", [a.orgId]],
      ["INSERT INTO company_playbook (org_id, reorder_rules) VALUES ($1, ARRAY['planted'])", [a.orgId]],
    ];
    for (const [sql, values] of inserts) {
      await expect(asTenant(b.orgId, (db) => db.query(sql, values), true), sql).rejects.toThrow(/row-level security/);
    }
    // An UPDATE aimed at A's rows finds none: they are invisible to B.
    for (const sql of [
      "UPDATE products SET sale_price = 0 WHERE org_id = $1",
      "UPDATE suppliers SET notes = 'hacked' WHERE org_id = $1",
      "UPDATE purchase_orders SET status = 'cancelled' WHERE org_id = $1",
      "UPDATE company_settings SET currency = 'XXX' WHERE org_id = $1",
      "UPDATE company_playbook SET approvers = ARRAY['me'] WHERE org_id = $1",
    ]) {
      const r = await asTenant(b.orgId, (db) => db.query(sql, [a.orgId]), true);
      expect(r.rowCount, sql).toBe(0);
    }
    // B, inside its own company, can't point its rows at A's (composite foreign keys).
    await expect(
      asTenant(b.orgId, (db) => db.query("INSERT INTO stock_movements (org_id, product_id, quantity, kind, created_by) VALUES ($1, $2, 5, 'return', 'x')", [b.orgId, ids.product]), true),
    ).rejects.toThrow(/foreign key|row-level security/);
    // And nothing changed in A.
    expect(await onHand(a.orgId, "TP-100")).toBe(20);
    const po = await asOwner(async (db) => (await db.query("SELECT status FROM purchase_orders WHERE org_id = $1 AND po_number = 'PO-1001'", [a.orgId])).rows[0]);
    expect(po.status).toBe("sent");
  });

  it("every read tool: company B sees exactly its own data", async () => {
    const mine = (s: string) => !s.includes(a.orgId);
    const stock = await callTool(b.token, "list_stock");
    expect(stock.structuredContent.items.map((i: any) => i.supplier)).toEqual([b.supplier, b.supplier, b.supplier]);
    const suppliers = await callTool(b.token, "list_suppliers");
    expect(suppliers.structuredContent.suppliers.map((s: any) => s.name)).toEqual([b.supplier]);
    const orders = await callTool(b.token, "list_purchase_orders");
    expect(orders.structuredContent.orders.map((o: any) => o.supplier)).toEqual([b.supplier]);
    const card = await callTool(b.token, "get_purchase_order", { po_number: "PO-1001" });
    expect(card.structuredContent.notes).toBe(`${b.orgId} order notes`);
    const product = await callTool(b.token, "get_product", { sku: "TP-100" });
    expect(product.structuredContent.movements.map((m: any) => m.note)).toEqual([`${b.orgId} opening stock`]);
    const playbook = await callTool(b.token, "get_company_playbook");
    expect(playbook.structuredContent.reorderRules).toEqual([`${b.orgId} keeps two weeks of panels`]);
    // A's id appears in no answer B gets.
    for (const tool of ["list_stock", "list_suppliers", "list_purchase_orders", "open_reorder_form", "show_inventory_dashboard", "get_company_playbook", "get_company_settings"]) {
      const r = await callTool(b.token, tool);
      expect(mine(JSON.stringify(r)), tool).toBe(true);
    }
  });

  it("every write tool: B's writes land in B, never in A, even with A's SKUs and PO numbers", async () => {
    await callTool(b.token, "record_stock_movement", { sku: "TP-100", kind: "sale", quantity: 3 });
    await callTool(b.token, "confirm_delivery", { po_number: "PO-1001" });
    expect(await onHand(a.orgId, "TP-100")).toBe(20);
    expect(await onHand(b.orgId, "TP-100")).toBe(27);
    const aPo = await asOwner(async (db) => (await db.query("SELECT status FROM purchase_orders WHERE org_id = $1 AND po_number = 'PO-1001'", [a.orgId])).rows[0]);
    expect(aPo.status).toBe("sent");
  });
});
