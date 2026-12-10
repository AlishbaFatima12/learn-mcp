import { env } from "cloudflare:workers";
import { Client } from "pg";
import { testEmbed, toPgVector } from "../src/embedding";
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

/** The business tables row-level security must cover. */
export const BUSINESS_TABLES = [
  "public.categories",
  "public.products",
  "public.customers",
  "public.orders",
  "public.order_items",
  "public.company_settings",
  "public.company_playbook",
  "public.policy_documents",
  "public.policy_passages",
  "public.imports",
  "public.import_rows",
  "public.sales_reports",
  "staging.flat_sales",
] as const;

/**
 * Step 20: billing tables. Forced row-level security on org_id like the
 * business tables, but kept in the SHARED database for every company
 * (dedicated ones included), so they are listed apart.
 */
export const BILLING_TABLES = ["public.company_plans", "public.checkout_sessions", "public.stripe_events"] as const;

/** Reference data the Worker may read that holds nothing about any company: the three plans. */
export const REFERENCE_TABLES = ["public.plans"] as const;

/**
 * Makes a small company of its own in Neon (as the owner, with the company
 * set, like the seed script) and a signed-in admin of it, so tests that
 * create orders never touch the demo company's numbers.
 *
 * Catalog: Rice 1kg (300), Tea 100g (450), Salt 800g (90, never sold).
 * Customer: Test Shop <shop@<orgId>.test>.
 * Orders: SO-1001 on 2026-10-05 (2 × Rice, 1 × Tea = 1050),
 *         SO-1002 on 2026-11-10 (3 × Tea = 1350).
 * Settings: PKR, fiscal year from July, large orders from 1200.
 *
 * tier "dedicated" puts the rows in the dedicated test database instead
 * (provisioned by npm test for TEST_DEDICATED_ORG only) and registers the
 * company in the D1 tenant table with the HYPERDRIVE_ENTERPRISE binding,
 * exactly as an operator does for an enterprise company.
 *
 * Step 20: the company is on the Team plan (10,000 units a month, imports
 * included), so the tests of earlier steps never meet a Free limit or a
 * cost confirmation. Its plan row is in the SHARED database, where billing
 * lives for every company. plan "free" leaves it on Free (no row), for the
 * billing tests.
 */
