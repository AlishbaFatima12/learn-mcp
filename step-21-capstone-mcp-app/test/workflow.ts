import { env } from "cloudflare:workers";
import { introspectWorkflow, introspectWorkflowInstance } from "cloudflare:test";
import type { PoParams } from "../src/po-workflow";
import { callTool } from "./helpers";

/**
 * Workflow helpers for the tests. Cloudflare's Vitest plugin runs the real
 * Workflow engine locally; an introspector lets a test watch a run's steps,
 * skip waits, make a step fail, or time out the wait for approval. Every
 * introspector is disposed at the end of its test (try/finally), so one
 * test's mocks never reach the next.
 */

type Modifier = Parameters<Parameters<Awaited<ReturnType<typeof introspectWorkflow>>["modifyAll"]>[0]>[0];

/** Raises a purchase order through the tool, with `modify` applied to its run, and returns the result and the run. */
export async function raiseOrder(token: string, args: Record<string, unknown>, modify?: (m: Modifier) => Promise<void>) {
  const introspector = await introspectWorkflow(env.PO_APPROVAL);
  try {
    if (modify) await introspector.modifyAll(modify);
    const result = await callTool(token, "create_purchase_order", args);
    const [instance] = await introspector.get();
    if (!instance) throw new Error(`create_purchase_order started no run: ${JSON.stringify(result).slice(0, 300)}`);
    return { result, poNumber: result.structuredContent?.poNumber as string, instance, dispose: () => introspector.dispose() };
  } catch (error) {
    // Never leave the session open: the next test couldn't introspect at all.
    await introspector.dispose();
    throw error;
  }
}

/** Creates a run directly with the given params (as if they were forged or stale), and returns it to watch. */
export async function createRun(params: PoParams | Record<string, unknown>, modify?: (m: Modifier) => Promise<void>) {
  const id = crypto.randomUUID();
  const instance = await introspectWorkflowInstance(env.PO_APPROVAL, id);
  if (modify) await instance.modify(modify);
  await env.PO_APPROVAL.create({ id, params: params as PoParams });
  return instance;
}
