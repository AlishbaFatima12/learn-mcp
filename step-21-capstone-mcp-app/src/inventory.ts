import type { Client } from "pg";
import { readSettings } from "./settings";

/**
 * Stockroom Inventory's business queries. Every function takes the
 * transaction forTenant opened (row-level security on, the company set from
 * the verified token) AND filters by org_id itself, so a query that forgot
 * its filter would still see only this company (two guards). Every SQL
 * statement is fixed and parameterized: no tool input is ever pasted into SQL.
 *
 * Products, suppliers and purchase orders are looked up by what people see
 * (SKU, supplier name, PO number), always within the caller's company: an
 * identifier from another company simply isn't found (practice question 10).
 */

/** A mistake in the input the model can fix: becomes a recoverable tool error. */
export class InventoryInputError extends Error {}

export type StockStatus = "ok" | "low" | "out";
export const MOVEMENT_KINDS = ["sale", "return", "damaged"] as const;
export type MovementKind = (typeof MOVEMENT_KINDS)[number];
export const PO_STATUSES = ["pending_approval", "approved", "sent", "received", "rejected", "cancelled", "expired"] as const;
export type PoStatus = (typeof PO_STATUSES)[number];
/** A purchase order still waiting for something (approval, sending or delivery). */
export const OPEN_STATUSES: PoStatus[] = ["pending_approval", "approved", "sent"];

export const PAGE_SIZE = 50;
export const MAX_PO_LINES = 50;

const round2 = (n: number) => Math.round(n * 100) / 100;

// ── Stock ──

/**
 * The stock of every matching product: quantity on hand (the sum of its
 * movements, never a stored number), its reorder point, what is already on
 * order (lines of open purchase orders), its value at cost and a status.
 */
const STOCK_SQL = `
  WITH on_hand AS (
    SELECT product_id, sum(quantity)::int AS qty FROM stock_movements WHERE org_id = $1 GROUP BY product_id
  ), on_order AS (
    SELECT l.product_id, sum(l.quantity)::int AS qty
      FROM purchase_order_lines l JOIN purchase_orders o ON o.org_id = l.org_id AND o.po_id = l.po_id
     WHERE l.org_id = $1 AND o.status IN ('pending_approval', 'approved', 'sent')
     GROUP BY l.product_id
  )
  SELECT p.sku, p.name, c.name AS category, p.unit,
         coalesce(h.qty, 0) AS "onHand", p.reorder_point AS "reorderPoint", p.reorder_qty AS "reorderQty",
         coalesce(oo.qty, 0) AS "onOrder", p.unit_cost::float8 AS "unitCost", p.sale_price::float8 AS "salePrice",
         round(coalesce(h.qty, 0) * p.unit_cost, 2)::float8 AS "stockValue",
         CASE WHEN coalesce(h.qty, 0) <= 0 THEN 'out' WHEN coalesce(h.qty, 0) <= p.reorder_point THEN 'low' ELSE 'ok' END AS status,
         s.name AS supplier
    FROM products p
    JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
    LEFT JOIN suppliers s ON s.org_id = p.org_id AND s.supplier_id = p.preferred_supplier_id
    LEFT JOIN on_hand h ON h.product_id = p.product_id
    LEFT JOIN on_order oo ON oo.product_id = p.product_id
   WHERE p.org_id = $1 AND p.active`;

export interface StockRow {
  sku: string;
  name: string;
  category: string;
  unit: string;
  onHand: number;
  reorderPoint: number;
  reorderQty: number;
  onOrder: number;
  unitCost: number;
  salePrice: number;
  stockValue: number;
  status: StockStatus;
  supplier: string | null;
}

export interface StockFilter {
  search?: string;
  category?: string;
  status?: "all" | "low" | "out" | "needs_reorder";
  offset?: number;
}

