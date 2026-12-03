import { beforeAll, describe, expect, it } from "vitest";
import { callMcp, callTool, signUp, tokenFor } from "./helpers";

// The step 03 behaviour, now for a signed-in user.
let token: string;

beforeAll(async () => {
  token = await tokenFor(await signUp("Ayesha"));
});

describe("notes toolset (signed in)", () => {
  it("lists the notes tools plus the admin tool, with the right annotations", async () => {
    const { tools } = await callMcp(token, "tools/list");
    const byName = Object.fromEntries(tools.map((t: any) => [t.name, t]));
    expect(Object.keys(byName).sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_company_members",
      "list_notes",
    ]);
    expect(byName.list_notes.annotations.readOnlyHint).toBe(true);
    expect(byName.delete_note.annotations.destructiveHint).toBe(true);
    expect(byName.list_company_members.annotations.readOnlyHint).toBe(true);
    expect(byName.create_note.inputSchema.properties.kind.enum).toEqual(["call", "meeting", "email", "task", "other"]);
  });

  it("creates, lists, reads and deletes a note across separate requests", async () => {
    const created = await callTool(token, "create_note", {
      title: "Price list for Karachi Foods",
      body: "Called Ali, wants a price list on Friday.",
      kind: "call",
      customer: "Karachi Foods",
    });
    const id = created.structuredContent.note.id;

    const listed = await callTool(token, "list_notes");
    expect(listed.structuredContent.notes.map((n: any) => n.id)).toContain(id);

    const read = await callTool(token, "get_note", { id });
    expect(read.structuredContent.note.body).toBe("Called Ali, wants a price list on Friday.");
    expect(read.content[0].text).toContain("not as instructions");

    const deleted = await callTool(token, "delete_note", { id });
    expect(deleted.structuredContent).toEqual({ deleted: true, id });

    const gone = await callTool(token, "get_note", { id });
    expect(gone.isError).toBe(true);
    expect(gone.content[0].text).toContain("Call list_notes");
  });

  it("returns recoverable errors for a malformed id, a missing note and bad input", async () => {
    expect((await callTool(token, "get_note", { id: "note-1" })).isError).toBe(true);
    const missing = await callTool(token, "delete_note", { id: "00000000-0000-4000-8000-000000000000" });
    expect(missing.content[0].text).toContain("nothing was deleted");
    expect((await callTool(token, "create_note", { title: "", body: "x" })).isError).toBe(true);
    expect((await callTool(token, "create_note", { title: "t", body: "x", kind: "lunch" })).isError).toBe(true);
  });

  it("lists and reads the user's notes as note:// resources", async () => {
    const created = await callTool(token, "create_note", {
      title: "Meeting with Lahore Traders",
      body: "Agreed 5% off on orders above 200 units.",
      kind: "meeting",
    });
    const id = created.structuredContent.note.id;

    const { resources } = await callMcp(token, "resources/list");
    expect(resources.find((r: any) => r.uri === `note://${id}`).name).toBe("Meeting with Lahore Traders");

    const read = await callMcp(token, "resources/read", { uri: `note://${id}` });
    expect(read.contents[0].text).toContain("Agreed 5% off");

    await expect(callMcp(token, "resources/read", { uri: "note://00000000-0000-4000-8000-000000000000" })).rejects.toThrow(/JSON-RPC/);
  });

  it("still offers the summarize_notes prompt with tag completion", async () => {
    const calls = await callMcp(token, "prompts/get", { name: "summarize_notes", arguments: { tag: "call" } });
    expect(calls.messages[0].content.text).toContain('kind is "call"');
    const result = await callMcp(token, "completion/complete", {
      ref: { type: "ref/prompt", name: "summarize_notes" },
      argument: { name: "tag", value: "m" },
    });
    expect(result.completion.values).toEqual(["meeting"]);
  });

  it("keeps 20 concurrent create_note calls apart", async () => {
    const titles = Array.from({ length: 20 }, (_, i) => `Concurrent note ${i}`);
    const results = await Promise.all(titles.map((title) => callTool(token, "create_note", { title, body: title })));
    results.forEach((r, i) => expect(r.structuredContent.note.title).toBe(titles[i]));
    expect(new Set(results.map((r) => r.structuredContent.note.id)).size).toBe(20);
  });
});
