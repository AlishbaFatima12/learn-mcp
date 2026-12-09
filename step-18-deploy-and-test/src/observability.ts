import * as workers from "cloudflare:workers";

/**
 * Step 17: traces. One place that opens a custom span, so a trace in the
 * Cloudflare dashboard (Workers > learn-mcp-step-18 > Observability > Traces)
 * shows one tool call and, under it, the time spent connecting to Neon, in
 * the tenant transaction, sending to a queue and starting a Workflow.
 *
 * Uses the runtime's own tracing API (`tracing.enterSpan`), which Cloudflare
 * exports to Workers Observability when `observability.traces.enabled` is on
 * in wrangler.jsonc. enterSpan ends the span when the callback's promise
 * settles, and records nothing when tracing is off.
 *
 * Span attributes are IDs, names, counts and outcomes only: never a token,
 * a tool's arguments, a result, an email or a name a customer typed.
 */

/** A span attribute: what Workers traces accept. */
export type SpanAttributes = Record<string, string | number | boolean | undefined>;

interface SpanLike {
  setAttribute(key: string, value: string | number | boolean): unknown;
  setStatus?(status: { code: "ok" | "error"; message?: string }): unknown;
}

/** The runtime's tracing API, if this runtime has one (the test runtime may not). */
function tracingApi(): Tracing | undefined {
  // A namespace import, so a runtime without `tracing` gives undefined
  // instead of failing to load this module.
  const api = (workers as unknown as { tracing?: Tracing }).tracing;
  return typeof api?.enterSpan === "function" ? api : undefined;
}

function setAll(span: SpanLike, attributes: SpanAttributes): void {
  for (const [key, value] of Object.entries(attributes)) {
    if (value !== undefined) span.setAttribute(key, value);
  }
}

/**
 * Runs `work` inside a custom span named `name` (64 bytes at most). The span
 * gets the attributes, plus `error.type` and an error status if `work`
 * throws; the error is rethrown unchanged.
 */
export function withSpan<T>(name: string, attributes: SpanAttributes, work: (span: SpanLike) => Promise<T>): Promise<T> {
  const tracing = tracingApi();
  const run = async (span: SpanLike): Promise<T> => {
    setAll(span, attributes);
    try {
      return await work(span);
    } catch (error) {
      span.setAttribute("error.type", errorType(error));
      span.setStatus?.({ code: "error", message: errorType(error) });
      throw error;
    }
  };
  if (!tracing) return run({ setAttribute: () => undefined });
  return tracing.enterSpan(name, (span) => run(span));
}

/** A short, non-identifying name for an error: its class, never its message (messages can hold data). */
export function errorType(error: unknown): string {
  if (error instanceof Error) return error.name || "Error";
  return typeof error;
}
