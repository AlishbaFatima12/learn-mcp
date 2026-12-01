/**
 * ⚠️ A DELIBERATELY BAD tool, kept only for comparison (see TOOL-DESIGN.md).
 * It is never registered or deployed: nothing imports this file.
 *
 * What's wrong with it, on purpose:
 * - a vague name ("notes") that does four different jobs, picked by a string
 * - no title and no description, so the model must guess what it does
 * - a loose schema: `action` is any string and `data` is anything at all
 * - no annotations, so the host can't tell reads from a permanent delete
 * - it throws on failure, so the model sees an opaque error with no next step
 * - it returns raw JSON text only, with no structured content
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerBadNotesTool(server: McpServer, kv: KVNamespace): void {
  server.registerTool(
    "notes",
    {
      inputSchema: z.object({
        action: z.string(),
        data: z.any(), // any shape at all: the model has to guess the fields
      }),
    },
    async ({ action, data }) => {
      if (action === "add") {
        const id = String(Date.now());
        await kv.put(`note:${id}`, JSON.stringify(data));
        return { content: [{ type: "text", text: JSON.stringify({ id }) }] };
      }
      if (action === "get") {
        const raw = await kv.get(`note:${data.id}`);
        if (!raw) throw new Error("not found"); // opaque: what should the model do now?
        return { content: [{ type: "text", text: raw }] };
      }
      if (action === "del") {
        await kv.delete(`note:${data.id}`); // permanent, but nothing says so
        return { content: [{ type: "text", text: "ok" }] };
      }
      const all = await kv.list({ prefix: "note:" }); // unpaged: could be huge
      return { content: [{ type: "text", text: JSON.stringify(all.keys) }] };
    },
  );
}
