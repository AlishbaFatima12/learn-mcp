import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import type { Client } from "pg";
import { withTenantDb } from "./db";
import { DELIVERY_OVERDUE, PO_APPROVED, publishEvent } from "./events";
import { withSpan } from "./observability";
import { logError, logInfo } from "./security";
import { type TenantContext, type TenantEnvelope, parseEnvelope, resolveTenant, tenantRoute } from "./tenant";

/**
 * The purchase-order approval Workflow (the "multi-step job with waiting"
 * extra; practice question 13). One run per purchase order:
 *
 *   check the order                → still pending, the person who raised it still a member
 *   approve (automatically)        → when the total is under the company's approval threshold
 *   or wait for a manager          → step.waitForEvent, up to 7 days, no CPU used
 *   check the approver, record it  → the approver must STILL be a manager right now
 *   send to the supplier           → status "sent", expected date from the supplier's lead time,
 *                                    po.approved event
 *   wait for the delivery          → step.waitForEvent until the expected date, then a day at a time
 *   remind while it is late        → po.delivery_overdue to the company's managers, once a day,
 *                                    up to MAX_REMINDERS
 *   delivered                      → confirm_delivery booked the stock and sent the event: done
 *
 * Every step re-reads the order from Neon and acts only on the status it
 * expects (UPDATE … WHERE status = …), so a repeated step changes nothing and
 * a cancelled order stops the run at its next step. Every step that acts for
 * a person re-checks that person's membership and role in D1 first
 * (AGENTS.md: authority at run time).
 */
export const APPROVAL_EVENT = "po-approval";
export const DELIVERY_EVENT = "po-delivery";
export const APPROVAL_TIMEOUT = "7 days";
export const REMINDER_EVERY_MS = 24 * 60 * 60 * 1000;
export const MAX_REMINDERS = 14;
/** A wrong or stale approval is ignored and the run waits again, at most this many times. */
const MAX_APPROVAL_TRIES = 5;

const DB_STEP = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "1 minute" } as const;

export interface PoParams {
  tenant: TenantEnvelope;
  poNumber: string;
}

export interface ApprovalPayload {
  approverId: string;
  decision: "approve" | "reject";
  note?: string;
  requestId: string;
}

export type PoOutcome = { status: string; reason?: string };

export function parsePoParams(value: unknown): PoParams {
  const v = value as Partial<PoParams> | null;
  const tenant = parseEnvelope(v?.tenant);
  if (typeof v?.poNumber !== "string" || !/^PO-\d{4,9}$/.test(v.poNumber)) throw new Error("Not a purchase order run");
  return { tenant, poNumber: v.poNumber };
}

/** The run's instance ID: one run per order per company (Workflow instance IDs are unique). */
export function poRunId(orgId: string, poNumber: string): string {
  return `po-${orgId}-${poNumber}`.slice(0, 100);
}

/** A person's CURRENT tenant context in this company, or null if they are no longer a member. */
async function personNow(env: Env, orgId: string, userId: string, requestId: string): Promise<TenantContext | null> {
  const who = await resolveTenant(env.DB, { sub: userId, org_id: orgId }, requestId);
  return who.ok ? who.tenant : null;
}

/** Bookkeeping that must happen even if the starter has left: the company's route, no person's authority. */
async function asCompany<T>(env: Env, params: PoParams, work: (db: Client) => Promise<T>): Promise<T> {
  const route = await tenantRoute(env.DB, params.tenant.orgId);
  const context: TenantContext = { ...params.tenant, role: "staff", ...route };
  return withTenantDb(env, context, work, { write: true });
}

interface OrderHead {
  status: string;
  approvalRequired: boolean;
  supplier: string;
  leadTimeDays: number;
  total: number;
  expectedOn: string | null;
  remindersSent: number;
}

async function readOrder(db: Client, params: PoParams): Promise<OrderHead | null> {
  const { rows } = await db.query(
    `SELECT o.status, o.approval_required AS "approvalRequired", s.name AS supplier, s.lead_time_days AS "leadTimeDays",
            o.expected_on::text AS "expectedOn", o.reminders_sent AS "remindersSent",
            (SELECT coalesce(round(sum(l.quantity * l.unit_cost), 2), 0)::float8 FROM purchase_order_lines l
              WHERE l.org_id = o.org_id AND l.po_id = o.po_id) AS total
       FROM purchase_orders o JOIN suppliers s ON s.org_id = o.org_id AND s.supplier_id = o.supplier_id
      WHERE o.org_id = $1 AND o.po_number = $2`,
    [params.tenant.orgId, params.poNumber],
  );
  return (rows[0] as OrderHead | undefined) ?? null;
}

