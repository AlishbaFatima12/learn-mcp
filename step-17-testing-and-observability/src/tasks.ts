import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { withTenantDb } from "./db";
import { CANCELLED_BY_USER, CONFIRM_OVER_MONTHS, MAX_MONTHS, type ReportView, WAITING_FOR_CONFIRMATION, cancelReport, reportStatus, reportText, runState, sendConfirmation } from "./reports";
import type { TenantContext } from "./tenant";

/**
 * MCP Tasks (the io.modelcontextprotocol/tasks extension), step 14.
 *
 * A task is the standard MCP face of the step 13 Workflow: one task ID is one
 * Workflow instance ID, which is also the report ID in Neon. Nothing about a
 * task is kept in the Worker's memory, so any copy of the stateless Worker
 * can answer tasks/get for any task: its state is read from the report row
 * (row-level security on, filtered by the caller's company) and from the
 * Workflow instance itself.
 *
 *   report row / Workflow run                 task status
 *   running, current step "waiting for…"   →  input_required (+ a form)
 *   running                                →  working (statusMessage = the step)
 *   report computed (awaiting approval,
 *     published, or refused/expired later) →  completed (result = the report)
 *   refused or expired before computing,
 *     or the run was terminated            →  cancelled (statusMessage = why)
 *   failed, or the run errored             →  failed (error = why)
 *
 * Ownership: every tasks/get, tasks/update and tasks/cancel looks the task up
 * in the caller's company only. A task ID from another company, a made-up ID
 * and a malformed one all get the same "Task not found" answer, so a guessed
 * ID reveals nothing.
 */
export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
/** The one input request a report task can make. Keys are never reused within a task. */
export const CONFIRM_KEY = "confirm_report_size";
/** How often a client should poll tasks/get while the task is working. */
export const POLL_INTERVAL_MS = 3000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** -32602, worded as the spec's example, for a task that is missing, malformed or another company's. */
export const taskNotFound = () => new ProtocolError(ProtocolErrorCode.InvalidParams, "Failed to retrieve task: Task not found");

/** -32021: tasks/* from a client that didn't declare the extension on this request. */
export const tasksCapabilityMissing = () =>
  new ProtocolError(-32021, "This request needs the io.modelcontextprotocol/tasks extension. Declare it in the request's client capabilities.", {
    requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } },
  });

/**
 * Did the client declare the Tasks extension on THIS request? (Stateless:
 * there is no session to remember it, so every request carries its own
 * client capabilities in _meta.) Never return a task to a client that didn't.
 */
export function clientSupportsTasks(envelope: unknown, meta: unknown): boolean {
  const key = "io.modelcontextprotocol/clientCapabilities";
  const caps = ((envelope as Record<string, unknown> | undefined)?.[key] ?? (meta as Record<string, unknown> | undefined)?.[key]) as
    | { extensions?: Record<string, unknown> }
    | undefined;
  return typeof caps?.extensions?.[TASKS_EXTENSION] === "object";
}

/** The report behind a task, in the caller's company only, or null. */
async function findTaskReport(env: Env, tenant: TenantContext, taskId: string): Promise<ReportView | null> {
  if (!UUID.test(taskId)) return null;
  return withTenantDb(env, tenant, (db) => reportStatus(db, tenant.orgId, tenant.userId, taskId.toLowerCase()));
}

/** The report as a tool result: the same text and structured content get_report_status gives. */
export function reportResult(view: ReportView) {
  return { content: [{ type: "text" as const, text: reportText(view) }], structuredContent: { ...view }, isError: false };
}

/** The form the starter answers to confirm a report longer than a year. */
function confirmationRequest(view: ReportView) {
  const [, months, orders] = view.currentStep.match(/\((\d+) months, (\d+) orders\)/) ?? [];
  return {
    method: "elicitation/create",
    params: {
      mode: "form",
      message: `This sales report covers ${months ?? "more than 12"} months from January ${view.year}, about ${orders ?? "an unknown number of"} orders. That is longer than a year (the most is ${MAX_MONTHS} months). Build it?`,
      requestedSchema: {
        type: "object",
        properties: { confirm: { type: "boolean", title: `Build the ${months ?? ""}-month report`.replace("  ", " "), description: "Yes builds the report; no cancels it." } },
        required: ["confirm"],
      },
    },
  };
}

/** The task's current state, derived from the report row and the Workflow run, never from memory. */
export async function taskFor(env: Env, tenant: TenantContext, taskId: string) {
  const view = await findTaskReport(env, tenant, taskId);
  if (!view) return null;
  return describeTask(view, await runState(env, view.reportId));
}

export function describeTask(view: ReportView, run: string | null) {
  const base = { taskId: view.reportId, createdAt: view.startedAt, lastUpdatedAt: view.updatedAt, ttlMs: null, pollIntervalMs: POLL_INTERVAL_MS };
  // Computed: the task's work is done. Approval and publishing are a separate step (approve_report).
  if (view.report) return { ...base, status: "completed" as const, statusMessage: `Report computed; it is ${view.status.replace("_", " ")}.`, result: reportResult(view) };
  if (view.status === "failed" || run === "errored") {
    const message = view.reason ?? "The report's run failed. Nothing was published. Start a new report.";
    return { ...base, status: "failed" as const, statusMessage: message, error: { code: -32603, message } };
  }
  if (view.status === "refused" || view.status === "expired" || run === "terminated") {
    return { ...base, status: "cancelled" as const, statusMessage: view.reason ?? CANCELLED_BY_USER };
  }
  if (view.currentStep.startsWith(WAITING_FOR_CONFIRMATION)) {
    return {
      ...base,
      status: "input_required" as const,
      statusMessage: `Waiting for you to confirm a report longer than ${CONFIRM_OVER_MONTHS} months.`,
      inputRequests: { [CONFIRM_KEY]: confirmationRequest(view) },
    };
  }
  return { ...base, status: "working" as const, statusMessage: `${view.currentStep}; ${view.pagesRead} page(s) of orders read.` };
}

/**
 * tasks/update: the starter's answer to the confirmation form. Only the
 * person who started the task may answer (the request's membership was
 * re-checked in index.ts, and the run checks it again when the answer
 * arrives). Unknown keys are ignored, as the spec says.
 */
export async function updateTask(env: Env, tenant: TenantContext, taskId: string, inputResponses: Record<string, unknown>) {
  const view = await findTaskReport(env, tenant, taskId);
  if (!view) throw taskNotFound();
  if (!view.startedByYou) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Only the person who started this task can answer its questions.");
  }
  const answer = inputResponses[CONFIRM_KEY] as { action?: string; content?: { confirm?: unknown } } | undefined;
  if (!answer || !view.currentStep.startsWith(WAITING_FOR_CONFIRMATION)) return;
  const confirmed = answer.action === "accept" && answer.content?.confirm === true;
  await sendConfirmation(env, view.reportId, { userId: tenant.userId, confirmed, requestId: tenant.requestId });
}

/**
 * tasks/cancel: terminates the Workflow run behind the task, so nothing
 * runs or publishes later. The starter or a company admin may cancel.
 */
export async function cancelTask(env: Env, tenant: TenantContext, taskId: string) {
  const view = await findTaskReport(env, tenant, taskId);
  if (!view) throw taskNotFound();
  if (!view.startedByYou && tenant.role !== "admin") {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Only the person who started this task, or a company admin, can cancel it.");
  }
  const task = describeTask(view, await runState(env, view.reportId));
  if (task.status === "completed" || task.status === "failed" || task.status === "cancelled") {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Cannot cancel task: it is already ${task.status}.`);
  }
  await cancelReport(env, tenant, view.reportId);
}