/** One page of the stock table, low and out-of-stock items first when filtering for them, else by category and name. */
export async function listStock(db: Client, orgId: string, filter: StockFilter = {}) {
  const like = (s?: string) => (s ? `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null);
  const { rows } = await db.query(
    `SELECT * FROM (${STOCK_SQL}
        AND ($2::text IS NULL OR p.name ILIKE $2 OR p.sku ILIKE $2)
        AND ($3::text IS NULL OR c.name ILIKE $3)) t
      WHERE ($4 = 'all' OR ($4 = 'low' AND status IN ('low', 'out')) OR ($4 = 'out' AND status = 'out')
             OR ($4 = 'needs_reorder' AND status IN ('low', 'out') AND "onHand" + "onOrder" <= "reorderPoint"))
      ORDER BY CASE WHEN $4 = 'all' THEN 0 ELSE "onHand" - "reorderPoint" END, category, name
      LIMIT $5 OFFSET $6`,
    [orgId, like(filter.search), like(filter.category), filter.status ?? "all", PAGE_SIZE + 1, filter.offset ?? 0],
  );
  const items = (rows as StockRow[]).slice(0, PAGE_SIZE);
  const nextOffset = rows.length > PAGE_SIZE ? (filter.offset ?? 0) + PAGE_SIZE : null;
  return { items, nextOffset };
}

/** One product's stock row (as in the table), or null in this company. */
export async function stockOf(db: Client, orgId: string, sku: string): Promise<StockRow | null> {
  const { rows } = await db.query(`${STOCK_SQL} AND p.sku = $2`, [orgId, sku.toUpperCase()]);
  return (rows[0] as StockRow | undefined) ?? null;
}

/** A product with its last movements and its lines on open purchase orders. */
export async function getProduct(db: Client, orgId: string, sku: string) {
  const stock = await stockOf(db, orgId, sku);
  if (!stock) throw new InventoryInputError(`No product with SKU ${sku.toUpperCase()} in your company. Use list_stock to find the SKU.`);
  const movements = await db.query(
    `SELECT m.created_at::text AS at, m.kind, m.quantity, m.note, o.po_number AS "poNumber"
       FROM stock_movements m JOIN products p ON p.org_id = m.org_id AND p.product_id = m.product_id
       LEFT JOIN purchase_orders o ON o.org_id = m.org_id AND o.po_id = m.po_id
      WHERE m.org_id = $1 AND p.sku = $2
      ORDER BY m.movement_id DESC LIMIT 10`,
    [orgId, stock.sku],
  );
  const openOrders = await db.query(
    `SELECT o.po_number AS "poNumber", o.status, l.quantity, o.expected_on::text AS "expectedOn"
       FROM purchase_order_lines l JOIN purchase_orders o ON o.org_id = l.org_id AND o.po_id = l.po_id
       JOIN products p ON p.org_id = l.org_id AND p.product_id = l.product_id
      WHERE l.org_id = $1 AND p.sku = $2 AND o.status IN ('pending_approval', 'approved', 'sent')
      ORDER BY o.po_id`,
    [orgId, stock.sku],
  );
  return { ...stock, movements: movements.rows, openOrders: openOrders.rows };
}

/**
 * Locks one product row for this transaction and returns it with its
 * quantity on hand. Two clerks recording stock for the same item at the same
 * moment are applied one after the other (practice question 14): the second
 * waits for the first to commit, then sees its movement.
 */
async function lockProduct(db: Client, orgId: string, sku: string) {
  const { rows } = await db.query(
    `SELECT product_id AS id, sku, name, unit, reorder_point AS "reorderPoint" FROM products
      WHERE org_id = $1 AND sku = $2 AND active FOR UPDATE`,
    [orgId, sku.toUpperCase()],
  );
  const product = rows[0] as { id: string; sku: string; name: string; unit: string; reorderPoint: number } | undefined;
  if (!product) throw new InventoryInputError(`No product with SKU ${sku.toUpperCase()} in your company. Use list_stock to find the SKU.`);
  const sum = await db.query(`SELECT coalesce(sum(quantity), 0)::int AS qty FROM stock_movements WHERE org_id = $1 AND product_id = $2`, [orgId, product.id]);
  return { ...product, onHand: sum.rows[0].qty as number };
}

export interface MovementResult {
  sku: string;
  name: string;
  unit: string;
  kind: string;
  quantity: number;
  before: number;
  after: number;
  reorderPoint: number;
  /** This movement took the product from above its reorder point to at or below it. */
  becameLow: boolean;
}

/**
 * Records a sale, a customer return or damaged stock. quantity is always
 * positive here; the sign comes from the kind. A sale or write-off larger
 * than the stock on hand is refused (nothing is written).
 */
export async function recordMovement(db: Client, orgId: string, userId: string, input: { sku: string; kind: MovementKind; quantity: number; note?: string }): Promise<MovementResult> {
  const product = await lockProduct(db, orgId, input.sku);
  const signed = input.kind === "return" ? input.quantity : -input.quantity;
  const after = product.onHand + signed;
  if (after < 0) {
    throw new InventoryInputError(
      `Only ${product.onHand} ${product.unit} of ${product.name} (${product.sku}) are in stock, so a ${input.kind} of ${input.quantity} can't be recorded. Nothing was changed. Check the quantity, or record the delivery that brought it in first.`,
    );
  }
  await db.query(
    `INSERT INTO stock_movements (org_id, product_id, quantity, kind, note, created_by) VALUES ($1, $2, $3, $4, $5, $6)`,
    [orgId, product.id, signed, input.kind, input.note ?? null, userId],
  );
  return { sku: product.sku, name: product.name, unit: product.unit, kind: input.kind, quantity: signed, before: product.onHand, after, reorderPoint: product.reorderPoint, becameLow: product.onHand > product.reorderPoint && after <= product.reorderPoint };
}

