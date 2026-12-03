import { McpServer } from "@modelcontextprotocol/server";
import type { Client } from "pg";
import { z } from "zod";
import { listCompanyMembers } from "./company";
import { forTenant } from "./db";
import { OrderInputError, SUMMARY_GROUPS, createOrder, listOrders, salesSummary } from "./orders";
import {
  COMPARISONS,
  COMPARISON_NAMES,
  ER_DIAGRAM,
  QUESTIONS,
  QUESTION_NAMES,
  askQuestion,
  compareDesigns,
  describeSchema,
  hasSalesData,
} from "./sales";

/**
 * Who is calling, resolved once per request in index.ts from the verified
 * access token (user and company) and the membership table (role). No tool
 * takes a user or company ID as input.
 */
export interface Caller {
  userId: string;
  orgId: string;
  role: "admin" | "member";
}

/** A tool error the model can read and act on, instead of a thrown exception. */
function toolError(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

const NO_DATA =
  "Your company has no sales data yet. A company admin can load the sample data (npm run db:seed in the server project); real imports come in a later step.";

/** Rows as a small text table, for the text part of a result. */
function formatRows(rows: Record<string, unknown>[]): string {
  if (rows.length === 0) return "(no rows)";
  const columns = Object.keys(rows[0]!);
  const cell = (v: unknown) => (Array.isArray(v) ? v.join(" / ") : v === null ? "—" : String(v));
  return [columns.join(" | "), ...rows.slice(0, 50).map((r) => columns.map((c) => cell(r[c])).join(" | "))].join("\n");
}

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-11-01.")
  .refine((s) => !Number.isNaN(Date.parse(s)), "That isn't a real date.");

/**
 * Builds a brand-new MCP server for one request, for one verified caller.
 * Every query runs inside forTenant for the caller's company, as stockroom_app
 * under row-level security, and also filters by that company itself.
 */
export function createServer(env: Env, caller: Caller): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-06", version: "1.0.0" });

  /**
   * Runs work for this caller's company through forTenant (Hyperdrive, row-
   * level security on). A mistake in the input becomes a tool error the model
   * can fix; any other failure becomes a generic one, and the log gets the
   * company and the error message only, never rows or tool input.
   */
  async function query<T>(work: (db: Client) => Promise<T>, write = false): Promise<T | ReturnType<typeof toolError>> {
    try {
      return await forTenant(env.HYPERDRIVE.connectionString, caller.orgId, work, { write });
    } catch (error) {
      if (error instanceof OrderInputError) return toolError(error.message);
      console.error("sales query failed", { orgId: caller.orgId, error: error instanceof Error ? error.message : String(error) });
      return toolError("The sales database didn't answer just now. Try again in a moment; if it keeps failing, tell the server's admin.");
    }
  }
  const failed = (r: unknown): r is ReturnType<typeof toolError> =>
    typeof r === "object" && r !== null && "isError" in r;

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describe the company's sales database: its tables (categories, products, customers, orders, order_items), their columns, primary and foreign keys, checks, how many rows your company has in each, and an ER diagram in Mermaid. Use this when the user asks how the data is organized, what a table holds, or how tables relate, and before explaining normalization.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const result = await query((db) => describeSchema(db, caller.orgId));
      if (failed(result)) return result;
      const text = [
        "The sales data is in third normal form (3NF). Every table starts with org_id, your company, and org_id is part of every primary and foreign key, so rows can only point at rows of the same company.",
        "",
        ...result.tables.map((t) => {
          const keys = t.constraints.filter((c) => c.kind !== "check").map((c) => `  ${c.kind}: ${c.definition}`);
          const cols = t.columns.map((c) => `${c.column} ${c.type}${c.nullable ? "" : " not null"}`).join(", ");
          return [`${t.table} (${t.rowsInYourCompany} rows in your company): ${cols}`, ...keys].join("\n");
        }),
        "",
        `staging.flat_sales holds the original spreadsheet (${result.flatSalesRowsInYourCompany} rows in your company), kept so compare_designs can show what normalization fixed. order_items.unit_price is a deliberate copy of the price at the time of sale.`,
        "",
        "ER diagram (Mermaid):",
        ER_DIAGRAM,
      ].join("\n");
      return { content: [{ type: "text", text }], structuredContent: { ...result, erDiagram: ER_DIAGRAM } };
    },
  );

  const questionList = QUESTION_NAMES.map((name) => `${name}: ${QUESTIONS[name].title}`).join("; ");

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description: `Answer one of ten named business questions from the signed-in user's company sales data, with a fixed, reviewed query. Pick the question that matches what the user asked: ${questionList}. Use from and to (order dates, inclusive) for a period such as "last month" or "this year", and limit for top lists. Revenue is quantity × the price on each order line, before sales tax. If none of the ten questions fits, say so instead of guessing.`,
      inputSchema: z.object({
        question: z.enum(QUESTION_NAMES).describe("Which business question to answer."),
        from: isoDate.optional().describe("Only orders on or after this date (YYYY-MM-DD). Leave out for all history."),
        to: isoDate.optional().describe("Only orders on or before this date (YYYY-MM-DD). Leave out for all history."),
        limit: z.number().int().min(1).max(20).default(5).describe("How many rows for top_products and best_customers (1–20, default 5)."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ question, from, to, limit }) => {
      if (from && to && from > to) return toolError(`"from" (${from}) is after "to" (${to}). Swap them and try again.`);
      const result = await query(async (db) => {
        if (!(await hasSalesData(db, caller.orgId))) return null;
        return askQuestion(db, caller.orgId, question, { from, to, limit });
      });
      if (failed(result)) return result;
      if (result === null) return toolError(NO_DATA);
      const period = from || to ? ` (${from ?? "start"} to ${to ?? "latest"})` : " (all history)";
      return {
        content: [{ type: "text", text: `${result.title}${period}:\n${formatRows(result.rows)}` }],
        structuredContent: { question, title: result.title, from: from ?? null, to: to ?? null, rows: result.rows },
      };
    },
  );

  const comparisonList = COMPARISON_NAMES.map((name) => `${name}: ${COMPARISONS[name].title}`).join("; ");

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the flat spreadsheet with the normalized tables",
      description: `Run the same question against the original flat sales spreadsheet (staging.flat_sales) and the normalized tables, and show where the flat design gives wrong or contradictory answers, with the normal form (1NF, 2NF or 3NF) that fixes it. Use when the user asks why the data was normalized, why the old spreadsheet disagreed with itself (for example a customer with two cities), or to demonstrate an anomaly. Comparisons: ${comparisonList}.`,
      inputSchema: z.object({
        comparison: z.enum(COMPARISON_NAMES).describe("Which comparison to run."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ comparison }) => {
      const result = await query(async (db) => {
        if (!(await hasSalesData(db, caller.orgId))) return null;
        return compareDesigns(db, caller.orgId, comparison);
      });
      if (failed(result)) return result;
      if (result === null) return toolError(NO_DATA);
      const text = [
        `${result.title} (fixed by ${result.normalForm})`,
        result.explanation,
        "",
        "Flat spreadsheet:",
        formatRows(result.flat),
        "",
        "Normalized tables:",
        formatRows(result.normalized),
      ].join("\n");
      return { content: [{ type: "text", text }], structuredContent: { comparison, ...result } };
    },
  );

  // ── Production data tools (step 6): paginated, summarized, transactional ──

  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "List your company's orders, newest first, one page at a time: order number, date, customer, city, number of lines, units and total (quantity × the price on each line, before tax). Filter by date range (from/to, inclusive), by customer (part of the name or email) and by product (orders that contain a product whose name includes this text). If the result has a nextCursor, more orders match: call again with the same filters and that cursor to get the next page. Use get_sales_summary instead for totals by month, product or customer.",
      inputSchema: z.object({
        from: isoDate.optional().describe("Only orders on or after this date (YYYY-MM-DD)."),
        to: isoDate.optional().describe("Only orders on or before this date (YYYY-MM-DD)."),
        customer: z.string().trim().min(1).max(100).optional().describe("Part of the customer's name or email, e.g. 'Karachi Foods'."),
        product: z.string().trim().min(1).max(100).optional().describe("Part of a product name, e.g. 'Basmati'."),
        limit: z.number().int().min(1).max(50).default(20).describe("Orders per page (1–50, default 20)."),
        cursor: z.string().max(200).optional().describe("nextCursor from the previous page. Leave out for the first page."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ from, to, customer, product, limit, cursor }) => {
      if (from && to && from > to) return toolError(`"from" (${from}) is after "to" (${to}). Swap them and try again.`);
      const result = await query((db) => listOrders(db, caller.orgId, { from, to, customer, product, limit, cursor }));
      if (failed(result)) return result;
      const more = result.nextCursor
        ? `More orders match. To see them, call list_orders again with the same filters and cursor "${result.nextCursor}".`
        : "That's all the orders that match.";
      const text =
        result.orders.length === 0
          ? "No orders match these filters."
          : `${result.orders.length} order(s), newest first:\n${formatRows(result.orders)}\n\n${more}`;
      return { content: [{ type: "text", text }], structuredContent: result };
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Summarize sales",
      description:
        "Total your company's sales for a period, grouped by month, by product or by customer, with a grand total: number of orders, units and revenue (quantity × the price on each line, before tax). Months are listed in order; products and customers are ranked by revenue, top `limit` only. Use this for trends, rankings and totals; use list_orders to see individual orders.",
      inputSchema: z.object({
        group_by: z.enum(SUMMARY_GROUPS).describe("month, product or customer."),
        from: isoDate.optional().describe("Only orders on or after this date (YYYY-MM-DD). Leave out for all history."),
        to: isoDate.optional().describe("Only orders on or before this date (YYYY-MM-DD). Leave out for all history."),
        limit: z.number().int().min(1).max(50).default(10).describe("How many products or customers to show (1–50, default 10). Ignored for months."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ group_by, from, to, limit }) => {
      if (from && to && from > to) return toolError(`"from" (${from}) is after "to" (${to}). Swap them and try again.`);
      const result = await query((db) => salesSummary(db, caller.orgId, { groupBy: group_by, from, to, limit }));
      if (failed(result)) return result;
      if (result.totals.orders === 0) {
        return { content: [{ type: "text", text: "No orders in this period." }], structuredContent: { groupBy: group_by, ...result } };
      }
      const period = from || to ? ` (${from ?? "start"} to ${to ?? "latest"})` : " (all history)";
      const shown =
        result.groupsInTotal > result.rows.length ? `Top ${result.rows.length} of ${result.groupsInTotal} ${group_by}s.` : "";
      const t = result.totals;
      const text = [
        `Sales by ${group_by}${period}: ${t.orders} orders, ${t.units} units, revenue ${t.revenue.toFixed(2)}.`,
        formatRows(result.rows),
        shown,
      ]
        .filter(Boolean)
        .join("\n");
      return { content: [{ type: "text", text }], structuredContent: { groupBy: group_by, from: from ?? null, to: to ?? null, ...result } };
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Create a new sales order for an existing customer of your company, with one or more products and quantities. Each line's price is taken from the catalog's current list price, so don't pass prices. The order, all its lines and its new order number are saved together or not at all. Before calling, confirm the customer, products and quantities with the user, because this adds a real order. Returns the order number, lines and total.",
      inputSchema: z.object({
        customer_email: z.string().trim().email().max(200).describe("The customer's email, exactly as stored."),
        order_date: isoDate.optional().describe("The order date (YYYY-MM-DD). Leave out for today."),
        items: z
          .array(
            z.object({
              product: z.string().trim().min(1).max(100).describe("The exact product name from your catalog, e.g. 'Basmati Rice 5kg'."),
              quantity: z.number().int().min(1).max(10_000).describe("How many units (1–10,000)."),
            }),
          )
          .min(1)
          .max(20)
          .describe("The order lines, each product once (1–20 lines)."),
      }),
      // Adds a row each time: not read-only, not destructive (nothing is
      // overwritten or deleted), and not idempotent (calling twice makes two orders).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customer_email, order_date, items }) => {
      const result = await query(
        (db) => createOrder(db, caller.orgId, { customerEmail: customer_email, orderDate: order_date, items }),
        true,
      );
      if (failed(result)) return result;
      const lines = result.items.map((i) => `- ${i.product}: ${i.quantity} × ${i.unitPrice.toFixed(2)} = ${i.lineTotal.toFixed(2)}`);
      const text = [
        `Created order ${result.orderNumber} for ${result.customer} on ${result.orderDate}:`,
        ...lines,
        `Total: ${result.total.toFixed(2)} (before tax).`,
      ].join("\n");
      return { content: [{ type: "text", text }], structuredContent: result };
    },
  );

  // ── Admin only: a role check at work (from step 4) ──
  // Every user can see this tool, but only a company admin may run it. The
  // role was read from the membership table for this very request, so a
  // demoted admin loses access on their next call.
  server.registerTool(
    "list_company_members",
    {
      title: "List my company's members (admins only)",
      description:
        "List the people in the signed-in user's company with their role (admin or member) and when they joined. Only company admins may use this; members get a permission error.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      if (caller.role !== "admin") {
        return toolError(
          "Forbidden (403): only company admins can list members, and you are a member. Ask an admin of your company if you need this list.",
        );
      }
      const members = await listCompanyMembers(env.DB, caller.orgId);
      const lines = members.map((m) => `- ${m.name} <${m.email}>: ${m.role}, joined ${m.joinedAt.slice(0, 10)}`);
      return {
        content: [{ type: "text", text: `${members.length} member(s) in your company:\n${lines.join("\n")}` }],
        structuredContent: { members },
      };
    },
  );

  return server;
}
