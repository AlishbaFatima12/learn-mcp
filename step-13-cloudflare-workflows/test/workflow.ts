import { env } from "cloudflare:workers";
import { introspectWorkflow, introspectWorkflowInstance } from "cloudflare:test";
import type { ReportParams } from "../src/reports";
import { callTool } from "./helpers";

/**
 * Workflow helpers for the tests. Cloudflare's Vitest plugin runs the real
 * Workflow engine locally; an introspector lets a test watch a run's steps,
 * skip retry delays, make a step fail, or time out the wait for approval.
 * Every introspector is disposed at the end of its test (try/finally), so one
 * test's mocks never reach the next.
 */

type Modifier = Parameters<Parameters<Awaited<ReturnType<typeof introspectWorkflow>>["modifyAll"]>[0]>[0];

/** Starts a report through the tool, with `modify` applied to its run, and returns the tool result and the run. */
export async function startReportRun(token: string, year: number, modify?: (m: Modifier) => Promise<void>) {
  const introspector = await introspectWorkflow(env.SALES_REPORT);
  if (modify) await introspector.modifyAll(modify);
  const result = await callTool(token, "start_sales_report", { year });
  const [instance] = await introspector.get();
  return { result, reportId: result.structuredContent?.reportId as string, instance: instance!, dispose: () => introspector.dispose() };
}

/** Creates a run directly with the given params (as if they were forged or stale), and returns it to watch. */
export async function createRun(params: ReportParams | Record<string, unknown>, modify?: (m: Modifier) => Promise<void>) {
  const id = crypto.randomUUID();
  const instance = await introspectWorkflowInstance(env.SALES_REPORT, id);
  if (modify) await instance.modify(modify);
  await env.SALES_REPORT.create({ id, params: params as ReportParams });
  return instance;
}