/** A stock count: sets the quantity on hand to what was counted, as one correcting movement. */
export async function recordCount(db: Client, orgId: string, userId: string, input: { sku: string; counted: number; note?: string }): Promise<MovementResult> {
  const product = await lockProduct(db, orgId, input.sku);
  const diff = input.counted - product.onHand;
  if (diff !== 0) {
    await db.query(
      `INSERT INTO stock_movements (org_id, product_id, quantity, kind, note, created_by) VALUES ($1, $2, $3, 'count', $4, $5)`,
      [orgId, product.id, diff, input.note ?? null, userId],
    );
  }
  return { sku: product.sku, name: product.name, unit: product.unit, kind: "count", quantity: diff, before: product.onHand, after: input.counted, reorderPoint: product.reorderPoint, becameLow: product.onHand > product.reorderPoint && input.counted <= product.reorderPoint };
}

/** A product's on-hand quantity, before the caller asks to correct it (for the confirmation text). */
export async function onHandOf(db: Client, orgId: string, sku: string): Promise<{ name: string; onHand: number } | null> {
  const row = await stockOf(db, orgId, sku);
  return row ? { name: row.name, onHand: row.onHand } : null;
}

/** Changes a product's reorder point and/or quantity (managers). */
export async function setReorderLevel(db: Client, orgId: string, sku: string, levels: { reorderPoint?: number; reorderQty?: number }) {
  const { rows } = await db.query(
    `UPDATE products SET reorder_point = coalesce($3, reorder_point), reorder_qty = coalesce($4, reorder_qty)
      WHERE org_id = $1 AND sku = $2 RETURNING sku, name, reorder_point AS "reorderPoint", reorder_qty AS "reorderQty"`,
    [orgId, sku.toUpperCase(), levels.reorderPoint ?? null, levels.reorderQty ?? null],
  );
  if (!rows[0]) throw new InventoryInputError(`No product with SKU ${sku.toUpperCase()} in your company. Use list_stock to find the SKU.`);
  return rows[0] as { sku: string; name: string; reorderPoint: number; reorderQty: number };
}

// ── Suppliers ──

