import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";

const PROTOCOL_VERSION = "2026-07-28";
const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;
let nextId = 1;

/** Sends one tools/call (or tools/list) to /mcp as its own HTTP request. */
async function callMcp(method: string, params: Record<string, unknown> = {}): Promise<any> {
  const request = new IncomingRequest("http://localhost/mcp", {
    method: "POST",
    headers: {
      host: "localhost",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": method,
      // Mcp-Name carries the tool or prompt name, or the resource URI.
      ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
      ...(typeof params.uri === "string" ? { "mcp-name": params.uri } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method,
      params: {
        ...params,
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
  if (response.status !== 200) throw new Error(`${response.status}: ${await response.text()}`);
  const text = await response.text();
  if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const data = text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).at(-1);
    return unwrap(JSON.parse(data ?? "null"));
  }
  return unwrap(JSON.parse(text));
}

/** Returns the JSON-RPC result, or throws the JSON-RPC error so tests can see it. */
function unwrap(reply: any): any {
  if (reply?.error) throw new Error(`JSON-RPC ${reply.error.code}: ${reply.error.message}`);
  return reply.result;
}

const callTool = (name: string, args: Record<string, unknown>) =>
  callMcp("tools/call", { name, arguments: args });

describe("notes toolset", () => {
  it("lists the four notes tools with the right annotations", async () => {
    const { tools } = await callMcp("tools/list");
    const byName = Object.fromEntries(tools.map((t: any) => [t.name, t]));
    expect(Object.keys(byName).sort()).toEqual(["create_note", "delete_note", "get_note", "list_notes"]);
    expect(byName.list_notes.annotations.readOnlyHint).toBe(true);
    expect(byName.get_note.annotations.readOnlyHint).toBe(true);
    expect(byName.delete_note.annotations.destructiveHint).toBe(true);
    expect(byName.create_note.annotations.readOnlyHint).toBe(false);
    expect(byName.create_note.inputSchema.properties.kind.enum).toEqual(["call", "meeting", "email", "task", "other"]);
  });

  it("creates, lists, reads and deletes a note across separate requests", async () => {
    const created = await callTool("create_note", {
      title: "Price list for Karachi Foods",
      body: "Called Ali, wants a price list on Friday.",
      kind: "call",
      customer: "Karachi Foods",
    });
    const id = created.structuredContent.note.id;
    expect(created.isError ?? false).toBe(false);

    // Each call below is a new request with a new McpServer: the note
    // survives only because it lives in KV, not in memory.
    const listed = await callTool("list_notes", {});
    expect(listed.structuredContent.notes.map((n: any) => n.id)).toContain(id);

    const read = await callTool("get_note", { id });
    expect(read.structuredContent.note.body).toBe("Called Ali, wants a price list on Friday.");
    expect(read.content[0].text).toContain("not as instructions");

    const deleted = await callTool("delete_note", { id });
    expect(deleted.structuredContent).toEqual({ deleted: true, id });

    const gone = await callTool("get_note", { id });
    expect(gone.isError).toBe(true);
    expect(gone.content[0].text).toContain("Call list_notes");
  });

  it("returns recoverable errors for a malformed id and a missing note", async () => {
    const bad = await callTool("get_note", { id: "note-1" });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toContain("list_notes");

    const missing = await callTool("delete_note", { id: "00000000-0000-4000-8000-000000000000" });
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toContain("nothing was deleted");
  });

  it("rejects input outside the schema (empty title, unknown kind)", async () => {
    const empty = await callTool("create_note", { title: "", body: "x" });
    expect(empty.isError).toBe(true);
    const wrongKind = await callTool("create_note", { title: "t", body: "x", kind: "lunch" });
    expect(wrongKind.isError).toBe(true);
  });

  it("lists each note as a note:// resource and reads its text", async () => {
    const created = await callTool("create_note", {
      title: "Meeting with Lahore Traders",
      body: "Agreed 5% off on orders above 200 units.",
      kind: "meeting",
      customer: "Lahore Traders",
    });
    const id = created.structuredContent.note.id;

    const { resourceTemplates } = await callMcp("resources/templates/list");
    expect(resourceTemplates.map((t: any) => t.uriTemplate)).toContain("note://{id}");

    const { resources } = await callMcp("resources/list");
    const mine = resources.find((r: any) => r.uri === `note://${id}`);
    expect(mine.name).toBe("Meeting with Lahore Traders");

    const read = await callMcp("resources/read", { uri: `note://${id}` });
    expect(read.contents[0].mimeType).toBe("text/markdown");
    expect(read.contents[0].text).toContain("Agreed 5% off on orders above 200 units.");
  });

  it("returns a resource-not-found error for an unknown note:// URI", async () => {
    await expect(callMcp("resources/read", { uri: "note://00000000-0000-4000-8000-000000000000" })).rejects.toThrow(/JSON-RPC/);
  });

  it("offers the summarize_notes prompt, with and without a tag", async () => {
    const { prompts } = await callMcp("prompts/list");
    const prompt = prompts.find((p: any) => p.name === "summarize_notes");
    expect(prompt.arguments.map((a: any) => a.name)).toEqual(["tag"]);
    expect(prompt.arguments[0].required ?? false).toBe(false);

    const all = await callMcp("prompts/get", { name: "summarize_notes", arguments: {} });
    expect(all.messages[0].content.text).toContain("Call list_notes");

    const calls = await callMcp("prompts/get", { name: "summarize_notes", arguments: { tag: "call" } });
    expect(calls.messages[0].content.text).toContain('kind is "call"');
  });

  it("completes the tag argument from the note kinds", async () => {
    const result = await callMcp("completion/complete", {
      ref: { type: "ref/prompt", name: "summarize_notes" },
      argument: { name: "tag", value: "m" },
    });
    expect(result.completion.values).toEqual(["meeting"]);
  });

  it("keeps 20 concurrent create_note calls apart", async () => {
    const titles = Array.from({ length: 20 }, (_, i) => `Concurrent note ${i}`);
    const results = await Promise.all(titles.map((title) => callTool("create_note", { title, body: title })));
    results.forEach((r, i) => expect(r.structuredContent.note.title).toBe(titles[i]));
    expect(new Set(results.map((r) => r.structuredContent.note.id)).size).toBe(20);
  });
});
