import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import type { Client } from "pg";
import { z } from "zod";
import { withTenantDb } from "./db";
import { type TenantContext, type TenantEnvelope, parseEnvelope, resolveTenant, tenantEnvelope, tenantRoute } from "./tenant";
import { logError } from "./security";
import { withSpan } from "./observability";
import { type PlanId, planDroppedReason } from "./billing";

/**
 * Year-end sales reports (step 13): a Cloudflare Workflow, defined and bound
 * in the same Worker that serves /mcp (binding SALES_REPORT).
 *
 * start_sales_report records the report in Neon and creates a Workflow
 * instance whose ID is the report ID, then answers at once. The Workflow runs
 * as named, durable steps; each finished step's result is saved, so a crash
 * or redeploy resumes the run instead of restarting it, and a failed step is
 * retried on its own:
 *
 *   check the starter            → still a member of the company?
 *   read orders page 1, 2, …     → a year of orders, 500 at a time
 *   compute the summaries        → by month, top products, top customers
 *   save the report              → into sales_reports, awaiting approval
 *   wait for approval            → step.waitForEvent, up to 7 days, no CPU used
 *   check authority and publish  → approver still an admin, starter still a member?
 *
 * Tenant isolation: the run's params carry the tenant envelope (orgId,
 * userId, requestId) from the verified request, never anything from tool
 * input. Every step that touches data re-checks membership in D1 first and
 * reaches Neon through the tenant router (row-level security on), so a
 * person removed or demoted mid-run stops the run with a clear reason.
 *
 * Idempotency: a step can run twice (a retry after a timeout, a replay after
 * a crash). Reading a page is a read; every write is keyed by (org_id,
 * report_id) and guarded by the status it expects, so running it again
 * changes nothing.
 */

/** Orders per page step: small enough for one step's saved result (1 MiB) and a 5-second statement. */
export const PAGE_ORDERS = 500;
/** At most 100,000 orders a year; a bigger company needs a bigger page or another design. */
export const MAX_PAGES = 200;
/** How long an admin has to approve a finished report. */
export const APPROVAL_TIMEOUT = "7 days";
export const APPROVAL_EVENT = "report-approval";
/**
 * Step 14: a report may cover up to 24 months from 1 January of its start
 * year. More than 12 is a big job, so the run first asks the person who
 * started it to confirm the size (the task's input_required status, answered
 * with tasks/update) and waits for the answer with step.waitForEvent.
 */
export const MAX_MONTHS = 24;
export const CONFIRM_OVER_MONTHS = 12;
export const CONFIRM_EVENT = "report-confirmation";
export const CONFIRM_TIMEOUT = "1 day";
/** What current_step says while the run waits for the starter's answer. */
export const WAITING_FOR_CONFIRMATION = "waiting for confirmation";
/** How many products and customers the report ranks. */
export const TOP_N = 10;

/** Every step that touches Neon: 3 retries with a growing delay, then the run fails. */
const DB_STEP = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "2 minutes" } as const;

export type ReportStatus = "running" | "awaiting_approval" | "published" | "refused" | "expired" | "failed";

/** What a run is started with: the tenant envelope, never anything the model typed except the year. */
export interface ReportParams {
  tenant: TenantEnvelope;
  reportId: string;
  year: number;
  /** How many months from 1 January of `year` (step 14). Missing means 12, a calendar year. */
  months?: number;
  /** The size was already confirmed in the tool call (the fallback for clients without Tasks). */
  confirmed?: boolean;
  /** Step 20: the plan the report was started (and paid) under. Missing = before step 20. */
  plan?: PlanId;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ParamsSchema = z.object({
  tenant: z.unknown(),
  reportId: z.string().regex(UUID),
  year: z.number().int().min(2000).max(2100),
  months: z.number().int().min(1).max(MAX_MONTHS).default(12),
  confirmed: z.boolean().default(false),
  plan: z.enum(["free", "pro", "team"]).optional(),
});

/** Reads a run's params back (untrusted storage), or throws. */
export function parseReportParams(value: unknown): ReportParams {
  const p = ParamsSchema.parse(value);
  return { tenant: parseEnvelope(p.tenant), reportId: p.reportId.toLowerCase(), year: p.year, months: p.months, confirmed: p.confirmed, plan: p.plan };
}

/** The approval event approve_report sends. Who approved is re-checked before publishing. */
const ApprovalSchema = z.object({ approverId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/), requestId: z.string().max(200) });
export type ApprovalPayload = z.infer<typeof ApprovalSchema>;