export interface SupplierRow {
  name: string;
  contactName: string | null;
  phone: string | null;
  email: string | null;
  city: string | null;
  leadTimeDays: number;
  paymentTerms: string | null;
  notes: string | null;
  products: number;
  openOrders: number;
}

export async function listSuppliers(db: Client, orgId: string, search?: string): Promise<SupplierRow[]> {
  const { rows } = await db.query(
    `SELECT s.name, s.contact_name AS "contactName", s.phone, s.email, s.city, s.lead_time_days AS "leadTimeDays",
            s.payment_terms AS "paymentTerms", s.notes,
            (SELECT count(*)::int FROM products p WHERE p.org_id = s.org_id AND p.preferred_supplier_id = s.supplier_id AND p.active) AS products,
            (SELECT count(*)::int FROM purchase_orders o WHERE o.org_id = s.org_id AND o.supplier_id = s.supplier_id
                AND o.status IN ('pending_approval', 'approved', 'sent')) AS "openOrders"
       FROM suppliers s
      WHERE s.org_id = $1 AND s.active AND ($2::text IS NULL OR s.name ILIKE $2)
      ORDER BY s.name LIMIT 100`,
    [orgId, search ? `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null],
  );
  return rows as SupplierRow[];
}

export interface SupplierInput {
  name: string;
  contactName?: string;
  phone?: string;
  email?: string;
  city?: string;
  leadTimeDays?: number;
  paymentTerms?: string;
  notes?: string;
}

/** Adds a supplier, or updates the one with the same name in this company. */
export async function saveSupplier(db: Client, orgId: string, input: SupplierInput): Promise<{ name: string; created: boolean }> {
  const { rows } = await db.query(
    `INSERT INTO suppliers AS s (org_id, name, contact_name, phone, email, city, lead_time_days, payment_terms, notes)
     VALUES ($1, $2, $3, $4, $5, $6, coalesce($7::smallint, 7), $8, $9)
     ON CONFLICT (org_id, name) DO UPDATE SET
       contact_name = coalesce($3, s.contact_name), phone = coalesce($4, s.phone), email = coalesce($5, s.email),
       city = coalesce($6, s.city), lead_time_days = coalesce($7::smallint, s.lead_time_days),
       payment_terms = coalesce($8, s.payment_terms), notes = coalesce($9, s.notes), active = true
     RETURNING name, (xmax = 0) AS created`,
    [orgId, input.name, input.contactName ?? null, input.phone ?? null, input.email ?? null, input.city ?? null, input.leadTimeDays ?? null, input.paymentTerms ?? null, input.notes ?? null],
  );
  return rows[0] as { name: string; created: boolean };
}

async function supplierId(db: Client, orgId: string, name: string): Promise<{ id: string; name: string; leadTimeDays: number }> {
  const { rows } = await db.query(
    `SELECT supplier_id AS id, name, lead_time_days AS "leadTimeDays" FROM suppliers WHERE org_id = $1 AND lower(name) = lower($2) AND active`,
    [orgId, name.trim()],
  );
  if (!rows[0]) throw new InventoryInputError(`No supplier called "${name.trim()}" in your company. Use list_suppliers for the exact names.`);
  return rows[0];
}

// ── Purchase orders ──

export interface PoLineInput {
  sku: string;
  quantity: number;
  /** Leave out to use the product's current unit cost. */
  unitCost?: number;
}

export interface PurchaseOrder {
  poNumber: string;
  status: PoStatus;
  supplier: string;
  supplierPhone: string | null;
  supplierEmail: string | null;
  leadTimeDays: number;
  notes: string | null;
  createdBy: string;
  createdAt: string;
  approvalRequired: boolean;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  sentAt: string | null;
  expectedOn: string | null;
  receivedAt: string | null;
  remindersSent: number;
  lastReminderAt: string | null;
  overdue: boolean;
  total: number;
  currency: string;
  lines: { lineNo: number; sku: string; name: string; unit: string; quantity: number; unitCost: number; lineTotal: number }[];
}

/** Reorder form data: what needs ordering, grouped by preferred supplier, plus every supplier and product to pick from. */
export async function reorderSuggestions(db: Client, orgId: string) {
  const { items } = await listStock(db, orgId, { status: "needs_reorder" });
  const all = await listStock(db, orgId, { status: "all" });
  const suppliers = await listSuppliers(db, orgId);
  const settings = await readSettings(db, orgId);
  const suggestions = items.map((i) => ({
    sku: i.sku,
    name: i.name,
    supplier: i.supplier,
    onHand: i.onHand,
    onOrder: i.onOrder,
    reorderPoint: i.reorderPoint,
    // Enough to get back above the reorder point, in whole reorder quantities.
    suggestedQty: Math.max(i.reorderQty, Math.ceil((i.reorderPoint - i.onHand - i.onOrder + 1) / i.reorderQty) * i.reorderQty),
    unitCost: i.unitCost,
  }));
  return {
    currency: settings.currency,
    approvalThreshold: settings.approvalThreshold,
    suggestions,
    suppliers: suppliers.map((s) => ({ name: s.name, leadTimeDays: s.leadTimeDays })),
    products: all.items.map((i) => ({ sku: i.sku, name: i.name, supplier: i.supplier, unitCost: i.unitCost, onHand: i.onHand })),
  };
}

/**
 * Creates a purchase order in one transaction: the header, its lines, and
 * whether it needs a manager (its total against the company's approval
 * threshold at this moment). PO numbers count up per company, under a
 * per-company lock so two orders at once never get the same number.
 */
export async function createPurchaseOrder(db: Client, orgId: string, userId: string, input: { supplier: string; lines: PoLineInput[]; notes?: string }) {
  if (input.lines.length === 0) throw new InventoryInputError("A purchase order needs at least one line.");
  if (input.lines.length > MAX_PO_LINES) throw new InventoryInputError(`At most ${MAX_PO_LINES} lines per purchase order.`);
  const skus = input.lines.map((l) => l.sku.toUpperCase());
  const dupe = skus.find((s, i) => skus.indexOf(s) !== i);
  if (dupe) throw new InventoryInputError(`${dupe} appears twice. Put each product on one line with the total quantity.`);

  const supplier = await supplierId(db, orgId, input.supplier);
  const { rows: products } = await db.query(
    `SELECT product_id AS id, sku, unit_cost::float8 AS "unitCost" FROM products WHERE org_id = $1 AND sku = ANY($2::text[]) AND active`,
    [orgId, skus],
  );
  const bySku = new Map(products.map((p) => [p.sku as string, p as { id: string; sku: string; unitCost: number }]));
  const missing = skus.filter((s) => !bySku.has(s));
  if (missing.length) throw new InventoryInputError(`No product with SKU ${missing.join(", ")} in your company. Use list_stock to find the SKUs. Nothing was created.`);

  const lines = input.lines.map((l, i) => {
    const p = bySku.get(l.sku.toUpperCase())!;
    return { lineNo: i + 1, productId: p.id, quantity: l.quantity, unitCost: round2(l.unitCost ?? p.unitCost) };
  });
  const total = round2(lines.reduce((sum, l) => sum + l.quantity * l.unitCost, 0));
  const settings = await readSettings(db, orgId);
  const approvalRequired = settings.approvalThreshold === 0 || total >= settings.approvalThreshold;

  // One PO number at a time per company (released at commit).
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('po-number:' || $1, 0))", [orgId]);
  const next = await db.query(
    `SELECT coalesce(max(substring(po_number from 4)::int), 1000) + 1 AS n FROM purchase_orders WHERE org_id = $1`,
    [orgId],
  );
  const poNumber = `PO-${next.rows[0].n}`;
  const header = await db.query(
    `INSERT INTO purchase_orders (org_id, po_number, supplier_id, notes, created_by, approval_required)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING po_id AS id`,
    [orgId, poNumber, supplier.id, input.notes ?? null, userId, approvalRequired],
  );
  const poId = header.rows[0].id;
  for (const l of lines) {
    await db.query(
      `INSERT INTO purchase_order_lines (org_id, po_id, line_no, product_id, quantity, unit_cost) VALUES ($1, $2, $3, $4, $5, $6)`,
      [orgId, poId, l.lineNo, l.productId, l.quantity, l.unitCost],
    );
  }
  return { poNumber, total, approvalRequired, approvalThreshold: settings.approvalThreshold, currency: settings.currency, supplier: supplier.name };
}

export function normalizePoNumber(raw: string): string {
  const m = /^\s*(?:PO-?)?(\d{4,9})\s*$/i.exec(raw);
  if (!m) throw new InventoryInputError(`"${raw}" isn't a purchase order number. They look like PO-1001.`);
  return `PO-${m[1]}`;
}

/** One purchase order with its supplier, lines, total and timeline, or null in this company. */
export async function getPurchaseOrder(db: Client, orgId: string, poNumber: string): Promise<PurchaseOrder | null> {
  const { rows } = await db.query(
    `SELECT o.po_number AS "poNumber", o.status, s.name AS supplier, s.phone AS "supplierPhone", s.email AS "supplierEmail",
            s.lead_time_days AS "leadTimeDays", o.notes, o.created_by AS "createdBy", o.created_at::text AS "createdAt",
            o.approval_required AS "approvalRequired", o.decided_by AS "decidedBy", o.decided_at::text AS "decidedAt",
            o.decision_note AS "decisionNote", o.sent_at::text AS "sentAt", o.expected_on::text AS "expectedOn",
            o.received_at::text AS "receivedAt", o.reminders_sent AS "remindersSent", o.last_reminder_at::text AS "lastReminderAt",
            (o.status = 'sent' AND o.expected_on < current_date) AS overdue, o.po_id AS id
       FROM purchase_orders o JOIN suppliers s ON s.org_id = o.org_id AND s.supplier_id = o.supplier_id
      WHERE o.org_id = $1 AND o.po_number = $2`,
    [orgId, normalizePoNumber(poNumber)],
  );
  const head = rows[0];
  if (!head) return null;
  const lines = await db.query(
    `SELECT l.line_no AS "lineNo", p.sku, p.name, p.unit, l.quantity, l.unit_cost::float8 AS "unitCost",
            round(l.quantity * l.unit_cost, 2)::float8 AS "lineTotal"
       FROM purchase_order_lines l JOIN products p ON p.org_id = l.org_id AND p.product_id = l.product_id
      WHERE l.org_id = $1 AND l.po_id = $2 ORDER BY l.line_no`,
    [orgId, head.id],
  );
  const { currency } = await readSettings(db, orgId);
  const { id: _id, ...rest } = head;
  return { ...rest, lines: lines.rows, total: round2(lines.rows.reduce((s, l) => s + l.lineTotal, 0)), currency } as PurchaseOrder;
}

export async function listPurchaseOrders(db: Client, orgId: string, filter: { status?: PoStatus | "open"; supplier?: string; limit?: number } = {}) {
  const { rows } = await db.query(
    `SELECT o.po_number AS "poNumber", o.status, s.name AS supplier, o.created_at::date::text AS "createdOn",
            o.expected_on::text AS "expectedOn", (o.status = 'sent' AND o.expected_on < current_date) AS overdue,
            (SELECT round(sum(l.quantity * l.unit_cost), 2)::float8 FROM purchase_order_lines l WHERE l.org_id = o.org_id AND l.po_id = o.po_id) AS total
       FROM purchase_orders o JOIN suppliers s ON s.org_id = o.org_id AND s.supplier_id = o.supplier_id
      WHERE o.org_id = $1
        AND ($2::text IS NULL OR ($2 = 'open' AND o.status IN ('pending_approval', 'approved', 'sent')) OR o.status = $2)
        AND ($3::text IS NULL OR s.name ILIKE $3)
      ORDER BY o.po_id DESC LIMIT $4`,
    [orgId, filter.status ?? null, filter.supplier ? `%${filter.supplier.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null, filter.limit ?? 20],
  );
  return rows as { poNumber: string; status: PoStatus; supplier: string; createdOn: string; expectedOn: string | null; overdue: boolean; total: number }[];
}

/**
 * Records a delivery: every line of a SENT purchase order goes into stock as
 * a receipt movement, and the order becomes received, in one transaction.
 * The order row is locked first, so two people confirming the same delivery
 * at once add the stock only once: the second finds it already received.
 */
export async function receivePurchaseOrder(db: Client, orgId: string, userId: string, poNumber: string, note?: string) {
  const number = normalizePoNumber(poNumber);
  const { rows } = await db.query(
    `SELECT po_id AS id, status, workflow_id AS "workflowId" FROM purchase_orders WHERE org_id = $1 AND po_number = $2 FOR UPDATE`,
    [orgId, number],
  );
  const po = rows[0] as { id: string; status: PoStatus; workflowId: string | null } | undefined;
  if (!po) throw new InventoryInputError(`No purchase order ${number} in your company. Use list_purchase_orders to find it.`);
  if (po.status !== "sent") {
    throw new InventoryInputError(
      po.status === "received"
        ? `${number} was already received; its stock was added then. Nothing was changed.`
        : po.status === "pending_approval" || po.status === "approved"
          ? `${number} hasn't been sent to the supplier yet (status: ${po.status.replace("_", " ")}), so there is no delivery to confirm. Nothing was changed.`
          : `${number} is ${po.status}, so it can't be received. Nothing was changed.`,
    );
  }
  const lines = await db.query(
    `SELECT l.product_id AS "productId", p.sku, p.name, l.quantity, p.reorder_point AS "reorderPoint"
       FROM purchase_order_lines l JOIN products p ON p.org_id = l.org_id AND p.product_id = l.product_id
      WHERE l.org_id = $1 AND l.po_id = $2 ORDER BY l.line_no`,
    [orgId, po.id],
  );
  for (const l of lines.rows) {
    await db.query(
      `INSERT INTO stock_movements (org_id, product_id, quantity, kind, note, po_id, created_by) VALUES ($1, $2, $3, 'receipt', $4, $5, $6)`,
      [orgId, l.productId, l.quantity, note ?? null, po.id, userId],
    );
  }
  await db.query(
    `UPDATE purchase_orders SET status = 'received', received_at = now(), received_by = $3 WHERE org_id = $1 AND po_id = $2`,
    [orgId, po.id, userId],
  );
  return { poNumber: number, workflowId: po.workflowId, lines: lines.rows.map((l) => ({ sku: l.sku as string, name: l.name as string, quantity: l.quantity as number })) };
}

/** Cancels an open purchase order (managers). Lines and history stay; only the status changes. */
export async function cancelPurchaseOrder(db: Client, orgId: string, userId: string, poNumber: string, reason: string) {
  const number = normalizePoNumber(poNumber);
  const { rows } = await db.query(
    `UPDATE purchase_orders SET status = 'cancelled', decided_by = coalesce(decided_by, $3), decided_at = coalesce(decided_at, now()), decision_note = $4
      WHERE org_id = $1 AND po_number = $2 AND status IN ('pending_approval', 'approved', 'sent')
      RETURNING workflow_id AS "workflowId"`,
    [orgId, number, userId, reason],
  );
  if (!rows[0]) {
    const po = await getPurchaseOrder(db, orgId, number);
    throw new InventoryInputError(po ? `${number} is ${po.status.replace("_", " ")}, so it can't be cancelled. Nothing was changed.` : `No purchase order ${number} in your company.`);
  }
  return { poNumber: number, workflowId: rows[0].workflowId as string | null };
}

// ── KPIs (the dashboard) ──

export async function inventoryKpis(db: Client, orgId: string) {
  const { items } = await listStock(db, orgId, { status: "all" });
  // listStock pages at 50; the KPIs need every product.
  let all = items;
  let offset = PAGE_SIZE;
  for (let page = await listStock(db, orgId, { status: "all", offset }); page.items.length; page = await listStock(db, orgId, { status: "all", offset })) {
    all = all.concat(page.items);
    if (page.nextOffset === null) break;
    offset = page.nextOffset;
  }
  const settings = await readSettings(db, orgId);
  const money = await db.query(
    `SELECT
       coalesce((SELECT round(sum(-m.quantity * p.sale_price), 2) FROM stock_movements m JOIN products p ON p.org_id = m.org_id AND p.product_id = m.product_id
                  WHERE m.org_id = $1 AND m.kind = 'sale' AND m.created_at >= date_trunc('month', now())), 0)::float8 AS "salesThisMonth",
       coalesce((SELECT round(sum(-m.quantity * p.unit_cost), 2) FROM stock_movements m JOIN products p ON p.org_id = m.org_id AND p.product_id = m.product_id
                  WHERE m.org_id = $1 AND m.kind = 'sale' AND m.created_at >= date_trunc('month', now())), 0)::float8 AS "costOfSalesThisMonth",
       coalesce((SELECT round(sum(l.quantity * l.unit_cost), 2) FROM purchase_order_lines l JOIN purchase_orders o ON o.org_id = l.org_id AND o.po_id = l.po_id
                  WHERE l.org_id = $1 AND o.status = 'received' AND o.received_at >= date_trunc('month', now())), 0)::float8 AS "receivedThisMonth",
       coalesce((SELECT round(sum(l.quantity * l.unit_cost), 2) FROM purchase_order_lines l JOIN purchase_orders o ON o.org_id = l.org_id AND o.po_id = l.po_id
                  WHERE l.org_id = $1 AND o.status IN ('pending_approval', 'approved', 'sent')), 0)::float8 AS "openOrderValue",
       (SELECT count(*)::int FROM purchase_orders WHERE org_id = $1 AND status IN ('pending_approval', 'approved', 'sent')) AS "openOrders",
       (SELECT count(*)::int FROM purchase_orders WHERE org_id = $1 AND status = 'pending_approval') AS "awaitingApproval",
       (SELECT count(*)::int FROM purchase_orders WHERE org_id = $1 AND status = 'sent' AND expected_on < current_date) AS "overdueDeliveries"`,
    [orgId],
  );
  const orders = await listPurchaseOrders(db, orgId, { status: "open", limit: 10 });
  const byCategory = new Map<string, number>();
  for (const i of all) byCategory.set(i.category, round2((byCategory.get(i.category) ?? 0) + i.stockValue));
  const m = money.rows[0];
  return {
    currency: settings.currency,
    products: all.length,
    stockValue: round2(all.reduce((s, i) => s + i.stockValue, 0)),
    retailValue: round2(all.reduce((s, i) => s + Math.max(0, i.onHand) * i.salePrice, 0)),
    lowStock: all.filter((i) => i.status === "low").length,
    outOfStock: all.filter((i) => i.status === "out").length,
    // Counted in SQL, not from openOrderList (which shows only the newest 10).
    openOrders: m.openOrders as number,
    awaitingApproval: m.awaitingApproval as number,
    overdueDeliveries: m.overdueDeliveries as number,
    openOrderValue: m.openOrderValue as number,
    salesThisMonth: m.salesThisMonth as number,
    grossMarginThisMonth: round2((m.salesThisMonth as number) - (m.costOfSalesThisMonth as number)),
    receivedThisMonth: m.receivedThisMonth as number,
    valueByCategory: [...byCategory].map(([label, value]) => ({ label, value })).sort((a, b) => b.value - a.value),
    needsAttention: all.filter((i) => i.status !== "ok").sort((a, b) => a.onHand - a.reorderPoint - (b.onHand - b.reorderPoint)).slice(0, 8),
    openOrderList: orders,
  };
}
