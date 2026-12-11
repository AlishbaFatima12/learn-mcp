import { env } from "cloudflare:workers";
import { Client } from "pg";
import { addMember, signUp, tokenFor } from "./helpers";

/**
 * Database helpers for the tests. Two kinds of connection:
 *
 * - asOwner: Neon's owner role, which has BYPASSRLS. Only for setting up test
 *   companies and for the query check, which needs to see past row-level
 *   security on purpose.
 * - asApp: stockroom_app through the HYPERDRIVE binding, exactly what the
 *   Worker uses, with NO company set. Used to prove the policies fail closed
 *   and to try what an attacker who got a raw connection could do.
 *
 * The tools themselves go through forTenant (src/db.ts).
 */
async function connect(connectionString: string): Promise<Client> {
  const client = new Client({ connectionString });
  client.on("error", () => {}); // the closed-socket notice after end()
  await client.connect();
  return client;
}

/** As the owner of the shared database, or of another tenant database given its owner URL. */
export async function asOwner<T>(work: (db: Client) => Promise<T>, ownerUrl: string = env.TEST_OWNER_URL): Promise<T> {
  const client = await connect(ownerUrl);
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => {});
  }
}

/** As stockroom_app with no company set, on the shared database or (given) a dedicated one. */
export async function asApp<T>(work: (db: Client) => Promise<T>, connectionString: string = env.HYPERDRIVE.connectionString): Promise<T> {
  const client = await connect(connectionString);
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => {});
  }
}

/** The business tables row-level security must cover: every table with an org_id. */
export const BUSINESS_TABLES = [
  "public.categories",
  "public.suppliers",
  "public.products",
  "public.purchase_orders",
  "public.purchase_order_lines",
  "public.stock_movements",
  "public.company_settings",
  "public.company_playbook",
] as const;

/**
 * Makes a small company of its own in Neon (as the owner, with the company
 * set, like the seed script) and a signed-in manager of it, so no test ever
 * changes another test's numbers. Every free-text field names the company,
 * so a leak shows up as another company's id in a result.
 *
 * Category: Panels.
 * Supplier: "Supplier <orgId>" (lead time 3 days, notes naming the company).
 * Products (cost / price / reorder point / reorder qty / opening stock):
 *   TP-100 Test Panel      100 /  150 / 5 / 10 / 20   (ok)
 *   TI-200 Test Inverter  1000 / 1300 / 2 /  4 /  1   (low)
 *   TB-300 Test Battery    500 /  700 / 1 /  2 /  0   (out, no movement)
 * Purchase order PO-1001: sent, 10 × TP-100 at 100, expected in 3 days,
 *   notes naming the company, no Workflow run (seeded as if sent long ago).
 * Settings: PKR, approval threshold 0 (every new order waits for a manager).
 * Playbook: one reorder rule and one approver line naming the company.
 *
 * tier "dedicated" puts the rows in the dedicated test database instead
 * (provisioned by npm test for TEST_DEDICATED_ORG only) and registers the
 * company in the D1 tenant table with the HYPERDRIVE_ENTERPRISE binding,
 * exactly as an operator does for an enterprise company.
 */