/** The starter's answer to "confirm the size", sent by tasks/update. Who answered is re-checked in the run. */
const ConfirmationSchema = z.object({ userId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/), confirmed: z.boolean(), requestId: z.string().max(200) });
export type ConfirmationPayload = z.infer<typeof ConfirmationSchema>;

// ── The report itself ──

/** Money is summed in whole cents (integers), so adding pages never drifts. */
interface Totals {
  orders: number;
  units: number;
  cents: number;
}
/** One page's totals: by month (YYYY-MM), product and customer. Small, so a step can save it. */
export interface PagePartial {
  orders: number;
  months: Record<string, Totals>;
  products: Record<string, Totals>;
  customers: Record<string, Totals>;
}

export interface SalesReport {
  year: number;
  /** How many months the report covers, from 1 January of `year`. */
  periodMonths: number;
  totals: { orders: number; units: number; revenue: number };
  months: { month: string; orders: number; units: number; revenue: number }[];
  topProducts: { product: string; orders: number; units: number; revenue: number }[];
  topCustomers: { customer: string; orders: number; units: number; revenue: number }[];
  productsSold: number;
  customersBuying: number;
}

const add = (into: Record<string, Totals>, key: string, units: number, cents: number, newOrder: boolean) => {
  const t = (into[key] ??= { orders: 0, units: 0, cents: 0 });
  t.units += units;
  t.cents += cents;
  if (newOrder) t.orders += 1;
};

/** Reads one page of the year's orders (keyset on order_id) and totals it. A read: safe to run twice. */
export async function readOrdersPage(db: Client, orgId: string, year: number, afterOrderId: number, months = 12) {
  const ids = (
    await db.query(
      `SELECT order_id FROM orders
       WHERE org_id = $1 AND order_date >= make_date($2, 1, 1) AND order_date < make_date($2, 1, 1) + make_interval(months => $5) AND order_id > $3
       ORDER BY order_id LIMIT $4`,
      [orgId, year, afterOrderId, PAGE_ORDERS, months],
    )
  ).rows.map((r) => r.order_id as number);
  const partial: PagePartial = { orders: ids.length, months: {}, products: {}, customers: {} };
  if (ids.length === 0) return { partial, nextAfter: null };
  const { rows } = await db.query(
    `SELECT o.order_id, to_char(o.order_date, 'YYYY-MM') AS month, p.name AS product, cu.name AS customer,
            i.quantity::int AS units, round(i.quantity * i.unit_price * 100)::bigint AS cents
     FROM orders o
     JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
     JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
     JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
     WHERE o.org_id = $1 AND o.order_id = ANY($2::int[])
     ORDER BY o.order_id, p.name`,
    [orgId, ids],
  );
  const seenMonth = new Set<number>();
  const seenCustomer = new Set<number>();
  for (const r of rows as { order_id: number; month: string; product: string; customer: string; units: number; cents: string }[]) {
    const cents = Number(r.cents);
    add(partial.months, r.month, r.units, cents, !seenMonth.has(r.order_id));
    add(partial.customers, r.customer, r.units, cents, !seenCustomer.has(r.order_id));
    // One line per product per order (the primary key), so each line is one order of that product.
    add(partial.products, r.product, r.units, cents, true);
    seenMonth.add(r.order_id);
    seenCustomer.add(r.order_id);
  }
  return { partial, nextAfter: ids.length < PAGE_ORDERS ? null : ids.at(-1)! };
}

