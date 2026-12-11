import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { EventMessage } from "../src/events";
import { type PoParams, sendApproval } from "../src/po-workflow";
import { callConfirmed, callTool } from "./helpers";
import { addStaff, asOwner, freshOrgId, makeCompany, onHand } from "./tenants";
import { createRun, raiseOrder } from "./workflow";

// The Workflows extra: one durable run per purchase order. It approves
// automatically under the company's threshold or waits (up to 7 days) for a
// manager, re-checks the approver's role at the moment it acts, marks the
// order sent with an expected date, then waits for the delivery and reminds
// managers once a day while it is late. Cloudflare's Vitest plugin runs the
// real Workflow engine; introspectors force timeouts and watch steps.

const sent: EventMessage[] = [];
beforeAll(() => {
  vi.spyOn(env.EVENTS, "send").mockImplementation(async (body: unknown) => {
    sent.push(structuredClone(body) as EventMessage);
    return undefined as unknown as QueueSendResponse;
  });
});
afterAll(() => vi.restoreAllMocks());

type Company = Awaited<ReturnType<typeof makeCompany>>;

async function companyWithStaff(label: string) {
  const company = await makeCompany(freshOrgId(label));
  const staff = await addStaff(company.orgId);
  return { company, staff };
}

const row = (company: Company, poNumber: string) =>
  asOwner(async (db) =>
    (
      await db.query(
        `SELECT status, decided_by, decision_note, expected_on::text AS expected_on, (expected_on - current_date) AS days_out,
                reminders_sent, workflow_id FROM purchase_orders WHERE org_id = $1 AND po_number = $2`,
        [company.orgId, poNumber],
      )
    ).rows[0],
  );

const setRole = (company: Company, userId: string, role: "admin" | "member") =>
  env.DB.prepare("UPDATE member SET role = ? WHERE organizationId = ? AND userId = ?").bind(role, company.orgId, userId).run();

// Every company here numbers its first order PO-1002, so events are matched by company AND order.
const eventsFor = (company: Company, poNumber: string) =>
  sent.filter((m) => m.tenant.orgId === company.orgId && JSON.stringify(m.event.data).includes(`"${poNumber}"`)).map((m) => m.event.eventId);
const sentEvent = (company: Company, eventId: string) => sent.find((m) => m.tenant.orgId === company.orgId && m.event.eventId === eventId);

const ORDER = (company: Company) => ({ supplier: company.supplier, lines: [{ sku: "TI-200", quantity: 4 }] }); // 4 × 1000 = 4000