export async function makeCompany(orgId: string, tier: "shared" | "dedicated" = "shared") {
  const ownerUrl = tier === "dedicated" ? env.TEST_DEDICATED_OWNER_URL : env.TEST_OWNER_URL;
  const supplier = `Supplier ${orgId}`;
  await asOwner(async (db) => {
    await db.query("BEGIN");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const category = await db.query("INSERT INTO categories (org_id, name) VALUES ($1, 'Panels') RETURNING category_id", [orgId]);
    const categoryId = category.rows[0].category_id;
    const sup = await db.query(
      `INSERT INTO suppliers (org_id, name, contact_name, phone, city, lead_time_days, payment_terms, notes)
       VALUES ($1, $2, 'Test Contact', '0300-0000000', 'Lahore', 3, 'cash', $3) RETURNING supplier_id`,
      [orgId, supplier, `${orgId} supplier notes`],
    );
    const supplierId = sup.rows[0].supplier_id;
    const products = await db.query(
      `INSERT INTO products (org_id, sku, name, category_id, unit_cost, sale_price, reorder_point, reorder_qty, preferred_supplier_id)
       VALUES ($1, 'TP-100', 'Test Panel', $2, 100, 150, 5, 10, $3),
              ($1, 'TI-200', 'Test Inverter', $2, 1000, 1300, 2, 4, $3),
              ($1, 'TB-300', 'Test Battery', $2, 500, 700, 1, 2, $3)
       RETURNING product_id, sku`,
      [orgId, categoryId, supplierId],
    );
    const id = Object.fromEntries(products.rows.map((p) => [p.sku, p.product_id]));
    await db.query(
      "INSERT INTO stock_movements (org_id, product_id, quantity, kind, note, created_by) VALUES ($1, $2, 20, 'opening', $4, 'seed'), ($1, $3, 1, 'opening', $4, 'seed')",
      [orgId, id["TP-100"], id["TI-200"], `${orgId} opening stock`],
    );
    const po = await db.query(
      `INSERT INTO purchase_orders (org_id, po_number, supplier_id, status, notes, created_by, decided_by, decided_at, sent_at, expected_on)
       VALUES ($1, 'PO-1001', $2, 'sent', $3, 'seed', 'seed', now(), now(), current_date + 3) RETURNING po_id`,
      [orgId, supplierId, `${orgId} order notes`],
    );
    await db.query("INSERT INTO purchase_order_lines (org_id, po_id, line_no, product_id, quantity, unit_cost) VALUES ($1, $2, 1, $3, 10, 100)", [
      orgId,
      po.rows[0].po_id,
      id["TP-100"],
    ]);
    await db.query("INSERT INTO company_settings (org_id, currency, approval_threshold, updated_by) VALUES ($1, 'PKR', 0, 'test')", [orgId]);
    await db.query("INSERT INTO company_playbook (org_id, reorder_rules, approvers, updated_by) VALUES ($1, ARRAY[$2], ARRAY[$3], 'test')", [
      orgId,
      `${orgId} keeps two weeks of panels`,
      `${orgId} owner approves orders`,
    ]);
    await db.query("COMMIT");
  }, ownerUrl);

  const manager = await signUp(`manager-${orgId}`);
  await env.DB.prepare("INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)")
    .bind(orgId, `Test company ${orgId}`, orgId, new Date().toISOString())
    .run();
  await addMember(orgId, manager.userId, "admin");
  if (tier === "dedicated") {
    await env.DB.prepare("INSERT INTO tenant (organizationId, tier, databaseBinding, createdAt) VALUES (?, 'dedicated', 'HYPERDRIVE_ENTERPRISE', ?)")
      .bind(orgId, new Date().toISOString())
      .run();
  }
  return { orgId, managerUserId: manager.userId, ownerUrl, supplier, token: await tokenFor({ userId: manager.userId, orgId }) };
}

/** Adds a staff member (Better Auth role "member") to a company and returns their token. */
export async function addStaff(orgId: string, name = "staff") {
  const person = await signUp(`${name}-${orgId}`);
  await addMember(orgId, person.userId, "member");
  return { userId: person.userId, token: await tokenFor({ userId: person.userId, orgId }) };
}

/** On-hand stock of one SKU, read past RLS as the owner. */
export async function onHand(orgId: string, sku: string, ownerUrl: string = env.TEST_OWNER_URL): Promise<number> {
  return asOwner(async (db) => {
    const { rows } = await db.query(
      "SELECT coalesce(sum(m.quantity), 0)::int AS n FROM products p LEFT JOIN stock_movements m ON m.org_id = p.org_id AND m.product_id = p.product_id WHERE p.org_id = $1 AND p.sku = $2",
      [orgId, sku],
    );
    return rows[0].n as number;
  }, ownerUrl);
}

/** A company id that no other test, or earlier run, uses. */
export const freshOrgId = (label: string) => `test-${label}-${crypto.randomUUID().slice(0, 8)}`;