/** Adds the pages up. Pure: the same pages always give the same report. */
export function computeReport(year: number, pages: PagePartial[], periodMonths = 12): SalesReport {
  const merge = (pick: (p: PagePartial) => Record<string, Totals>) => {
    const all: Record<string, Totals> = {};
    for (const page of pages) {
      for (const [key, t] of Object.entries(pick(page))) {
        const sum = (all[key] ??= { orders: 0, units: 0, cents: 0 });
        sum.orders += t.orders;
        sum.units += t.units;
        sum.cents += t.cents;
      }
    }
    return Object.entries(all);
  };
  const money = (cents: number) => Math.round(cents) / 100;
  const ranked = (entries: [string, Totals][]) =>
    entries.sort((a, b) => b[1].cents - a[1].cents || a[0].localeCompare(b[0])).slice(0, TOP_N);
  const months = merge((p) => p.months).sort((a, b) => a[0].localeCompare(b[0]));
  const products = merge((p) => p.products);
  const customers = merge((p) => p.customers);
  const total = months.reduce((s, [, t]) => ({ orders: s.orders + t.orders, units: s.units + t.units, cents: s.cents + t.cents }), { orders: 0, units: 0, cents: 0 });
  return {
    year,
    periodMonths,
    totals: { orders: total.orders, units: total.units, revenue: money(total.cents) },
    months: months.map(([month, t]) => ({ month, orders: t.orders, units: t.units, revenue: money(t.cents) })),
    topProducts: ranked(products).map(([product, t]) => ({ product, orders: t.orders, units: t.units, revenue: money(t.cents) })),
    topCustomers: ranked(customers).map(([customer, t]) => ({ customer, orders: t.orders, units: t.units, revenue: money(t.cents) })),
    productsSold: products.length,
    customersBuying: customers.length,
  };
}

// ── Authority at run time ──

const NOT_MEMBER = "The person who started this report is no longer a member of the company, so the report was stopped.";

/**
 * The starter's tenant context NOW (membership and role from D1), or a
 * refusal. Re-checked before every step that touches data, because a run can
 * last days and the person may have been removed since it started.
 */
async function starterNow(env: Env, params: ReportParams): Promise<{ ok: true; tenant: TenantContext } | { ok: false; reason: string }> {
  const { orgId, userId, requestId } = params.tenant;
  const resolved = await resolveTenant(env.DB, { sub: userId, org_id: orgId }, requestId);
  if (!resolved.ok) return { ok: false, reason: NOT_MEMBER };
  // Step 20: the company's plan NOW. A cancellation since the report started
  // stops it at this step instead of finishing on a plan it no longer has.
  const dropped = await planDroppedReason(env, orgId, params.plan);
  return dropped ? { ok: false, reason: dropped } : { ok: true, tenant: resolved.tenant };
}

/** Only the company's route, for the run's own bookkeeping (a refusal, a failure): no membership is implied. */
async function bookkeeping<T>(env: Env, params: ReportParams, work: (db: Client) => Promise<T>): Promise<T> {
  const { orgId, userId, requestId } = params.tenant;
  const route: TenantContext = { orgId, userId, requestId, role: "member", ...(await tenantRoute(env.DB, orgId)) };
  return withTenantDb(env, route, work, { write: true });
}

/** Moves a report on only from the status it is expected to be in, so a repeated step changes nothing. */
async function setStatus(db: Client, params: ReportParams, from: ReportStatus[], set: { status: ReportStatus; step: string; reason?: string }) {
  await db.query(
    `UPDATE sales_reports SET status = $4, current_step = $5, reason = coalesce($6, reason), updated_at = now()
     WHERE org_id = $1 AND report_id = $2 AND started_by = $7 AND status = ANY($3::text[])`,
    [params.tenant.orgId, params.reportId, from, set.status, set.step, set.reason ?? null, params.tenant.userId],
  );
}

/** Stops the run as refused, with the reason, from whatever unfinished state it is in. */
async function refuse(env: Env, params: ReportParams, reason: string) {
  await bookkeeping(env, params, (db) => setStatus(db, params, ["running", "awaiting_approval"], { status: "refused", step: "stopped", reason }));
  logError("sales report refused", { orgId: params.tenant.orgId, requestId: params.tenant.requestId, reportId: params.reportId, reason });
  return { status: "refused" as const, reason };
}

/** The current row of this run's report, if it is this company's and was started by the envelope's user. */
async function findReport(db: Client, params: ReportParams) {
  const { rows } = await db.query("SELECT status FROM sales_reports WHERE org_id = $1 AND report_id = $2 AND started_by = $3", [
    params.tenant.orgId,
    params.reportId,
    params.tenant.userId,
  ]);
  return (rows[0] as { status: ReportStatus } | undefined) ?? null;
}

