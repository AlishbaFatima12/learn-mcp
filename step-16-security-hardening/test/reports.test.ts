import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { type PagePartial, type ReportParams, computeReport, publishReport, sendApproval } from "../src/reports";
import { addMember, callConfirmed, callTool, signUp, tokenFor } from "./helpers";
import { asOwner, freshOrgId, makeCompany } from "./tenants";
import { createRun, startReportRun } from "./workflow";

// Step 13: start_sales_report starts a Workflow run and answers at once;
// get_report_status follows it; approve_report sends the event its last step
// waits for. Every test uses a company of its own, so its numbers are exact.
//
// makeCompany's orders in 2026: SO-1001 on 2026-10-05 (2 × Rice 1kg at 300,
// 1 × Tea 100g at 450 = 1050) and SO-1002 on 2026-11-10 (3 × Tea = 1350).

type Company = Awaited<ReturnType<typeof makeCompany>>;

/** A company with its admin, a second admin and a member (each with their own token). */
async function companyWithPeople(label: string) {
  const company = await makeCompany(freshOrgId(label));
  const person = async (name: string, role: "admin" | "member") => {
    const user = await signUp(name);
    await addMember(company.orgId, user.userId, role);
    return { userId: user.userId, token: await tokenFor({ userId: user.userId, orgId: company.orgId }) };
  };
  return { company, approver: await person("Approver", "admin"), rep: await person("Rep", "member") };
}

const status = async (token: string, reportId?: string) => (await callTool(token, "get_report_status", reportId ? { report_id: reportId } : {})) as any;
const setRole = (company: Company, userId: string, role: string) =>
  env.DB.prepare("UPDATE member SET role = ? WHERE organizationId = ? AND userId = ?").bind(role, company.orgId, userId).run();
const removeFrom = (company: Company, userId: string) =>
  env.DB.prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?").bind(company.orgId, userId).run();
const row = (company: Company, reportId: string) =>
  asOwner(async (db) => (await db.query("SELECT status, approved_by, published_at, reason, pages_read FROM sales_reports WHERE org_id = $1 AND report_id = $2", [company.orgId, reportId])).rows[0]);

const EXPECTED_2026 = {
  year: 2026,
  periodMonths: 12,
  totals: { orders: 2, units: 6, revenue: 2400 },
  months: [
    { month: "2026-10", orders: 1, units: 3, revenue: 1050 },
    { month: "2026-11", orders: 1, units: 3, revenue: 1350 },
  ],
  topProducts: [
    { product: "Tea 100g", orders: 2, units: 4, revenue: 1800 },
    { product: "Rice 1kg", orders: 1, units: 2, revenue: 600 },
  ],
  topCustomers: [{ customer: "Test Shop", orders: 2, units: 6, revenue: 2400 }],
  productsSold: 2,
  customersBuying: 1,
};

describe("the report is computed from pages of orders", () => {
  it("adds pages up exactly, in whole cents, and ranks products and customers by revenue", () => {
    const pages: PagePartial[] = [
      { orders: 1, months: { "2026-01": { orders: 1, units: 1, cents: 10 } }, products: { B: { orders: 1, units: 1, cents: 10 } }, customers: { X: { orders: 1, units: 1, cents: 10 } } },
      { orders: 2, months: { "2026-01": { orders: 1, units: 2, cents: 20 }, "2025-12": { orders: 1, units: 1, cents: 1 } }, products: { A: { orders: 2, units: 3, cents: 21 } }, customers: { X: { orders: 2, units: 3, cents: 21 } } },
    ];
    expect(computeReport(2026, pages)).toEqual({
      year: 2026,
      periodMonths: 12,
      totals: { orders: 3, units: 4, revenue: 0.31 },
      months: [
        { month: "2025-12", orders: 1, units: 1, revenue: 0.01 },
        { month: "2026-01", orders: 2, units: 3, revenue: 0.3 },
      ],
      topProducts: [
        { product: "A", orders: 2, units: 3, revenue: 0.21 },
        { product: "B", orders: 1, units: 1, revenue: 0.1 },
      ],
      topCustomers: [{ customer: "X", orders: 3, units: 4, revenue: 0.31 }],
      productsSold: 2,
      customersBuying: 1,
    });
  });
});

