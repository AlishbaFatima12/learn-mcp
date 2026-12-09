import { env } from "cloudflare:workers";
import { introspectWorkflow } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { CANCELLED_BY_USER, REMOVED_WHILE_WAITING, sendConfirmation } from "../src/reports";
import { CONFIRM_KEY, POLL_INTERVAL_MS, TASKS_EXTENSION } from "../src/tasks";
import { TASKS_CLIENT, addMember, callMcp, callTool, rawMcp, signUp, tokenFor } from "./helpers";
import { asOwner, freshOrgId, makeCompany } from "./tenants";

// Step 14: the step 13 report Workflow behind the MCP Tasks extension.
// generate_sales_report returns a task handle (the Workflow instance ID) to a
// client that declares io.modelcontextprotocol/tasks; tasks/get reads the
// task from the report row and the run; tasks/update answers the size
// confirmation; tasks/cancel terminates the run.
//
// makeCompany's orders in 2026: SO-1001 on 2026-10-05 (1050) and SO-1002 on
// 2026-11-10 (1350), so every report from January 2026 has 2 orders.

type Company = Awaited<ReturnType<typeof makeCompany>>;
type Modifier = Parameters<Parameters<Awaited<ReturnType<typeof introspectWorkflow>>["modifyAll"]>[0]>[0];

async function companyWithPeople(label: string) {
  const company = await makeCompany(freshOrgId(label));
  const person = async (name: string, role: "admin" | "member") => {
    const user = await signUp(name);
    await addMember(company.orgId, user.userId, role);
    return { userId: user.userId, token: await tokenFor({ userId: user.userId, orgId: company.orgId }) };
  };
  return { company, admin: await person("Admin", "admin"), rep: await person("Rep", "member") };
}

const removeFrom = (company: Company, userId: string) =>
  env.DB.prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?").bind(company.orgId, userId).run();
const row = (company: Company, reportId: string) =>
  asOwner(async (db) => (await db.query("SELECT status, reason, pages_read FROM sales_reports WHERE org_id = $1 AND report_id = $2", [company.orgId, reportId])).rows[0]);

/** Calls generate_sales_report as a client that supports Tasks, and returns the CreateTaskResult and the run behind it. */
async function startTask(token: string, args: Record<string, unknown>, modify?: (m: Modifier) => Promise<void>) {
  const introspector = await introspectWorkflow(env.SALES_REPORT);
  if (modify) await introspector.modifyAll(modify);
  const created = await callMcp(token, "tools/call", { name: "generate_sales_report", arguments: args }, TASKS_CLIENT);
  const [instance] = await introspector.get();
  return { created, taskId: created.taskId as string, instance: instance!, dispose: () => introspector.dispose() };
}

const getTask = (token: string, taskId: string) => callMcp(token, "tasks/get", { taskId }, TASKS_CLIENT);
const updateTask = (token: string, taskId: string, inputResponses: Record<string, unknown>) =>
  callMcp(token, "tasks/update", { taskId, inputResponses }, TASKS_CLIENT);
const cancelTask = (token: string, taskId: string) => callMcp(token, "tasks/cancel", { taskId }, TASKS_CLIENT);
/** The JSON-RPC error message of a call that should fail. */
const errorOf = (call: Promise<unknown>) =>
  call.then(
    () => "no error",
    (e: Error) => e.message,
  );

const NOT_FOUND = "JSON-RPC -32602: Failed to retrieve task: Task not found";

describe("the server offers Tasks, and only to clients that declare them", () => {
  it("advertises io.modelcontextprotocol/tasks in server/discover", async () => {
    const { company } = await companyWithPeople("tasks-discover");
    const discovered = await callMcp(company.token, "server/discover", {}, TASKS_CLIENT);
    expect(discovered.capabilities.extensions[TASKS_EXTENSION]).toEqual({});
  });

  it("a client without Tasks gets a plain answer with the report ID (the fallback), and tasks/* answers -32021", async () => {
    const { company } = await companyWithPeople("tasks-fallback");
    const introspector = await introspectWorkflow(env.SALES_REPORT);
    try {
      const plain = await callTool(company.token, "generate_sales_report", { year: 2026 });
      expect(plain.resultType).not.toBe("task");
      expect(plain.structuredContent).toEqual({ reportId: expect.stringMatching(/^[0-9a-f-]{36}$/), year: 2026, months: 12, status: "running" });
      expect(plain.content[0].text).toMatch(/get_report_status/);
      const noTasks = await rawMcp("tasks/get", { taskId: plain.structuredContent.reportId }, company.token);
      expect(noTasks.status).toBe(400);
      expect((await noTasks.json<any>()).error).toMatchObject({ code: -32021, data: { requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } } });

      // More than a year, without Tasks: the plain two-call confirmation, and nothing starts yet.
      const ask = await callTool(company.token, "generate_sales_report", { year: 2026, months: 18 });
      expect(ask.structuredContent).toEqual({ needsConfirmation: true, year: 2026, months: 18, orders: 2 });
      expect(await introspector.get()).toHaveLength(1);
      const [first] = await introspector.get();
      await first!.waitForStepResult({ name: "save the report" });
    } finally {
      await introspector.dispose();
    }
  });
});