/** How many orders the period holds: the size the confirmation states. A read. */
export async function countOrders(db: Client, orgId: string, year: number, months: number): Promise<number> {
  const { rows } = await db.query(
    `SELECT count(*)::int AS n FROM orders
     WHERE org_id = $1 AND order_date >= make_date($2, 1, 1) AND order_date < make_date($2, 1, 1) + make_interval(months => $3)`,
    [orgId, year, months],
  );
  return (rows[0]?.n as number) ?? 0;
}

export const REMOVED_WHILE_WAITING =
  "The person who started this report was removed from the company while it waited for their confirmation, so it was cancelled. Nothing was read or published.";

/**
 * After the wait for confirmation: the answer must come from the person who
 * started the run, that person must STILL be a member (they may have been
 * removed while the run waited), and they must have said yes. Otherwise the
 * run stops with a clear reason, before reading a single order.
 */
export async function checkConfirmation(env: Env, params: ReportParams, payload: unknown) {
  const answer = ConfirmationSchema.safeParse(payload);
  if (!answer.success || answer.data.userId !== params.tenant.userId) {
    return refuse(env, params, "The confirmation didn't come from the person who started this report, so it was cancelled. Nothing was read or published.");
  }
  const starter = await starterNow(env, params);
  if (!starter.ok) return refuse(env, params, REMOVED_WHILE_WAITING);
  if (!answer.data.confirmed) {
    return refuse(env, params, "You declined to build a report this size, so it was cancelled. Nothing was read or published.");
  }
  await withTenantDb(env, starter.tenant, (db) => setStatus(db, params, ["running"], { status: "running", step: "reading orders" }), { write: true });
  return { status: "running" as const };
}

/**
 * The last step: re-checks in D1, right before publishing, that the approver
 * is STILL an admin of the company and the starter is STILL a member. If
 * either has lost the right, the report is refused and not published.
 */
export async function publishReport(env: Env, params: ReportParams, payload: unknown) {
  const approval = ApprovalSchema.safeParse(payload);
  if (!approval.success) return refuse(env, params, "The approval wasn't valid, so the report was not published.");
  const { orgId, requestId } = params.tenant;
  const approver = await resolveTenant(env.DB, { sub: approval.data.approverId, org_id: orgId }, requestId);
  const starter = await starterNow(env, params);
  const reason = !approver.ok
    ? "The admin who approved this report is no longer a member of the company, so it was not published."
    : approver.tenant.role !== "admin"
      ? "The person who approved this report is no longer a company admin, so it was not published."
      : !starter.ok
        ? "The person who started this report is no longer a member of the company, so it was not published."
        : null;
  if (reason || !starter.ok) return refuse(env, params, reason ?? NOT_MEMBER);
  return withTenantDb(
    env,
    starter.tenant,
    async (db) => {
      const { rows } = await db.query(
        `UPDATE sales_reports SET status = 'published', current_step = 'published', approved_by = $3, published_at = now(), updated_at = now()
         WHERE org_id = $1 AND report_id = $2 AND status = 'awaiting_approval' RETURNING status`,
        [orgId, params.reportId, approval.data.approverId],
      );
      // Already published by an earlier attempt of this same step: the same answer.
      const status = (rows[0]?.status ?? (await findReport(db, params))?.status ?? "failed") as ReportStatus;
      return { status, approvedBy: approval.data.approverId };
    },
    { write: true },
  );
}

/** Why a run failed, in words the model can act on. The raw error goes to the log only. */
const failureReason = (step: string) =>
  `The step "${step}" kept failing after its retries (most likely the database didn't answer). Nothing was published. Start a new report with start_sales_report.`;

// ── The Workflow ──

