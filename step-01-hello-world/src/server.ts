import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * Builds a brand-new MCP server with its tools registered.
 *
 * Called once per request by the handler in index.ts. Nothing here may be
 * cached in module scope: the server is stateless, so any copy of the Worker
 * can answer any request, and one request can never see another's data.
 */
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-01", version: "1.0.0" });

  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Return a short, friendly greeting for one person. Use when the user asks you to greet or say hello to someone by name.",
      inputSchema: z.object({
        name: z.string().trim().min(1).max(100).describe("The person's name, e.g. \"Ayesha\""),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Return the current date and time. Pass an IANA timezone such as \"Asia/Karachi\" or \"Europe/London\" to get local time; without one, the time is in UTC.",
      inputSchema: z.object({
        timezone: z
          .string()
          .max(64)
          .optional()
          .describe("IANA timezone name, e.g. \"Asia/Karachi\". Defaults to UTC."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ timezone }) => {
      const zone = timezone ?? "UTC";
      let time: string;
      try {
        time = new Intl.DateTimeFormat("en-GB", {
          timeZone: zone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(new Date());
      } catch {
        // A recoverable error: the model can read it and retry with a valid zone.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `"${zone}" is not a valid IANA timezone. Try one like "Asia/Karachi" or "America/New_York".`,
            },
          ],
        };
      }
      return {
        content: [{ type: "text", text: `It is ${time} (${zone}).` }],
        structuredContent: { timezone: zone, time, iso: new Date().toISOString() },
      };
    },
  );

  return server;
}