describe("a report as a task: handle, progress, result", () => {
  it("returns a task handle at once; tasks/get reads it from the Workflow run and ends with the report as the result", async () => {
    const { company } = await companyWithPeople("tasks-life");
    const run = await startTask(company.token, { year: 2026 });
    try {
      expect(run.created).toMatchObject({ resultType: "task", taskId: expect.stringMatching(/^[0-9a-f-]{36}$/), pollIntervalMs: POLL_INTERVAL_MS, ttlMs: null });
      expect(["working", "completed"]).toContain(run.created.status);
      // The handle IS the Workflow instance: the run exists under the task ID.
      expect(await (await env.SALES_REPORT.get(run.taskId)).status()).toMatchObject({ status: expect.any(String) });

      await run.instance.waitForStepResult({ name: "save the report" });
      const done = await getTask(company.token, run.taskId);
      expect(done).toMatchObject({ taskId: run.taskId, status: "completed", result: { isError: false } });
      expect(done.result.structuredContent.report).toMatchObject({ year: 2026, periodMonths: 12, totals: { orders: 2, units: 6, revenue: 2400 } });
      expect(done.result.content[0].text).toMatch(/Totals: 2 orders, 6 units, revenue 2400\./);
      // The step 13 status tool still sees the same run.
      expect((await callTool(company.token, "get_report_status", { report_id: run.taskId })).structuredContent.status).toBe("awaiting_approval");
    } finally {
      await run.dispose();
    }
  });

  it("a run that errors is a failed task, with a reason and no raw error", async () => {
    const { company } = await companyWithPeople("tasks-fail");
    const run = await startTask(company.token, { year: 2026 }, async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "read orders page 1" }, new Error("Neon timeout"));
    });
    try {
      await run.instance.waitForStatus("errored");
      const failed = await getTask(company.token, run.taskId);
      expect(failed.status).toBe("failed");
      expect(failed.error.message).toMatch(/^The step "read orders page 1" kept failing/);
      expect(JSON.stringify(failed)).not.toMatch(/Neon timeout/);
    } finally {
      await run.dispose();
    }
  });
});

describe("input_required: a report longer than a year waits for its starter's answer", () => {
  it("asks with a form that states the size, and continues when the starter confirms with tasks/update", async () => {
    const { company, admin, rep } = await companyWithPeople("tasks-confirm");
    const run = await startTask(rep.token, { year: 2026, months: 18 });
    try {
      expect(await run.instance.waitForStepResult({ name: "ask for confirmation" })).toEqual({ status: "running", orders: 2 });
      const waiting = await getTask(rep.token, run.taskId);
      expect(waiting.status).toBe("input_required");
      const ask = waiting.inputRequests[CONFIRM_KEY];
      expect(ask).toMatchObject({ method: "elicitation/create", params: { mode: "form", requestedSchema: { required: ["confirm"] } } });
      expect(ask.params.message).toMatch(/18 months from January 2026, about 2 orders/);

      // Another member of the same company can't answer for the starter.
      expect(await errorOf(updateTask(admin.token, run.taskId, { [CONFIRM_KEY]: { action: "accept", content: { confirm: true } } }))).toMatch(
        /Only the person who started this task/,
      );
      // An unknown key is ignored, and the task keeps waiting.
      expect(await updateTask(rep.token, run.taskId, { other: { action: "accept" } })).toMatchObject({ resultType: "complete" });
      expect((await getTask(rep.token, run.taskId)).status).toBe("input_required");

      await updateTask(rep.token, run.taskId, { [CONFIRM_KEY]: { action: "accept", content: { confirm: true } } });
      await run.instance.waitForStepResult({ name: "save the report" });
      const done = await getTask(rep.token, run.taskId);
      expect(done.status).toBe("completed");
      expect(done.result.structuredContent.report).toMatchObject({ periodMonths: 18, totals: { orders: 2 } });
    } finally {
      await run.dispose();
    }
  });

  it("a declined confirmation cancels the task, and nothing is read", async () => {
    const { company } = await companyWithPeople("tasks-decline");
    const run = await startTask(company.token, { year: 2026, months: 24 });
    try {
      await run.instance.waitForStepResult({ name: "ask for confirmation" });
      await updateTask(company.token, run.taskId, { [CONFIRM_KEY]: { action: "decline" } });
      await run.instance.waitForStatus("complete");
      const cancelled = await getTask(company.token, run.taskId);
      expect(cancelled.status).toBe("cancelled");
      expect(cancelled.statusMessage).toMatch(/declined/);
      expect(await row(company, run.taskId)).toMatchObject({ status: "refused", pages_read: 0 });
    } finally {
      await run.dispose();
    }
  });

  it("nobody answers in time: the task is cancelled with the reason", async () => {
    const { company } = await companyWithPeople("tasks-timeout");
    const run = await startTask(company.token, { year: 2026, months: 18 }, async (m) => {
      await m.forceEventTimeout({ name: "wait for confirmation" });
    });
    try {
      await run.instance.waitForStatus("complete");
      const cancelled = await getTask(company.token, run.taskId);
      expect(cancelled).toMatchObject({ status: "cancelled", statusMessage: expect.stringMatching(/Nobody confirmed/) });
    } finally {
      await run.dispose();
    }
  });
});