/** Moves the order on only from the given statuses; returns how many rows changed (a step's result must be plain data). */
async function setStatus(db: Client, params: PoParams, from: string[], sql: string, values: unknown[] = []): Promise<number> {
  const result = await db.query(`UPDATE purchase_orders SET ${sql} WHERE org_id = $1 AND po_number = $2 AND status = ANY($3::text[])`, [params.tenant.orgId, params.poNumber, from, ...values]);
  return result.rowCount ?? 0;
}

export class PurchaseOrderWorkflow extends WorkflowEntrypoint<Env, PoParams> {
  async run(event: Readonly<WorkflowEvent<PoParams>>, step: WorkflowStep): Promise<PoOutcome> {
    // Untrusted storage: a forged or broken run throws here and does nothing.
    const params = parsePoParams(event.payload);
    const env = this.env;
    const { orgId, userId, requestId } = params.tenant;
    let current = "check the order";
    try {
      // 1. The order must exist in THIS company and still be pending; the person who raised it must still be a member.
      const start = await step.do(current, DB_STEP, async () => {
        const starter = await personNow(env, orgId, userId, requestId);
        if (!starter) {
          return asCompany(env, params, async (db) => {
            const reason = "The person who raised it is no longer a member of the company, so it was cancelled.";
            await setStatus(db, params, ["pending_approval"], "status = 'cancelled', decision_note = $4", [reason]);
            return { status: "cancelled", reason, approvalRequired: false };
          });
        }
        const head = await withTenantDb(env, starter, (db) => readOrder(db, params));
        if (!head) return { status: "failed", reason: "No such purchase order in this company.", approvalRequired: false };
        return { status: head.status, approvalRequired: head.approvalRequired };
      });
      if (start.status !== "pending_approval") return { status: start.status, reason: "reason" in start ? start.reason : undefined };

      // 2. Approval: automatic under the threshold, else a manager's decision.
      if (!start.approvalRequired) {
        current = "approve automatically";
        await step.do(current, DB_STEP, () =>
          asCompany(env, params, (db) => setStatus(db, params, ["pending_approval"], "status = 'approved', decided_by = 'automatic', decided_at = now()")),
        );
      } else {
        let decided: PoOutcome | null = null;
        for (let n = 1; n <= MAX_APPROVAL_TRIES && !decided; n++) {
          current = n === 1 ? "wait for a manager" : `wait for a manager (${n})`;
          let answer: { payload: unknown };
          try {
            answer = await step.waitForEvent<ApprovalPayload>(current, { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT });
          } catch {
            return await step.do("expire the order", DB_STEP, () =>
              asCompany(env, params, async (db) => {
                const reason = `No manager approved it within ${APPROVAL_TIMEOUT}, so it expired. Raise it again if it is still needed.`;
                await setStatus(db, params, ["pending_approval"], "status = 'expired', decision_note = $4", [reason]);
                return { status: "expired", reason };
              }),
            );
          }
          current = n === 1 ? "check the approver and record the decision" : `check the approver and record the decision (${n})`;
          const result = await step.do(current, DB_STEP, async (): Promise<PoOutcome | { status: "ignored" }> => {
            const p = answer.payload as Partial<ApprovalPayload> | null;
            if (!p || typeof p.approverId !== "string" || (p.decision !== "approve" && p.decision !== "reject")) return { status: "ignored" };
            // Authority NOW, not when the button was pressed: still a member, still a manager.
            const approver = await personNow(env, orgId, p.approverId, typeof p.requestId === "string" ? p.requestId : requestId);
            if (!approver || approver.role !== "manager") {
              logInfo("purchase order approval ignored: approver is not a manager now", { orgId, requestId, poNumber: params.poNumber });
              return { status: "ignored" };
            }
            const note = typeof p.note === "string" ? p.note.slice(0, 300) : null;
            const next = p.decision === "approve" ? "approved" : "rejected";
            const rowCount = await withTenantDb(
              env,
              approver,
              (db) => setStatus(db, params, ["pending_approval"], "status = $4, decided_by = $5, decided_at = now(), decision_note = $6", [next, approver.userId, note]),
              { write: true },
            );
            if (!rowCount) {
              // Cancelled (or already decided) meanwhile: stop.
              const head = await withTenantDb(env, approver, (db) => readOrder(db, params));
              return { status: head?.status ?? "failed" };
            }
            return { status: next };
          });
          if (result.status !== "ignored") decided = result;
        }
        if (!decided) return { status: "pending_approval", reason: "Too many approvals from people who aren't managers; the order is still pending." };
        if (decided.status !== "approved") return decided;
      }

      // 3. Send to the supplier: status "sent" and the expected date, then po.approved.
      current = "send to the supplier";
      const sent = await step.do(current, DB_STEP, () =>
        asCompany(env, params, async (db) => {
          await setStatus(db, params, ["approved"], "status = 'sent', sent_at = now(), expected_on = current_date + (SELECT lead_time_days FROM suppliers s JOIN purchase_orders o ON o.org_id = s.org_id AND o.supplier_id = s.supplier_id WHERE o.org_id = $1 AND o.po_number = $2)");
          const head = await readOrder(db, params);
          if (head?.status !== "sent") return { status: head?.status ?? "failed" };
          const { rows } = await db.query(`SELECT decided_by AS "decidedBy" FROM purchase_orders WHERE org_id = $1 AND po_number = $2`, [orgId, params.poNumber]);
          return { status: "sent", supplier: head.supplier, total: head.total, expectedOn: head.expectedOn!, automatic: rows[0]?.decidedBy === "automatic" };
        }),
      );
      if (sent.status !== "sent" || !("expectedOn" in sent)) return { status: sent.status };
      // Narrowed above; the closures below need it as a plain constant.
      const order = sent as { supplier: string; total: number; expectedOn: string; automatic: boolean };
      current = "announce the approval";
      await step.do(current, DB_STEP, () =>
        publishEvent(env, params.tenant, `evt_approved_${params.poNumber}`, PO_APPROVED, { poNumber: params.poNumber, supplier: order.supplier, total: order.total, approvedBy: order.automatic ? "automatic" : "manager" }),
      );

      // 4. Wait for the delivery: until the end of the expected day, then a day at a time, reminding managers.
      for (let reminder = 0; reminder <= MAX_REMINDERS; reminder++) {
        current = reminder === 0 ? "wait for the delivery" : `wait for the delivery (after reminder ${reminder})`;
        const until = reminder === 0 ? Math.max(60_000, Date.parse(`${order.expectedOn}T23:59:59Z`) - Date.now()) : REMINDER_EVERY_MS;
        try {
          await step.waitForEvent(current, { type: DELIVERY_EVENT, timeout: until });
          // confirm_delivery booked the stock (in one transaction) and sent delivery.received.
          return { status: "received" };
        } catch {
          // Timed out: the delivery is late.
        }
        if (reminder === MAX_REMINDERS) break;
        current = `reminder ${reminder + 1}`;
        const n = reminder + 1;
        const late = await step.do(current, DB_STEP, () =>
          asCompany(env, params, async (db) => {
            const head = await readOrder(db, params);
            if (head?.status !== "sent") return { status: head?.status ?? "failed" };
            await setStatus(db, params, ["sent"], "reminders_sent = greatest(reminders_sent, $4), last_reminder_at = now()", [n]);
            return { status: "sent" };
          }),
        );
        if (late.status !== "sent") return { status: late.status };
        await step.do(`announce reminder ${n}`, DB_STEP, () =>
          publishEvent(env, params.tenant, `evt_overdue_${params.poNumber}_${n}`, DELIVERY_OVERDUE, { poNumber: params.poNumber, supplier: order.supplier, expectedOn: order.expectedOn, reminder: n }),
        );
      }
      return { status: "sent", reason: `Still not delivered after ${MAX_REMINDERS} reminders; the order stays open until someone confirms the delivery or cancels it.` };
    } catch (error) {
      logError("purchase order workflow failed", { orgId, requestId, poNumber: params.poNumber, step: current, error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }
}

// ── Used by the tools ──

/** Starts the run for a new order and records its ID on the order. Returns false if Workflows didn't answer (the order stays pending). */
export async function startPoRun(env: Env, tenant: TenantContext, poNumber: string): Promise<boolean> {
  const id = poRunId(tenant.orgId, poNumber);
  try {
    await withSpan("workflow.create po-approval", { "workflow.binding": "PO_APPROVAL", "workflow.instance": id, "tenant.org_id": tenant.orgId }, () =>
      env.PO_APPROVAL.create({ id, params: { tenant: { orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId }, poNumber } }),
    );
  } catch (error) {
    logError("purchase order run not started", { orgId: tenant.orgId, requestId: tenant.requestId, poNumber, error: error instanceof Error ? error.message : String(error) });
    return false;
  }
  await withTenantDb(env, tenant, (db) => db.query("UPDATE purchase_orders SET workflow_id = $3 WHERE org_id = $1 AND po_number = $2", [tenant.orgId, poNumber, id]), { write: true });
  return true;
}

export async function sendApproval(env: Env, workflowId: string, payload: ApprovalPayload): Promise<void> {
  const instance = await env.PO_APPROVAL.get(workflowId);
  await instance.sendEvent({ type: APPROVAL_EVENT, payload });
}

export async function sendDelivery(env: Env, workflowId: string, receivedBy: string): Promise<void> {
  const instance = await env.PO_APPROVAL.get(workflowId);
  await instance.sendEvent({ type: DELIVERY_EVENT, payload: { receivedBy } });
}

/** Stops a cancelled order's run. Best effort: every step also re-reads the status and stops on "cancelled". */
export async function stopRun(env: Env, workflowId: string): Promise<void> {
  try {
    const instance = await env.PO_APPROVAL.get(workflowId);
    await instance.terminate();
  } catch {
    // Already finished or never started: nothing to stop.
  }
}
