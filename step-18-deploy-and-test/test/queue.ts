import { env } from "cloudflare:workers";
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { vi } from "vitest";
import type { ImportMessage } from "../src/imports";
import worker from "../src/index";
import { callConfirmed } from "./helpers";

/**
 * Queue helpers for the tests. The tool's sends are captured instead of going
 * to the local queue, and the tests hand each batch to the Worker's queue()
 * handler themselves: so a test decides when a batch arrives, can deliver it
 * twice (at-least-once delivery), and can remove a user between two batches.
 */

export const IMPORT_QUEUE = "learn-mcp-step-18-dev-order-imports";
export const DEAD_LETTER_QUEUE = `${IMPORT_QUEUE}-dlq`;

/** Every message bulk_import_orders sends from now on lands in `sent`, not on the queue. */
export function captureImports() {
  const sent: ImportMessage[] = [];
  const spy = vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockImplementation(async (messages: Iterable<MessageSendRequest<unknown>>) => {
    for (const message of messages) sent.push(structuredClone(message.body) as ImportMessage);
    return undefined as unknown as QueueSendBatchResponse;
  });
  return { sent, restore: () => spy.mockRestore() };
}

/** Delivers message bodies to the Worker's queue() handler, as Cloudflare would, and returns what it acked or retried. */
export async function deliver(bodies: unknown[], options: { queue?: string; attempts?: number } = {}) {
  const messages = bodies.map((body) => ({ id: crypto.randomUUID(), timestamp: new Date(), attempts: options.attempts ?? 1, body }));
  const batch = createMessageBatch(options.queue ?? IMPORT_QUEUE, messages);
  const ctx = createExecutionContext();
  await worker.queue(batch, env);
  return { ids: messages.map((m) => m.id), result: await getQueueResult(batch, ctx) };
}

/** A CSV with the import header and the given rows. */
export const csvOf = (rows: string[]) => ["customer_email,order_date,product,quantity", ...rows].join("\n");

/** Starts an import through the tool and returns its result and the messages it queued. */
export async function startImport(capture: ReturnType<typeof captureImports>, token: string, csv: string) {
  const before = capture.sent.length;
  const result = await callConfirmed(token, "bulk_import_orders", { csv });
  return { result, messages: capture.sent.slice(before) };
}
