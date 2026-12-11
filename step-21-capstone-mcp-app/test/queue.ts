import { env } from "cloudflare:workers";
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import worker from "../src/index";

/** The events queue of the test Worker (wrangler.jsonc, top level). */
export const EVENTS_QUEUE = "learn-mcp-step-21-dev-events";

/**
 * Hands a batch to the Worker's queue() handler, as the runtime would. The
 * tests capture what the tools send instead of using the local queue, so a
 * test decides when a batch arrives, can deliver it twice (at-least-once
 * delivery), and can remove or demote a user in between.
 */
export async function deliver(bodies: unknown[], options: { queue?: string; attempts?: number } = {}) {
  const messages = bodies.map((body) => ({ id: crypto.randomUUID(), timestamp: new Date(), attempts: options.attempts ?? 1, body }));
  const batch = createMessageBatch(options.queue ?? EVENTS_QUEUE, messages);
  const ctx = createExecutionContext();
  await worker.queue(batch, env);
  return { ids: messages.map((m) => m.id), result: await getQueueResult(batch, ctx) };
}