export async function makeCompany(orgId: string, tier: "shared" | "dedicated" = "shared", plan: "free" | "team" = "team") {
  const ownerUrl = tier === "dedicated" ? env.TEST_DEDICATED_OWNER_URL : env.TEST_OWNER_URL;
  const importId = crypto.randomUUID();
  const reportId = crypto.randomUUID();
  await asOwner(async (db) => {
    await db.query("BEGIN");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const category = await db.query(
      "INSERT INTO categories (org_id, name, tax_rate) VALUES ($1, 'Grocery', 0) RETURNING category_id",
      [orgId],
    );
    const categoryId = category.rows[0].category_id;
    const products = await db.query(
      `INSERT INTO products (org_id, category_id, name, list_price)
       VALUES ($1, $2, 'Rice 1kg', 300), ($1, $2, 'Tea 100g', 450), ($1, $2, 'Salt 800g', 90)
       RETURNING product_id, name`,
      [orgId, categoryId],
    );
    const id = Object.fromEntries(products.rows.map((p) => [p.name, p.product_id]));
    const customer = await db.query(
      "INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Test Shop', $2, 'Lahore') RETURNING customer_id",
      [orgId, `shop@${orgId}.test`],
    );
    const customerId = customer.rows[0].customer_id;
    const orders = await db.query(
      `INSERT INTO orders (org_id, order_number, customer_id, order_date)
       VALUES ($1, 'SO-1001', $2, '2026-10-05'), ($1, 'SO-1002', $2, '2026-11-10')
       RETURNING order_id, order_number`,
      [orgId, customerId],
    );
    const order = Object.fromEntries(orders.rows.map((o) => [o.order_number, o.order_id]));
    await db.query(
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
       VALUES ($1, $2, $3, 2, 300), ($1, $2, $4, 1, 450), ($1, $5, $4, 3, 450)`,
      [orgId, order["SO-1001"], id["Rice 1kg"], id["Tea 100g"], order["SO-1002"]],
    );
    await db.query(
      `INSERT INTO staging.flat_sales (org_id, order_number, order_date, customer_name, customer_email, customer_city,
                                       product, category, category_tax_rate, unit_price, quantity)
       VALUES ($1, 'SO-1001', '2026-10-05', 'Test Shop', $2, 'Lahore', 'Rice 1kg; Tea 100g', 'Grocery', '0', '300; 450', '2; 1')`,
      [orgId, `shop@${orgId}.test`],
    );
    await db.query(
      "INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, large_order_threshold, updated_by) VALUES ($1, 'PKR', 7, 1200, 'test')",
      [orgId],
    );
    // A playbook whose line names the company, so a leak shows another company's id.
    await db.query(
      "INSERT INTO company_playbook (org_id, monthly_revenue_target, sales_targets, updated_by) VALUES ($1, 3000, ARRAY[$2], 'test')",
      [orgId, `${orgId} sells 3000 a month`],
    );
    // One policy document, embedded with the test embedder, whose rules name
    // the company, so a search that leaks shows another company's id.
    const rules = [`1. ${orgId} staff may give up to 10% discount.`, `2. ${orgId} returns are accepted within 14 days.`];
    await db.query("INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ($1, 'discounts', 'Discount policy', 'test')", [orgId]);
    const vectors = testEmbed(rules.map((r) => `Discount policy: ${r}`));
    for (const [i, rule] of rules.entries()) {
      await db.query("INSERT INTO policy_passages (org_id, document_id, line, content, embedding) VALUES ($1, 'discounts', $2, $3, $4::vector)", [
        orgId,
        i + 1,
        rule,
        toPgVector(vectors[i]!),
      ]);
    }
    // A finished import of one failed line (step 12), so every company has
    // rows in the import tables for the data matrix to check.
    await db.query(
      "INSERT INTO imports (org_id, import_id, started_by, total_rows, batch_count, status, finished_at) VALUES ($1, $2, 'seed', 1, 1, 'done', now())",
      [orgId, importId],
    );
    await db.query("INSERT INTO import_rows (org_id, import_id, line, outcome, reason) VALUES ($1, $2, 2, 'failed', $3)", [
      orgId,
      importId,
      `${orgId}: an example failed line`,
    ]);
    // A published year-end report (step 13) naming the company, for the data matrix.
    await db.query(
      `INSERT INTO sales_reports (org_id, report_id, started_by, year, status, current_step, report, approved_by, published_at)
       VALUES ($1, $2, 'seed', 2025, 'published', 'published', $3, 'seed', now())`,
      [orgId, reportId, JSON.stringify({ year: 2025, note: `${orgId} report` })],
    );
    await db.query("COMMIT");
  }, ownerUrl);

  if (plan === "team") {
    // An hour in the past, so any Stripe event a test sends is newer.
    await asOwner((db) =>
      db.query("INSERT INTO company_plans (org_id, plan_id, status, stripe_event_at) VALUES ($1, 'team', 'active', now() - interval '1 hour')", [orgId]),
    );
  }

  const admin = await signUp(`admin-${orgId}`);
  await env.DB.prepare("INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)")
    .bind(orgId, `Test company ${orgId}`, orgId, new Date().toISOString())
    .run();
  await addMember(orgId, admin.userId, "admin");
  if (tier === "dedicated") {
    await env.DB.prepare("INSERT INTO tenant (organizationId, tier, databaseBinding, createdAt) VALUES (?, 'dedicated', 'HYPERDRIVE_ENTERPRISE', ?)")
      .bind(orgId, new Date().toISOString())
      .run();
  }
  return { orgId, adminUserId: admin.userId, ownerUrl, importId, reportId, customerEmail: `shop@${orgId}.test`, token: await tokenFor({ userId: admin.userId, orgId }) };
}

/** A company id that no other test, or earlier run, uses. */
export const freshOrgId = (label: string) => `test-${label}-${crypto.randomUUID().slice(0, 8)}`;