export type ReportOutcome = { status: ReportStatus; reason?: string; approvedBy?: string };

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep): Promise<ReportOutcome> {
    // Untrusted storage: a forged or broken run throws here and does nothing.
    const params = parseReportParams(event.payload);
    const env = this.env;
    let current = "check the starter";
    try {
      // 1. The starter must still be a member. Marks the run as started.
      const start = await step.do("check the starter", DB_STEP, async () => {
        const starter = await starterNow(env, params);
        if (!starter.ok) return refuse(env, params, starter.reason);
        // The run must belong to a report this user started in this company:
        // a forged envelope (another company, another user) finds none and stops.
        const found = await withTenantDb(env, starter.tenant, async (db) => {
          const head = await findReport(db, params);
          if (head?.status === "running") await setStatus(db, params, ["running"], { status: "running", step: "reading orders" });
          return head;
        }, { write: true });
        if (!found) return { status: "failed" as const, reason: "No such report for this company and user." };
        return { status: found.status };
      });
      if (start.status !== "running") return start;

      // 1b. (Step 14) A report longer than a year waits for the starter to
      //     confirm the size: the task shows input_required with a form,
      //     and tasks/update sends the answer as an event.
      const months = params.months ?? 12;
      if (months > CONFIRM_OVER_MONTHS && !params.confirmed) {
        current = "ask for confirmation";
        const asked = await step.do(current, DB_STEP, async () => {
          const starter = await starterNow(env, params);
          if (!starter.ok) return refuse(env, params, starter.reason);
          return withTenantDb(
            env,
            starter.tenant,
            async (db) => {
              const orders = await countOrders(db, params.tenant.orgId, params.year, months);
              await setStatus(db, params, ["running"], { status: "running", step: `${WAITING_FOR_CONFIRMATION} (${months} months, ${orders} orders)` });
              return { status: "running" as const, orders };
            },
            { write: true },
          );
        });
        if (asked.status !== "running") return asked;
        current = "wait for confirmation";
        let answer: { payload: unknown };
        try {
          answer = await step.waitForEvent<ConfirmationPayload>(current, { type: CONFIRM_EVENT, timeout: CONFIRM_TIMEOUT });
        } catch {
          return await step.do("confirmation timed out", DB_STEP, () =>
            bookkeeping(env, params, async (db) => {
              const reason = `Nobody confirmed the report's size within ${CONFIRM_TIMEOUT}, so it was cancelled. Nothing was read or published.`;
              await setStatus(db, params, ["running"], { status: "expired", step: "expired", reason });
              return { status: "expired" as const, reason };
            }),
          );
        }
        current = "check the confirmation";
        const checked = await step.do(current, DB_STEP, () => checkConfirmation(env, params, answer.payload));
        if (checked.status !== "running") return checked;
      }

      // 2. A year of orders, one page per step. A finished page is never read again.
      const pages: PagePartial[] = [];
      let after = 0;
      for (let n = 1; ; n++) {
        if (n > MAX_PAGES) {
          return await step.do("too many orders", DB_STEP, () =>
            bookkeeping(env, params, async (db) => {
              const reason = `The year has more than ${MAX_PAGES * PAGE_ORDERS} orders, too many for one report. Nothing was published.`;
              await setStatus(db, params, ["running"], { status: "failed", step: "reading orders", reason });
              return { status: "failed" as const, reason };
            }),
          );
        }
        current = `read orders page ${n}`;
        const page = await step.do(current, DB_STEP, async () => {
          const starter = await starterNow(env, params);
          if (!starter.ok) return { refused: await refuse(env, params, starter.reason) };
          return withTenantDb(
            env,
            starter.tenant,
            async (db) => {
              const result = await readOrdersPage(db, params.tenant.orgId, params.year, after, months);
              // Progress for get_report_status; idempotent (greatest).
              await db.query(
                `UPDATE sales_reports SET current_step = $3, pages_read = greatest(pages_read, $4), updated_at = now()
                 WHERE org_id = $1 AND report_id = $2 AND status = 'running'`,
                [params.tenant.orgId, params.reportId, `reading orders (page ${n})`, n],
              );
              return result;
            },
            { write: true },
          );
        });
        if ("refused" in page) return page.refused;
        pages.push(page.partial);
        if (page.nextAfter === null) break;
        after = page.nextAfter;
      }

      // 3. Pure arithmetic on saved pages: the same pages, the same report.
      current = "compute the summaries";
      const report = await step.do(current, async () => computeReport(params.year, pages, months));

      // 4. Save it, keyed by the run, only while it is still running.
      current = "save the report";
      const saved = await step.do(current, DB_STEP, async () => {
        const starter = await starterNow(env, params);
        if (!starter.ok) return refuse(env, params, starter.reason);
        await withTenantDb(
          env,
          starter.tenant,
          (db) =>
            db.query(
              `UPDATE sales_reports SET report = $3, status = 'awaiting_approval', current_step = 'waiting for approval', updated_at = now()
               WHERE org_id = $1 AND report_id = $2 AND status = 'running'`,
              [params.tenant.orgId, params.reportId, JSON.stringify(report)],
            ),
          { write: true },
        );
        return { status: "awaiting_approval" as const };
      });
      if (saved.status === "refused") return saved;

      // 5. Wait for an admin. The instance sleeps (no CPU, no cost) until
      //    approve_report sends the event, or the timeout passes.
      current = "wait for approval";
      let approval: { payload: unknown };
      try {
        approval = await step.waitForEvent<Record<string, string>>(current, { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT });
      } catch {
        return await step.do("expire the report", DB_STEP, () =>
          bookkeeping(env, params, async (db) => {
            const reason = `Nobody approved it within ${APPROVAL_TIMEOUT}, so it was not published. Start a new report if it is still needed.`;
            await setStatus(db, params, ["awaiting_approval"], { status: "expired", step: "expired", reason });
            return { status: "expired" as const, reason };
          }),
        );
      }

      // 6. Right before publishing: is the approver still an admin, and the starter still a member?
      current = "check authority and publish";
      return await step.do(current, DB_STEP, () => publishReport(env, params, approval.payload));
    } catch (error) {
      // A step ran out of retries. Record it for get_report_status, then fail the run.
      logError("sales report failed", {
        orgId: params.tenant.orgId,
        requestId: params.tenant.requestId,
        reportId: params.reportId,
        step: current,
        error: error instanceof Error ? error.message : String(error),
      });
      const reason = failureReason(current);
      await step.do("record the failure", DB_STEP, () =>
        bookkeeping(env, params, (db) => setStatus(db, params, ["running", "awaiting_approval"], { status: "failed", step: current, reason })),
      );
      throw error;
    }
  }
}

