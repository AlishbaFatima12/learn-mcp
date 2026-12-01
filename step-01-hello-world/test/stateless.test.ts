import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";

// The 2026-07-28 spec has no handshake: each request carries the protocol
// version in _meta, so a tools/call can be sent on its own.
const PROTOCOL_VERSION = "2026-07-28";

// worker.fetch expects an incoming request type (with Cloudflare cf fields).
const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

/** Sends one JSON-RPC request to /mcp and returns the parsed JSON-RPC reply. */
async function callMcp(id: number, method: string, params: Record<string, unknown>) {
  const request = new IncomingRequest("http://localhost/mcp", {
    method: "POST",
    headers: {
      // Real clients always send Host; the handler rejects requests without
      // one (DNS-rebinding protection), so the test sends it too.
      host: "localhost",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      // Routing headers (SEP-2243): must match the method and tool name in the body.
      "mcp-method": method,
      ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        // The per-request envelope that replaced the initialize handshake.
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, env, ctx);
  await waitOnExecutionContext(ctx);
  // Show the server's error body if the status is wrong, not just the number.
  if (response.status !== 200) throw new Error(`${response.status}: ${await response.text()}`);
  return parseBody(response);
}

/** The reply may come back as plain JSON or as a single server-sent event. */
async function parseBody(response: Response): Promise<any> {
  const text = await response.text();
  if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const data = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .at(-1);
    return JSON.parse(data ?? "null");
  }
  return JSON.parse(text);
}

describe("learn-mcp-step-01", () => {
  it("lists both tools", async () => {
    const reply = await callMcp(1, "tools/list", {});
    const names = reply.result.tools.map((t: { name: string }) => t.name).sort();
    expect(names).toEqual(["get_time", "greet"]);
  });

  it("answers 20 concurrent greet calls, each with its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Buyer-${i}`);
    const replies = await Promise.all(
      names.map((name, i) => callMcp(i + 100, "tools/call", { name: "greet", arguments: { name } })),
    );
    replies.forEach((reply, i) => {
      expect(reply.id).toBe(i + 100);
      expect(reply.result.structuredContent.greeting).toContain(names[i]);
      // No other caller's name may leak into this reply.
      for (const other of names) {
        if (other !== names[i]) expect(reply.result.content[0].text).not.toContain(`${other}!`);
      }
    });
  });

  it("returns a recoverable error for an invalid timezone", async () => {
    const reply = await callMcp(2, "tools/call", {
      name: "get_time",
      arguments: { timezone: "Mars/Olympus" },
    });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toContain("not a valid IANA timezone");
  });

  it("returns the time in the requested timezone", async () => {
    const reply = await callMcp(3, "tools/call", {
      name: "get_time",
      arguments: { timezone: "Asia/Karachi" },
    });
    expect(reply.result.isError ?? false).toBe(false);
    expect(reply.result.structuredContent.timezone).toBe("Asia/Karachi");
  });
});