describe("a report runs as a durable Workflow and waits for approval", () => {
  it("answers at once with a run ID, builds the report, waits, and publishes once an admin approves", async () => {
    const { company, approver, rep } = await companyWithPeople("report");
    // Any member may start a report.
    const run = await startReportRun(rep.token, 2026);
    try {
      expect(run.result.isError).toBeFalsy();
      expect(run.result.structuredContent).toEqual({ reportId: expect.stringMatching(/^[0-9a-f-]{36}$/), year: 2026, status: "running" });
      expect(run.result.content[0].text).toMatch(/get_report_status/);

      // The run reaches its wait: the report is saved and awaits approval.
      expect(await run.instance.waitForStepResult({ name: "save the report" })).toEqual({ status: "awaiting_approval" });
      const waiting = await status(rep.token, run.reportId);
      expect(waiting.structuredContent).toMatchObject({ status: "awaiting_approval", finished: false, currentStep: "waiting for approval", pagesRead: 1, report: EXPECTED_2026 });
      expect(waiting.content[0].text).toMatch(/Totals: 2 orders, 6 units, revenue 2400\./);
      expect(waiting.content[0].text).toMatch(/approve_report/);
      // The latest report of the starter, without an ID.
      expect((await status(rep.token)).structuredContent.reportId).toBe(run.reportId);

      // A member can't approve; an admin can.
      const asMember = await callConfirmed(rep.token, "approve_report", { report_id: run.reportId });
      expect(asMember.content[0].text).toMatch(/^Forbidden \(403\): only company admins can/);
      const approved = await callConfirmed(approver.token, "approve_report", { report_id: run.reportId.toUpperCase() });
      expect(approved.structuredContent).toEqual({ reportId: run.reportId, approvalSent: true });

      await run.instance.waitForStatus("complete");
      expect(await run.instance.getOutput()).toEqual({ status: "published", approvedBy: approver.userId });
      const published = await status(approver.token, run.reportId);
      expect(published.structuredContent).toMatchObject({ status: "published", finished: true, startedByYou: false, approvedByYou: true, report: EXPECTED_2026 });
      expect((await row(company, run.reportId)).approved_by).toBe(approver.userId);

      // Approving again changes nothing.
      const again = await callConfirmed(approver.token, "approve_report", { report_id: run.reportId });
      expect(again.content[0].text).toMatch(/is published, so there is nothing to approve/);
    } finally {
      await run.dispose();
    }
  });

  it("can't be approved while it is still running, and a missing report is 'not found'", async () => {
    const { company } = await companyWithPeople("report-early");
    const missing = await callConfirmed(company.token, "approve_report", { report_id: crypto.randomUUID() });
    expect(missing.content[0].text).toMatch(/^No report [0-9a-f-]{36} in your company/);
    const none = await status(company.token);
    expect(none.content[0].text).toMatch(/haven't started any sales reports/);
    // A report row that is still running (its run hasn't reached the wait).
    const reportId = crypto.randomUUID();
    await asOwner((db) => db.query("INSERT INTO sales_reports (org_id, report_id, started_by, year) VALUES ($1, $2, $3, 2026)", [company.orgId, reportId, company.adminUserId]));
    const early = await callConfirmed(company.token, "approve_report", { report_id: reportId });
    expect(early.content[0].text).toMatch(/is still being built/);
  });
});

describe("retries, failures and timeouts", () => {
  it("retries a failed step: a page read that fails twice is read again, and the report is the same", async () => {
    const { company } = await companyWithPeople("report-retry");
    const run = await startReportRun(company.token, 2026, async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "read orders page 1" }, new Error("Neon timeout"), 2);
    });
    try {
      expect(await run.instance.waitForStepResult({ name: "save the report" })).toEqual({ status: "awaiting_approval" });
      expect((await status(company.token, run.reportId)).structuredContent).toMatchObject({ status: "awaiting_approval", report: EXPECTED_2026 });
    } finally {
      await run.dispose();
    }
  });

  it("a step that keeps failing ends the run as failed, saying which step and what to do next", async () => {
    const { company } = await companyWithPeople("report-fail");
    const run = await startReportRun(company.token, 2026, async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "read orders page 1" }, new Error("Neon timeout"));
    });
    try {
      await run.instance.waitForStatus("errored");
      const failed = await status(company.token, run.reportId);
      expect(failed.structuredContent).toMatchObject({ status: "failed", finished: true, currentStep: "read orders page 1", report: null });
      expect(failed.structuredContent.reason).toMatch(/^The step "read orders page 1" kept failing after its retries.*Start a new report with start_sales_report\.$/);
      // The raw error stays in the log, never in the answer.
      expect(failed.content[0].text).not.toMatch(/Neon timeout/);
    } finally {
      await run.dispose();
    }
  });

  it("nobody approves in time: the run ends as expired and nothing is published", async () => {
    const { company } = await companyWithPeople("report-expire");
    const run = await startReportRun(company.token, 2026, async (m) => {
      await m.forceEventTimeout({ name: "wait for approval" });
    });
    try {
      await run.instance.waitForStatus("complete");
      expect(await run.instance.getOutput()).toMatchObject({ status: "expired" });
      expect(await row(company, run.reportId)).toMatchObject({ status: "expired", published_at: null, approved_by: null });
    } finally {
      await run.dispose();
    }
  });
});