describe("approval", () => {
  it("waits for a manager; staff can't approve; the manager's approval sends it with an expected date and po.approved", async () => {
    const { company, staff } = await companyWithStaff("wf-approve");
    const run = await raiseOrder(staff.token, ORDER(company));
    try {
      expect(run.result.structuredContent).toMatchObject({ status: "pending_approval", approvalRequired: true, started: true });
      expect(await run.instance.waitForStepResult({ name: "check the order" })).toEqual({ status: "pending_approval", approvalRequired: true });
      expect((await row(company, run.poNumber)).workflow_id).toBe(`po-${company.orgId}-${run.poNumber}`);

      const byStaff = await callConfirmed(staff.token, "decide_purchase_order", { po_number: run.poNumber, decision: "approve" });
      expect(byStaff.content[0].text).toMatch(/^Forbidden \(403\)/);
      const approved = await callConfirmed(company.token, "decide_purchase_order", { po_number: run.poNumber, decision: "approve", note: "ok for the season" });
      expect(approved.structuredContent).toEqual({ poNumber: run.poNumber, decision: "approve", sent: true });

      expect(await run.instance.waitForStepResult({ name: "check the approver and record the decision" })).toEqual({ status: "approved" });
      expect(await run.instance.waitForStepResult({ name: "send to the supplier" })).toMatchObject({ status: "sent", total: 4000, automatic: false });
      await run.instance.waitForStepResult({ name: "announce the approval" });
      // Lead time 3 days: expected three days from today.
      expect(await row(company, run.poNumber)).toMatchObject({ status: "sent", decided_by: company.managerUserId, decision_note: "ok for the season", days_out: 3 });
      expect(eventsFor(company, run.poNumber)).toEqual([`evt_approved_${run.poNumber}`]);

      // Approving again: it isn't waiting any more.
      const again = await callConfirmed(company.token, "decide_purchase_order", { po_number: run.poNumber, decision: "approve" });
      expect(again.content[0].text).toMatch(/is sent, not waiting for approval/);

      // The delivery ends the run.
      await callTool(staff.token, "confirm_delivery", { po_number: run.poNumber });
      await run.instance.waitForStatus("complete");
      expect(await run.instance.getOutput()).toEqual({ status: "received" });
      expect(await onHand(company.orgId, "TI-200")).toBe(5);
    } finally {
      await run.dispose();
    }
  });

  it("under the company's threshold it is approved and sent automatically", async () => {
    const { company, staff } = await companyWithStaff("wf-auto");
    await asOwner((db) => db.query("UPDATE company_settings SET approval_threshold = 10000 WHERE org_id = $1", [company.orgId]));
    const run = await raiseOrder(staff.token, ORDER(company));
    try {
      expect(run.result.structuredContent).toMatchObject({ approvalRequired: false });
      expect(run.result.content[0].text).toMatch(/under the approval threshold/);
      expect(await run.instance.waitForStepResult({ name: "send to the supplier" })).toMatchObject({ status: "sent", automatic: true });
      await run.instance.waitForStepResult({ name: "announce the approval" });
      expect(await row(company, run.poNumber)).toMatchObject({ status: "sent", decided_by: "automatic" });
      const approvedEvent = sentEvent(company, `evt_approved_${run.poNumber}`);
      expect(approvedEvent?.event.data).toEqual({ poNumber: run.poNumber, supplier: company.supplier, total: 4000, approvedBy: "automatic" });
      expect(approvedEvent?.tenant).toEqual({ orgId: company.orgId, userId: staff.userId, requestId: expect.any(String) });
    } finally {
      await run.dispose();
    }
  });

  it("a rejection ends the run with the order rejected and nothing sent", async () => {
    const { company, staff } = await companyWithStaff("wf-reject");
    const run = await raiseOrder(staff.token, ORDER(company));
    try {
      await run.instance.waitForStepResult({ name: "check the order" });
      await callConfirmed(company.token, "decide_purchase_order", { po_number: run.poNumber, decision: "reject", note: "too expensive" });
      await run.instance.waitForStatus("complete");
      expect(await run.instance.getOutput()).toEqual({ status: "rejected" });
      expect(await row(company, run.poNumber)).toMatchObject({ status: "rejected", decision_note: "too expensive", expected_on: null });
      expect(eventsFor(company, run.poNumber)).toEqual([]);
    } finally {
      await run.dispose();
    }
  });

  it("nobody decides in 7 days: the order expires", async () => {
    const { company, staff } = await companyWithStaff("wf-expire");
    const run = await raiseOrder(staff.token, ORDER(company), async (m) => {
      await m.forceEventTimeout({ name: "wait for a manager" });
    });
    try {
      await run.instance.waitForStatus("complete");
      expect(await run.instance.getOutput()).toMatchObject({ status: "expired" });
      expect(await row(company, run.poNumber)).toMatchObject({ status: "expired", decision_note: expect.stringMatching(/within 7 days/) });
    } finally {
      await run.dispose();
    }
  });
});