// ── The tools' side ──

/** start_sales_report: records the report, then starts its run. Answers at once. */
export async function startReport(env: Env, tenant: TenantContext, year: number, months = 12, confirmed = false, plan?: PlanId) {
  const reportId = crypto.randomUUID();
  await withTenantDb(
    env,
    tenant,
    (db) => db.query("INSERT INTO sales_reports (org_id, report_id, started_by, year) VALUES ($1, $2, $3, $4)", [tenant.orgId, reportId, tenant.userId, year]),
    { write: true },
  );
  const params: ReportParams = { tenant: tenantEnvelope(tenant), reportId, year, months, confirmed, ...(plan ? { plan } : {}) };
  try {
    await withSpan("workflow.create sales-report", { "workflow.binding": "SALES_REPORT", "workflow.instance": reportId, "tenant.org_id": tenant.orgId }, () => env.SALES_REPORT.create({ id: reportId, params }));
  } catch (error) {
    logError("sales report could not start", { orgId: tenant.orgId, requestId: tenant.requestId, reportId, error: error instanceof Error ? error.message : String(error) });
    await withTenantDb(
      env,
      tenant,
      (db) => setStatus(db, params, ["running"], { status: "failed", step: "starting", reason: "The report couldn't be started (Workflows didn't answer). Try start_sales_report again." }),
      { write: true },
    );
    return { reportId, started: false as const };
  }
  return { reportId, started: true as const };
}

/** One report of this company: by ID, or the caller's latest. Null if there is none. */
export async function reportStatus(db: Client, orgId: string, userId: string, reportId?: string) {
  const { rows } = await db.query(
    `SELECT report_id, started_by, year, status, current_step, pages_read, report, approved_by, reason,
            to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS started_at,
            to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at,
            to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS published_at
     FROM sales_reports
     WHERE org_id = $1 AND ($3::uuid IS NOT NULL OR started_by = $2) AND ($3::uuid IS NULL OR report_id = $3::uuid)
     ORDER BY created_at DESC LIMIT 1`,
    [orgId, userId, reportId ?? null],
  );
  const r = rows[0] as
    | {
        report_id: string;
        started_by: string;
        year: number;
        status: ReportStatus;
        current_step: string;
        pages_read: number;
        report: SalesReport | null;
        approved_by: string | null;
        reason: string | null;
        started_at: string;
        updated_at: string;
        published_at: string | null;
      }
    | undefined;
  if (!r) return null;
  return {
    reportId: r.report_id,
    year: r.year,
    status: r.status,
    finished: !["running", "awaiting_approval"].includes(r.status),
    currentStep: r.current_step,
    pagesRead: r.pages_read,
    startedByYou: r.started_by === userId,
    approvedByYou: r.approved_by === null ? null : r.approved_by === userId,
    reason: r.reason,
    startedAt: r.started_at,
    updatedAt: r.updated_at,
    publishedAt: r.published_at,
    // The finished summary only: never the pages the run read.
    report: r.report,
  };
}

