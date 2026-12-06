import type { Client } from "pg";

/**
 * The orders tools' queries. Like src/sales.ts, every query is fixed here,
 * takes the company as $1 and filters by org_id itself; row-level security
 * is the second guard behind that filter, not a replacement for it.
 */

/** A mistake in the tool input that the model can fix and retry. */
export class OrderInputError extends Error {}

// ── list_orders: filters and cursor (keyset) pagination ──

export interface ListOrdersInput {
  from?: string;
  to?: string;
  customer?: string;
  product?: string;
  limit: number;
  cursor?: string;
}

interface Cursor {
  d: string; // order_date of the last row on the previous page
  i: number; // its order_id, to break ties within a day
}

/** The cursor is opaque to the model: base64url of the last row's sort key. */
function encodeCursor(cursor: Cursor): string {
  return btoa(JSON.stringify(cursor)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeCursor(value: string): Cursor {
  try {
    const parsed = JSON.parse(atob(value.replace(/-/g, "+").replace(/_/g, "/"))) as Partial<Cursor>;
    if (typeof parsed.d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(parsed.d) && Number.isInteger(parsed.i)) {
      return { d: parsed.d, i: parsed.i as number };
    }
  } catch {
    // fall through
  }
  throw new OrderInputError("That cursor isn't valid. Call list_orders again without a cursor to start from the newest orders.");
}

/** Text search inside ILIKE: % and _ in the user's text are literal, not wildcards. */
const contains = (text?: string) => (text ? `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null);

export async function listOrders(db: Client, orgId: string, input: ListOrdersInput) {
  const after = input.cursor ? decodeCursor(input.cursor) : null;
  const { rows } = await db.query(
    `SELECT o.order_id, o.order_number, o.order_date::text AS order_date, cu.name AS customer, cu.city,
            count(*)::int AS lines, sum(i.quantity)::int AS units,
            round(sum(i.quantity * i.unit_price), 2)::float8 AS total
     FROM orders o
     JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
     JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
     WHERE o.org_id = $1
       AND ($2::date IS NULL OR o.order_date >= $2::date)
       AND ($3::date IS NULL OR o.order_date <= $3::date)
       AND ($4::text IS NULL OR cu.name ILIKE $4 OR cu.email ILIKE $4)
       AND ($5::text IS NULL OR EXISTS (
             SELECT 1 FROM order_items fi
             JOIN products fp ON fp.org_id = fi.org_id AND fp.product_id = fi.product_id
             WHERE fi.org_id = o.org_id AND fi.order_id = o.order_id AND fp.name ILIKE $5))
       AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::int))
     GROUP BY o.order_id, o.order_number, o.order_date, cu.name, cu.city
     ORDER BY o.order_date DESC, o.order_id DESC
     LIMIT $8`,
    [orgId, input.from ?? null, input.to ?? null, contains(input.customer), contains(input.product), after?.d ?? null, after?.i ?? null, input.limit + 1],
  );
  const page = rows.slice(0, input.limit) as Array<{ order_id: number; order_date: string } & Record<string, unknown>>;
  const last = page.at(-1);
  const nextCursor = rows.length > input.limit && last ? encodeCursor({ d: last.order_date, i: last.order_id }) : null;
  // order_id is an internal key; the model works with order numbers.
  return { orders: page.map(({ order_id: _id, ...rest }) => rest), nextCursor };
}

// ── get_sales_summary: totals grouped one way, small enough for the context ──

export const SUMMARY_GROUPS = ["month", "product", "customer"] as const;
export type SummaryGroup = (typeof SUMMARY_GROUPS)[number];

const IN_RANGE = "o.org_id = $1 AND ($2::date IS NULL OR o.order_date >= $2::date) AND ($3::date IS NULL OR o.order_date <= $3::date)";
const LINES = "JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id";

const SUMMARY_SQL: Record<SummaryGroup, string> = {
  month: `SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
                 count(DISTINCT o.order_id)::int AS orders, sum(i.quantity)::int AS units,
                 round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue, count(*) OVER ()::int AS groups
          FROM orders o ${LINES} WHERE ${IN_RANGE}
          GROUP BY 1 ORDER BY 1 LIMIT $4`,
  product: `SELECT p.name AS product, c.name AS category,
                   count(DISTINCT o.order_id)::int AS orders, sum(i.quantity)::int AS units,
                   round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue, count(*) OVER ()::int AS groups
            FROM orders o ${LINES}
            JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
            JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
            WHERE ${IN_RANGE}
            GROUP BY p.product_id, p.name, c.name ORDER BY revenue DESC, product LIMIT $4`,
  customer: `SELECT cu.name AS customer, cu.city,
                    count(DISTINCT o.order_id)::int AS orders, sum(i.quantity)::int AS units,
                    round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue, count(*) OVER ()::int AS groups
             FROM orders o ${LINES}
             JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
             WHERE ${IN_RANGE}
             GROUP BY cu.customer_id, cu.name, cu.city ORDER BY revenue DESC, customer LIMIT $4`,
};

export async function salesSummary(
  db: Client,
  orgId: string,
  input: { groupBy: SummaryGroup; from?: string; to?: string; limit: number },
) {
  const params = [orgId, input.from ?? null, input.to ?? null];
  const totals = await db.query(
    `SELECT count(DISTINCT o.order_id)::int AS orders, coalesce(sum(i.quantity), 0)::int AS units,
            coalesce(round(sum(i.quantity * i.unit_price), 2), 0)::float8 AS revenue
     FROM orders o ${LINES} WHERE ${IN_RANGE}`,
    params,
  );
  // Months are few, so all of them; products and customers are the top N.
  const limit = input.groupBy === "month" ? 120 : input.limit;
  const { rows } = await db.query(SUMMARY_SQL[input.groupBy], [...params, limit]);
  const groupsInTotal = (rows[0]?.groups as number | undefined) ?? 0;
  return {
    totals: totals.rows[0] as { orders: number; units: number; revenue: number },
    rows: rows.map(({ groups: _g, ...rest }) => rest) as Record<string, unknown>[],
    groupsInTotal,
  };
}

// ── create_order: validated, one transaction, prices copied from the catalog ──

// ── open_order_form: what the order form offers (step 9) ──

/** The form lists at most this many customers and products, so the payload stays small. */
export const FORM_LIMIT = 200;

/**
 * The company's customers and catalog, for the order form's pickers. The form
 * sends back the customer's email and the product names, and create_order
 * checks both again, so the lists are only a convenience, never trusted.
 */
export async function orderFormOptions(db: Client, orgId: string) {
  const customers = await db.query(
    "SELECT name, email, city FROM customers WHERE org_id = $1 ORDER BY name LIMIT $2",
    [orgId, FORM_LIMIT],
  );
  const products = await db.query(
    `SELECT p.name, c.name AS category, p.list_price::float8 AS "listPrice"
     FROM products p JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
     WHERE p.org_id = $1 ORDER BY p.name LIMIT $2`,
    [orgId, FORM_LIMIT],
  );
  return {
    customers: customers.rows as { name: string; email: string; city: string }[],
    products: products.rows as { name: string; category: string; listPrice: number }[],
  };
}

export interface CreateOrderInput {
  customerEmail: string;
  orderDate?: string;
  items: { product: string; quantity: number }[];
  /** The draft this order comes from (submit_draft). The same draft never makes two orders. */
  draftId?: string;
  /** The CSV line this order comes from (bulk import, step 12). One line never makes two orders. */
  importRow?: { importId: string; line: number };
}

export async function createOrder(db: Client, orgId: string, input: CreateOrderInput) {
  if (input.draftId) {
    // A retry of a submit whose order was saved but whose draft wasn't
    // cleared: return that order, don't add a second one. The lock makes two
    // submits of one draft at the same moment take turns here.
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [orgId]);
    const saved = await db.query("SELECT order_number FROM orders WHERE org_id = $1 AND draft_id = $2", [orgId, input.draftId]);
    if (saved.rows.length > 0) {
      const order = (await getOrder(db, orgId, saved.rows[0].order_number as string))!;
      return {
        orderNumber: order.order_number,
        orderDate: order.order_date,
        customer: order.customer,
        items: order.items.map((i) => ({ product: i.product, quantity: i.quantity, unitPrice: i.unit_price, lineTotal: i.line_total })),
        total: order.total,
        alreadySubmitted: true,
      };
    }
  }

  // Each product once per order (order_items' key is order + product).
  const wanted = input.items.map((item) => ({ ...item, key: item.product.trim().toLowerCase() }));
  const repeated = wanted.find((item, index) => wanted.findIndex((w) => w.key === item.key) !== index);
  if (repeated) {
    throw new OrderInputError(`"${repeated.product}" is listed twice. Put each product once, with the total quantity.`);
  }

  // The customer must exist in the caller's company. A customer of another
  // company gets exactly the same answer as one that doesn't exist.
  const customer = await db.query(
    "SELECT customer_id, name FROM customers WHERE org_id = $1 AND lower(email) = $2",
    [orgId, input.customerEmail.trim().toLowerCase()],
  );
  if (customer.rows.length === 0) {
    throw new OrderInputError(
      `No customer with the email ${input.customerEmail} in your company. Check the email (answer_business_question with best_customers lists customers), or ask an admin to add the customer.`,
    );
  }

  const products = await db.query(
    "SELECT product_id, name, list_price FROM products WHERE org_id = $1 AND lower(name) = ANY($2::text[])",
    [orgId, wanted.map((w) => w.key)],
  );
  const byName = new Map(products.rows.map((p) => [String(p.name).toLowerCase(), p as { product_id: number; name: string }]));
  const unknown = wanted.filter((w) => !byName.has(w.key)).map((w) => w.product);
  if (unknown.length > 0) {
    const catalog = await db.query("SELECT name FROM products WHERE org_id = $1 ORDER BY name LIMIT 40", [orgId]);
    throw new OrderInputError(
      `Unknown product(s): ${unknown.join(", ")}. Use exact names from your catalog: ${catalog.rows.map((r) => r.name).join(", ")}.`,
    );
  }

  // One order number at a time per company, so two orders created at once
  // can't both take the same next number. The lock ends with the transaction.
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [orgId]);
  const next = await db.query(
    `SELECT 'SO-' || (coalesce(max(substring(order_number FROM '^SO-([0-9]+)$')::int), 1000) + 1) AS order_number
     FROM orders WHERE org_id = $1`,
    [orgId],
  );
  const orderNumber = next.rows[0].order_number as string;

  const order = await db.query(
    `INSERT INTO orders (org_id, order_number, customer_id, order_date, draft_id, import_id, import_line)
     VALUES ($1, $2, $3, coalesce($4::date, current_date), $5::uuid, $6::uuid, $7::int)
     RETURNING order_id, order_date::text AS order_date`,
    [orgId, orderNumber, customer.rows[0].customer_id, input.orderDate ?? null, input.draftId ?? null, input.importRow?.importId ?? null, input.importRow?.line ?? null],
  );
  const orderId = order.rows[0].order_id as number;

  // unit_price is copied from the catalog's list price now, in the database,
  // never taken from the model: the copy on purpose from step 5.
  const productIds = wanted.map((w) => byName.get(w.key)!.product_id);
  const quantities = wanted.map((w) => w.quantity);
  const lines = await db.query(
    `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
     SELECT $1, $2, p.product_id, x.quantity, p.list_price
     FROM unnest($3::int[], $4::int[]) AS x(product_id, quantity)
     JOIN products p ON p.org_id = $1 AND p.product_id = x.product_id
     RETURNING product_id, quantity, unit_price::float8 AS unit_price`,
    [orgId, orderId, productIds, quantities],
  );
  if (lines.rows.length !== wanted.length) throw new Error("order lines didn't match the products"); // rolls back

  const nameById = new Map([...byName.values()].map((p) => [p.product_id, p.name]));
  const items = lines.rows.map((l) => ({
    product: nameById.get(l.product_id as number)!,
    quantity: l.quantity as number,
    unitPrice: l.unit_price as number,
    lineTotal: Math.round((l.quantity as number) * (l.unit_price as number) * 100) / 100,
  }));
  return {
    orderNumber,
    orderDate: order.rows[0].order_date as string,
    customer: customer.rows[0].name as string,
    items,
    total: Math.round(items.reduce((sum, i) => sum + i.lineTotal, 0) * 100) / 100,
    alreadySubmitted: false,
  };
}

// ── get_order: one order by its number, with its lines ──

/**
 * One order of the caller's company, by order number. An order number that
 * doesn't exist and one that belongs to another company (in the shared
 * tables or in a dedicated database) get the same answer: null.
 */
export async function getOrder(db: Client, orgId: string, orderNumber: string) {
  const order = await db.query(
    `SELECT o.order_id, o.order_number, o.order_date::text AS order_date, cu.name AS customer, cu.email, cu.city
     FROM orders o JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
     WHERE o.org_id = $1 AND o.order_number = $2`,
    [orgId, orderNumber.trim().toUpperCase()],
  );
  const head = order.rows[0] as
    | { order_id: number; order_number: string; order_date: string; customer: string; email: string; city: string }
    | undefined;
  if (!head) return null;
  const lines = await db.query(
    `SELECT p.name AS product, i.quantity, i.unit_price::float8 AS unit_price,
            round(i.quantity * i.unit_price, 2)::float8 AS line_total
     FROM order_items i JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
     WHERE i.org_id = $1 AND i.order_id = $2
     ORDER BY p.name`,
    [orgId, head.order_id],
  );
  const { order_id: _id, ...rest } = head;
  const items = lines.rows as { product: string; quantity: number; unit_price: number; line_total: number }[];
  return { ...rest, items, total: Math.round(items.reduce((t, i) => t + i.line_total, 0) * 100) / 100 };
}