describe("authority at run time", () => {
  it("an approval from someone demoted after pressing the button is ignored; a real manager's still works", async () => {
    const { company, staff } = await companyWithStaff("wf-demoted");
    const run = await raiseOrder(staff.token, ORDER(company));
    try {
      await run.instance.waitForStepResult({ name: "check the order" });
      const workflowId = (await row(company, run.poNumber)).workflow_id as string;
      // A manager's approval, sent while they were a manager, arrives after they were demoted.
      const former = await addStaff(company.orgId, "former-manager");
      await sendApproval(env, workflowId, { approverId: former.userId, decision: "approve", requestId: "late" });
      expect(await run.instance.waitForStepResult({ name: "check the approver and record the decision" })).toEqual({ status: "ignored" });
      expect((await row(company, run.poNumber)).status).toBe("pending_approval");

      await callConfirmed(company.token, "decide_purchase_order", { po_number: run.poNumber, decision: "approve" });
      expect(await run.instance.waitForStepResult({ name: "check the approver and record the decision (2)" })).toEqual({ status: "approved" });
      expect(await run.instance.waitForStepResult({ name: "send to the supplier" })).toMatchObject({ status: "sent" });
    } finally {
      await run.dispose();
    }
  });

  it("a manager demoted between the tool call and the run's check: the approval is ignored", async () => {
    const { company, staff } = await companyWithStaff("wf-demote-mid");
    const run = await raiseOrder(staff.token, ORDER(company), async (m) => {
      // The check's first attempt fails, so its retry runs after the demotion below.
      await m.mockStepError({ name: "check the approver and record the decision" }, new Error("Neon timeout"), 1);
    });
    try {
      await run.instance.waitForStepResult({ name: "check the order" });
      await callConfirmed(company.token, "decide_purchase_order", { po_number: run.poNumber, decision: "approve" });
      await setRole(company, company.managerUserId, "member");
      expect(await run.instance.waitForStepResult({ name: "check the approver and record the decision" })).toEqual({ status: "ignored" });
      expect((await row(company, run.poNumber)).status).toBe("pending_approval");
    } finally {
      await setRole(company, company.managerUserId, "admin");
      await run.dispose();
    }
  });

  it("the person who raised it was removed before the run began: it is cancelled and nothing is sent", async () => {
    const { company, staff } = await companyWithStaff("wf-gone");
    await asOwner(async (db) => {
      const supplier = (await db.query("SELECT supplier_id FROM suppliers WHERE org_id = $1", [company.orgId])).rows[0].supplier_id;
      const product = (await db.query("SELECT product_id FROM products WHERE org_id = $1 AND sku = 'TI-200'", [company.orgId])).rows[0].product_id;
      const po = await db.query("INSERT INTO purchase_orders (org_id, po_number, supplier_id, created_by) VALUES ($1, 'PO-1500', $2, $3) RETURNING po_id", [company.orgId, supplier, staff.userId]);
      await db.query("INSERT INTO purchase_order_lines (org_id, po_id, line_no, product_id, quantity, unit_cost) VALUES ($1, $2, 1, $3, 1, 1000)", [company.orgId, po.rows[0].po_id, product]);
    });
    await env.DB.prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?").bind(company.orgId, staff.userId).run();
    const params: PoParams = { tenant: { orgId: company.orgId, userId: staff.userId, requestId: "r" }, poNumber: "PO-1500" };
    const instance = await createRun(params);
    try {
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toMatchObject({ status: "cancelled" });
      expect(await row(company, "PO-1500")).toMatchObject({ status: "cancelled", decision_note: expect.stringMatching(/no longer a member/) });
    } finally {
      await instance.dispose();
    }
  });

  it("a forged run (bad envelope or PO number) fails at once and touches nothing", async () => {
    const instance = await createRun({ tenant: { orgId: "x" }, poNumber: "DROP TABLE" });
    try {
      await instance.waitForStatus("errored");
    } finally {
      await instance.dispose();
    }
  });

  it("a run for another company's order number finds nothing in its own company", async () => {
    const { company: a } = await companyWithStaff("wf-cross-a");
    const { company: b } = await companyWithStaff("wf-cross-b");
    // A run with B's envelope naming PO-1001 can only ever see B's PO-1001 (sent, so nothing to do).
    const instance = await createRun({ tenant: { orgId: b.orgId, userId: b.managerUserId, requestId: "r" }, poNumber: "PO-1001" });
    try {
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toMatchObject({ status: "sent" });
      expect((await row(a, "PO-1001")).status).toBe("sent");
    } finally {
      await instance.dispose();
    }
  });
});

describe("waiting for the delivery", () => {
  it("reminds managers once the expected day has passed (po.delivery_overdue), and stops when the delivery is confirmed", async () => {
    const { company, staff } = await companyWithStaff("wf-late");
    await asOwner((db) => db.query("UPDATE company_settings SET approval_threshold = 10000 WHERE org_id = $1", [company.orgId]));
    const run = await raiseOrder(staff.token, ORDER(company), async (m) => {
      await m.forceEventTimeout({ name: "wait for the delivery" });
    });
    try {
      expect(await run.instance.waitForStepResult({ name: "reminder 1" })).toEqual({ status: "sent" });
      await run.instance.waitForStepResult({ name: "announce reminder 1" });
      expect((await row(company, run.poNumber)).reminders_sent).toBe(1);
      expect(eventsFor(company, run.poNumber)).toEqual([`evt_approved_${run.poNumber}`, `evt_overdue_${run.poNumber}_1`]);
      const overdue = sentEvent(company, `evt_overdue_${run.poNumber}_1`)!;
      expect(overdue.event).toMatchObject({ name: "po.delivery_overdue", data: { poNumber: run.poNumber, supplier: company.supplier, reminder: 1 } });

      await callTool(staff.token, "confirm_delivery", { po_number: run.poNumber });
      await run.instance.waitForStatus("complete");
      expect(await run.instance.getOutput()).toEqual({ status: "received" });
    } finally {
      await run.dispose();
    }
  });

  it("cancelling an order stops its run", async () => {
    const { company, staff } = await companyWithStaff("wf-cancel");
    const run = await raiseOrder(staff.token, ORDER(company));
    try {
      await run.instance.waitForStepResult({ name: "check the order" });
      const cancelled = await callConfirmed(company.token, "cancel_purchase_order", { po_number: run.poNumber, reason: "found a cheaper supplier" });
      expect(cancelled.structuredContent).toEqual({ poNumber: run.poNumber, cancelled: true });
      await run.instance.waitForStatus("terminated");
      expect(await row(company, run.poNumber)).toMatchObject({ status: "cancelled", decision_note: "found a cheaper supplier" });
      expect(eventsFor(company, run.poNumber)).toEqual([]);
    } finally {
      await run.dispose();
    }
  });
});