export type ReportView = NonNullable<Awaited<ReturnType<typeof reportStatus>>>;

/** What to do next, by status: the last line of every answer about a report. */
const NEXT: Record<ReportStatus, string> = {
  running: "Check again in a few seconds.",
  awaiting_approval: "Ask a company admin to approve it with approve_report and this report ID.",
  published: "The report is published.",
  refused: "Nothing was published. Start a new report if it is still needed.",
  expired: "Nothing was published. Start a new report.",
  failed: "Nothing was published. Start a new report.",
};

/** The report as text for the model: status, why, the summary once computed, what to do next. */
export function reportText(status: ReportView): string {
  const r = status.report;
  const period = r && r.periodMonths !== 12 ? ` (${r.periodMonths} months from January)` : "";
  return [
    `Sales report ${status.reportId} for ${status.year}${period}: ${status.status.replace("_", " ")} (step: ${status.currentStep}; ${status.pagesRead} page(s) of orders read).`,
    ...(status.reason ? [`Why: ${status.reason}`] : []),
    ...(r
      ? [
          `Totals: ${r.totals.orders} orders, ${r.totals.units} units, revenue ${r.totals.revenue}.`,
          `By month: ${r.months.map((m) => `${m.month} ${m.revenue}`).join(", ") || "no orders"}.`,
          `Top products: ${r.topProducts.slice(0, 5).map((p) => `${p.product} (${p.revenue})`).join(", ") || "none"}.`,
          `Top customers: ${r.topCustomers.slice(0, 5).map((c) => `${c.customer} (${c.revenue})`).join(", ") || "none"}.`,
        ]
      : []),
    NEXT[status.status],
  ].join("\n");
}

/** Sends the starter's answer to a run waiting for confirmation. Only tasks/update calls it, after its own checks. */
export async function sendConfirmation(env: Env, reportId: string, payload: ConfirmationPayload) {
  await (await env.SALES_REPORT.get(reportId)).sendEvent({ type: CONFIRM_EVENT, payload });
}

export const CANCELLED_BY_USER = "Cancelled before it finished, so nothing more was read and nothing was published.";

/**
 * Cancels a report that is still being built: terminates its Workflow run
 * (so no later step can publish anything), then records why. The row moves
 * only from 'running', so cancelling twice changes nothing.
 */
export async function cancelReport(env: Env, tenant: TenantContext, reportId: string) {
  try {
    await (await env.SALES_REPORT.get(reportId)).terminate();
  } catch (error) {
    // Already finished or gone: the status update below still records the cancel.
    logError("terminate failed", { orgId: tenant.orgId, requestId: tenant.requestId, reportId, error: error instanceof Error ? error.message : String(error) });
  }
  await withTenantDb(
    env,
    tenant,
    (db) =>
      db.query(
        `UPDATE sales_reports SET status = 'refused', current_step = 'cancelled', reason = $3, updated_at = now()
         WHERE org_id = $1 AND report_id = $2 AND status = 'running'`,
        [tenant.orgId, reportId, CANCELLED_BY_USER],
      ),
    { write: true },
  );
}

/** Sends the approval event to a run. Only approve_report calls it, after its own checks. */
export async function sendApproval(env: Env, reportId: string, payload: ApprovalPayload) {
  await (await env.SALES_REPORT.get(reportId)).sendEvent({ type: APPROVAL_EVENT, payload });
}

/** The Workflow's own view of the run (queued, running, waiting, complete, errored…), or null. */
export async function runState(env: Env, reportId: string): Promise<string | null> {
  try {
    return (await (await env.SALES_REPORT.get(reportId)).status()).status;
  } catch {
    return null;
  }
}