describe("authority at run time: a starter removed while the task waits", () => {
  it("can't answer any more, and an answer that arrives anyway cancels the task instead of continuing", async () => {
    const { company, admin, rep } = await companyWithPeople("tasks-removed");
    const run = await startTask(rep.token, { year: 2026, months: 18 });
    try {
      await run.instance.waitForStepResult({ name: "ask for confirmation" });
      await removeFrom(company, rep.userId); // removed while the task is input_required

      // The removed user's own tasks/update is refused before any handler runs.
      const refused = await rawMcp("tasks/update", { taskId: run.taskId, inputResponses: { [CONFIRM_KEY]: { action: "accept", content: { confirm: true } } } }, rep.token, TASKS_CLIENT);
      expect(refused.status).toBe(403);
      // An answer sent just before the removal still reaches the run: it re-checks membership and stops.
      await sendConfirmation(env, run.taskId, { userId: rep.userId, confirmed: true, requestId: "sent-before-removal" });
      await run.instance.waitForStatus("complete");
      expect(await run.instance.getOutput()).toEqual({ status: "refused", reason: REMOVED_WHILE_WAITING });
      expect(await row(company, run.taskId)).toMatchObject({ status: "refused", reason: REMOVED_WHILE_WAITING, pages_read: 0 });
      // An admin of the company sees the task cancelled, with the reason.
      expect(await getTask(admin.token, run.taskId)).toMatchObject({ status: "cancelled", statusMessage: REMOVED_WHILE_WAITING });
    } finally {
      await run.dispose();
    }
  });
});

describe("cancellation terminates the Workflow run", () => {
  it("tasks/cancel terminates the run behind the task, the task reads cancelled, and a second cancel is refused", async () => {
    const { company } = await companyWithPeople("tasks-cancel");
    const run = await startTask(company.token, { year: 2026, months: 18 });
    try {
      await run.instance.waitForStepResult({ name: "ask for confirmation" });
      expect(await cancelTask(company.token, run.taskId)).toMatchObject({ resultType: "complete" });
      await run.instance.waitForStatus("terminated");
      expect((await (await env.SALES_REPORT.get(run.taskId)).status()).status).toBe("terminated");
      expect(await getTask(company.token, run.taskId)).toMatchObject({ status: "cancelled", statusMessage: CANCELLED_BY_USER });
      expect(await row(company, run.taskId)).toMatchObject({ status: "refused", reason: CANCELLED_BY_USER });
      expect(await errorOf(cancelTask(company.token, run.taskId))).toMatch(/already cancelled/);
    } finally {
      await run.dispose();
    }
  });
});

describe("tenant isolation: a task ID from another company is refused", () => {
  it("tasks/get, tasks/update and tasks/cancel answer another company's task exactly like a missing one", async () => {
    const a = await companyWithPeople("tasks-tenant-a");
    const b = await companyWithPeople("tasks-tenant-b");
    const run = await startTask(b.company.token, { year: 2026, months: 18 });
    try {
      await run.instance.waitForStepResult({ name: "ask for confirmation" });
      const missing = crypto.randomUUID();
      for (const id of [run.taskId, missing, "not-a-task-id"]) {
        expect(await errorOf(getTask(a.company.token, id))).toBe(NOT_FOUND);
        expect(await errorOf(cancelTask(a.company.token, id))).toBe(NOT_FOUND);
        expect(await errorOf(updateTask(a.company.token, id, { [CONFIRM_KEY]: { action: "accept", content: { confirm: true } } }))).toBe(NOT_FOUND);
      }
      // B's task is untouched: still waiting for B's own answer, its run still alive.
      expect((await getTask(b.company.token, run.taskId)).status).toBe("input_required");
      expect((await (await env.SALES_REPORT.get(run.taskId)).status()).status).not.toBe("terminated");
    } finally {
      await run.dispose();
    }
  });
});
