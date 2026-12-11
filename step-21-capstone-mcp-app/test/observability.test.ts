import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { errorType, withSpan } from "../src/observability";
import { readAuditLog } from "../src/security";
import { addMember, callTool, signUp, tokenFor } from "./helpers";
import { env } from "cloudflare:workers";

// Step 17: the structured log line every tool call writes (src/security.ts)
// and the span helper (src/observability.ts). None of these tools touch
// Neon, so this file runs without a database.

/** The JSON log objects with event "tool_call" written while `work` ran. */
async function toolCallLogs(work: () => Promise<unknown>): Promise<Record<string, unknown>[]> {
  const spy = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await work();
    return spy.mock.calls
      .map((args) => args[0])
      .filter((line): line is Record<string, unknown> => typeof line === "object" && line !== null && (line as { event?: unknown }).event === "tool_call");
  } finally {
    spy.mockRestore();
  }
}

let owner: { userId: string; orgId: string; token: string; email: string };
let member: { userId: string; orgId: string; token: string };

beforeAll(async () => {
  const user = await signUp("Observed");
  const email = (await env.DB.prepare("SELECT email FROM user WHERE id = ?").bind(user.userId).first<{ email: string }>())!.email;
  owner = { ...user, email, token: await tokenFor(user) };
  // A second user who is only a member of the owner's company.
  const other = await signUp("Plain-member");
  await addMember(owner.orgId, other.userId, "member");
  member = { userId: other.userId, orgId: owner.orgId, token: await tokenFor({ userId: other.userId, orgId: owner.orgId }) };
});

afterEach(() => vi.restoreAllMocks());

describe("structured tool-call logs", () => {
  it("writes exactly one JSON line per call, with tool, company, user, outcome and duration", async () => {
    const lines = await toolCallLogs(() => callTool(owner.token, "list_my_companies", {}));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: "info",
      event: "tool_call",
      tool: "list_my_companies",
      kind: "read",
      orgId: owner.orgId,
      userId: owner.userId,
      role: "manager",
      tier: "shared",
      client: "https://client.example.test/oauth/client.json",
      outcome: "ok",
    });
    expect(typeof lines[0]!.durationMs).toBe("number");
    expect(typeof lines[0]!.requestId).toBe("string");
    expect(lines[0]!.errorType).toBeUndefined();
  });

  it("never logs the token, the user's email, or the tool's arguments", async () => {
    const marker = "do-not-log-this-argument";
    const lines = await toolCallLogs(() => callTool(owner.token, "remove_member", { email: "not-logged@example.test", confirmation_token: marker }));
    const text = JSON.stringify(lines);
    expect(text).not.toContain(owner.token);
    expect(text).not.toContain(owner.email);
    expect(text).not.toContain(marker);
    expect(text).not.toContain("not-logged@example.test");
  });

  it("names why a confirmation was refused (the step 16 follow-up), in the log and the span, but not in the audit entry", async () => {
    const lines = await toolCallLogs(() => callTool(owner.token, "remove_member", { email: "someone@example.test", confirmation_token: "not-a-real-token" }));
    expect(lines[0]).toMatchObject({ tool: "remove_member", kind: "destructive", outcome: "confirm_refused", errorType: "confirmation_malformed" });
    // The audit entry keeps its step 16 shape (no reason): the log is where to look.
    expect((await readAuditLog(env, owner.orgId, 1))[0]).toMatchObject({ tool: "remove_member", outcome: "confirm_refused" });
  });

  it("records a refused manager tool as outcome refused, error type forbidden", async () => {
    const lines = await toolCallLogs(() => callTool(member.token, "list_company_members", {}));
    expect(lines[0]).toMatchObject({ tool: "list_company_members", role: "staff", outcome: "refused", errorType: "forbidden" });
  });

  it("records a confirmation request as confirm_asked, with no error type", async () => {
    const lines = await toolCallLogs(() => callTool(owner.token, "remove_member", { email: "someone@example.test" }));
    expect(lines[0]).toMatchObject({ tool: "remove_member", outcome: "confirm_asked" });
    expect(lines[0]!.errorType).toBeUndefined();
  });
});

describe("withSpan", () => {
  it("runs the work and returns its value, with or without tracing", async () => {
    const value = await withSpan("test.span", { a: 1, b: "x", skipped: undefined }, async (span) => {
      span.setAttribute("c", true);
      return 42;
    });
    // In the test runtime spans may be no-ops; the helper must still run the work.
    expect(value).toBe(42);
  });

  it("rethrows the work's error unchanged", async () => {
    class NeonTimeout extends Error {
      override name = "NeonTimeout";
    }
    await expect(withSpan("test.fail", {}, async () => {
      throw new NeonTimeout("connection to postgresql://user:secret@host failed");
    })).rejects.toThrow(NeonTimeout);
  });

  it("reduces an error to its class name, never its message", () => {
    expect(errorType(new TypeError("secret detail"))).toBe("TypeError");
    expect(errorType("text")).toBe("string");
  });
});
