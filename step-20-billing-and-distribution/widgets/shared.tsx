import type { App } from "@modelcontextprotocol/ext-apps";
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import { StrictMode, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";

/**
 * What every widget shares. Only the standard MCP Apps API
 * (@modelcontextprotocol/ext-apps) is used, nothing Claude- or
 * ChatGPT-specific, so the same page works in both hosts.
 */

/** The first text block of a tool result (content is a mix of text, images and links). */
export function textOf(result: { content?: readonly { type: string }[] }): string {
  const block = result.content?.find((c): c is { type: "text"; text: string } => c.type === "text");
  return block?.text ?? "";
}

/**
 * Connects to the host and keeps the latest tool result. The host sends the
 * result of the tool that opened this widget; `args` are the arguments the
 * model called it with, so a widget can ask for the next page with the same
 * filters.
 */
export function useToolData<T>(name: string) {
  const [data, setData] = useState<T | null>(null);
  const [args, setArgs] = useState<Record<string, unknown>>({});
  const [error, setError] = useState<string | null>(null);
  const { app, error: connectError } = useApp({
    appInfo: { name, version: "1.0.0" },
    capabilities: {},
    autoResize: true,
    onAppCreated: (created) => {
      created.ontoolinput = (params) => setArgs((params.arguments ?? {}) as Record<string, unknown>);
      created.ontoolresult = (result) => {
        if (result.isError) {
          setError(textOf(result) || "The tool failed.");
        } else {
          setError(null);
          setData((result.structuredContent ?? null) as T | null);
        }
      };
    },
  });
  // The host's theme, colours and fonts, as CSS variables (dark mode included).
  useHostStyles(app, app?.getHostContext());
  return { app, data, setData, args, error: error ?? connectError?.message ?? null };
}

/**
 * Calls one of this server's tools from inside the widget. It goes through the
 * host to /mcp with the user's own sign-in, so the server resolves the company
 * again: the widget can never ask for another company's data.
 */
export async function callTool<T>(app: App | null, name: string, args: Record<string, unknown>): Promise<T> {
  if (!app) throw new Error("Not connected to the chat yet. Try again in a moment.");
  const result = await app.callServerTool({ name, arguments: args });
  if (result.isError) throw new Error(textOf(result) || "The server refused that request.");
  return result.structuredContent as T;
}

export const money = (currency: string, amount: number) =>
  `${currency} ${amount.toLocaleString("en", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function Message({ kind = "info", children }: { kind?: "info" | "error"; children: ReactNode }) {
  return (
    <p className={`message ${kind}`} role={kind === "error" ? "alert" : "status"}>
      {children}
    </p>
  );
}

export function mount(node: ReactNode) {
  createRoot(document.getElementById("root")!).render(<StrictMode>{node}</StrictMode>);
}
