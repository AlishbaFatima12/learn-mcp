import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { listCompanyMembers } from "./company";
import { withReadOnlyDb } from "./db";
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
 * Every query runs with the caller's company as its first parameter, as the
 * read-only database user, so no tool can see or change another company's data.
 */
export function createServer(env: Env, caller: Caller): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-05", version: "1.0.0" });

  /** Runs read-only work for this caller, turning database failures into a readable tool error. */
  async function query<T>(work: Parameters<typeof withReadOnlyDb<T>>[1]): Promise<T | ReturnType<typeof toolError>> {
    try {
      return await withReadOnlyDb(env.DATABASE_URL, work);
    } catch (error) {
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