describe("authority at run time: re-checked before each step and right before publishing", () => {
  it("an approver demoted between approving and publishing: the report is refused, not published", async () => {
    const { company, approver } = await companyWithPeople("report-demote");
    // The publish step's first attempt fails, so its retry runs 5 seconds
    // after approve_report returned: the demotion lands in between.
    const run = await startReportRun(company.token, 2026, async (m) => {
      await m.mockStepError({ name: "check authority and publish" }, new Error("Neon timeout"), 1);
    });
    try {
      await run.instance.waitForStepResult({ name: "save the report" });
      const approved = await callConfirmed(approver.token, "approve_report", { report_id: run.reportId });
      expect(approved.structuredContent).toMatchObject({ approvalSent: true });
      await setRole(company, approver.userId, "member"); // demoted after approving

      await run.instance.waitForStatus("complete");
      const reason = "The person who approved this report is no longer a company admin, so it was not published.";
      expect(await run.instance.getOutput()).toEqual({ status: "refused", reason });
      expect(await row(company, run.reportId)).toMatchObject({ status: "refused", reason, published_at: null, approved_by: null });
      const refused = await status(company.token, run.reportId);
      expect(refused.structuredContent).toMatchObject({ status: "refused", finished: true });
      expect(refused.content[0].text).toContain(`Why: ${reason}`);
      // Approving it again is refused too: there is nothing waiting any more.
      const again = await callConfirmed(company.token, "approve_report", { report_id: run.reportId });
      expect(again.content[0].text).toMatch(/is refused, so there is nothing to approve/);
    } finally {
      await run.dispose();
    }
  });

  it("an approval that arrives after the approver was demoted is refused the same way", async () => {
    const { company, approver } = await companyWithPeople("report-late");
    const run = await startReportRun(company.token, 2026);
    try {
      await run.instance.waitForStepResult({ name: "save the report" });
      await setRole(company, approver.userId, "member");
      // The event approve_report sent while the approver was still an admin.
      await sendApproval(env, run.reportId, { approverId: approver.userId, requestId: "late" });
      await run.instance.waitForStatus("complete");
      expect(await run.instance.getOutput()).toMatchObject({ status: "refused" });
      expect(await row(company, run.reportId)).toMatchObject({ status: "refused", published_at: null });
    } finally {
      await run.dispose();
    }
  });

  it("a starter removed before the run's first step: it stops at once, reads nothing and publishes nothing", async () => {
    const { company, rep } = await companyWithPeople("report-gone");
    const reportId = crypto.randomUUID();
    await asOwner((db) => db.query("INSERT INTO sales_reports (org_id, report_id, started_by, year) VALUES ($1, $2, $3, 2026)", [company.orgId, reportId, rep.userId]));
    await removeFrom(company, rep.userId);
    const params: ReportParams = { tenant: { orgId: company.orgId, userId: rep.userId, requestId: "r" }, reportId, year: 2026 };
    const instance = await createRun(params);
    try {
      await instance.waitForStatus("complete");
      const reason = "The person who started this report is no longer a member of the company, so the report was stopped.";
      expect(await instance.getOutput()).toEqual({ status: "refused", reason });
      expect(await row(company, reportId)).toMatchObject({ status: "refused", reason, pages_read: 0, published_at: null });
    } finally {
      await instance.dispose();
    }
  });

  it("the publish step re-checks the starter and is idempotent when it runs twice", async () => {
    const { company, approver, rep } = await companyWithPeople("report-twice");
    const reportId = crypto.randomUUID();
    await asOwner((db) =>
      db.query("INSERT INTO sales_reports (org_id, report_id, started_by, year, status, report) VALUES ($1, $2, $3, 2026, 'awaiting_approval', '{}')", [
        company.orgId,
        reportId,
        rep.userId,
      ]),
    );
    const params: ReportParams = { tenant: { orgId: company.orgId, userId: rep.userId, requestId: "r" }, reportId, year: 2026 };
    const payload = { approverId: approver.userId, requestId: "r" };
    // Twice, as a retry would: published once, with the same answer both times.
    expect(await publishReport(env, params, payload)).toEqual({ status: "published", approvedBy: approver.userId });
    const first = await row(company, reportId);
    expect(await publishReport(env, params, payload)).toEqual({ status: "published", approvedBy: approver.userId });
    expect((await row(company, reportId)).published_at).toEqual(first.published_at);

    // The same step for a starter who has been removed: refused, nothing published.
    const other = crypto.randomUUID();
    await asOwner((db) =>
      db.query("INSERT INTO sales_reports (org_id, report_id, started_by, year, status, report) VALUES ($1, $2, $3, 2026, 'awaiting_approval', '{}')", [
        company.orgId,
        other,
        rep.userId,
      ]),
    );
    await removeFrom(company, rep.userId);
    const refused = await publishReport(env, { ...params, reportId: other }, payload);
    expect(refused).toEqual({ status: "refused", reason: "The person who started this report is no longer a member of the company, so it was not published." });
    expect(await row(company, other)).toMatchObject({ status: "refused", published_at: null });
    // A malformed approval payload is refused, and the published report stays as it was.
    expect(await publishReport(env, params, { approverId: "x:org:other" })).toMatchObject({ status: "refused" });
    expect(await row(company, reportId)).toMatchObject({ status: "published", approved_by: approver.userId });
  });
});
