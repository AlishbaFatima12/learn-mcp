// npm run evals: does the model choose the right tool, with the right
// arguments, for realistic requests? (Step 17; book lesson 17.6.)
//
// Two parts, both through the Claude API, both writing evals/results-auto.md:
//
// 1. Choice only (all 30 prompts in evals/tool-choice.json). The tool
//    definitions are the server's real tools/list: from the live server when
//    EVAL_MCP_URL and EVAL_MCP_TOKEN are set, otherwise from
//    evals/tools.snapshot.json, which test/tools-contract.test.ts keeps equal
//    to tools/list. Each prompt goes to the Messages API with those tools;
//    the script reads the tool_use block Claude returns (name and input) and
//    runs nothing. The widget is the chosen tool's ui resource.
// 2. Through the MCP connector (only the prompts marked connector: true, and
//    only when EVAL_MCP_URL and EVAL_MCP_TOKEN are set). The live server is
//    attached with mcp_servers and an mcp_toolset that ALLOWS ONLY the tools
//    whose annotations say readOnlyHint, so nothing can be written even if
//    the model picks a write tool. The script reads the mcp_tool_use and
//    mcp_tool_result blocks. The connector returns no widgets: those are
//    checked in the manual pass (evals/results-manual.md).
//
// Needs Claude API credentials: `ant auth login`, or ANTHROPIC_API_KEY in
// .dev.vars (git-ignored). Every run costs a little (about 40 requests).
//
//   npm run evals                 # both parts (part 2 only with a token)
//   npm run evals -- --set=dashboard   # step 19: the 20 dashboard prompts (evals/dashboard.json)
//   npm run evals -- --only=whats-new,report-status
//   npm run evals:check           # no API calls: the eval set fits the tools (CI runs this)
//
// EVAL_MODEL picks the model (default claude-opus-5-5). No server-side
// fallback model is set on purpose: a fallback would make another model's
// choice count as this model's.

import Anthropic from "@anthropic-ai/sdk";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const MODEL = process.env.EVAL_MODEL ?? "claude-opus-5-5";
const MCP_URL = process.env.EVAL_MCP_URL;
const MCP_TOKEN = process.env.EVAL_MCP_TOKEN;
const args = process.argv.slice(2);
const only = args.find((a) => a.startsWith("--only="))?.slice(7).split(",");

// Step 19: today's date, as Claude and ChatGPT give it, so "last quarter" has one meaning.
const SYSTEM =
  `Today is ${new Date().toISOString().slice(0, 10)}. ` +
  "You are Stockroom's sales assistant for a small distributor. The signed-in user is a sales manager or staff member of one company. " +
  "Use the company's tools to answer. Call the one tool that best fits the request; if no tool fits, answer without one.";

// Step 19: a second eval set, the dashboard's 20 intents, each with the tool
// and widget it should produce. Each set writes its own results file.
const SETS = {
  "tool-choice": { file: "evals/tool-choice.json", minimum: 30, results: "evals/results-auto" },
  dashboard: { file: "evals/dashboard.json", minimum: 20, results: "evals/dashboard-results-auto" },
};
const setName = args.find((a) => a.startsWith("--set="))?.slice(6) ?? "tool-choice";
const SET = SETS[setName];
if (!SET) throw new Error(`Unknown eval set ${setName}: use ${Object.keys(SETS).join(" or ")}.`);
const evalSet = JSON.parse(readFileSync(join(root, SET.file), "utf8"));
const cases = evalSet.cases.filter((c) => !only || only.includes(c.id));

/** The server's tools: live tools/list when a token is set, else the snapshot the contract test keeps current. */
async function loadTools() {
  if (MCP_URL && MCP_TOKEN) {
    const response = await fetch(MCP_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${MCP_TOKEN}`,
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/list",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } },
      }),
    });
    if (!response.ok) throw new Error(`tools/list on ${MCP_URL}: ${response.status}`);
    const text = await response.text();
    const json = JSON.parse(text.startsWith("{") ? text : text.split("\n").filter((l) => l.startsWith("data:")).at(-1).slice(5));
    return {
      source: `tools/list on ${MCP_URL}`,
      tools: json.result.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations, widget: t._meta?.ui?.resourceUri ?? null })),
    };
  }
  return { source: "evals/tools.snapshot.json (tools/list in the test runtime)", tools: JSON.parse(readFileSync(join(root, "evals/tools.snapshot.json"), "utf8")) };
}

/** Do the arguments Claude chose include the expected ones? Strings compare case-insensitively. */
function argsMatch(expected = {}, actual = {}) {
  const misses = [];
  for (const [key, want] of Object.entries(expected)) {
    const got = actual?.[key];
    // Step 19: a list (the dashboard's panels) matches as a set, in any order.
    const sorted = (v) => (Array.isArray(v) ? JSON.stringify([...v].map(String).sort()) : JSON.stringify(v));
    const same = typeof want === "string" && typeof got === "string" ? want.toLowerCase() === got.toLowerCase() : sorted(want) === sorted(got);
    if (!same) misses.push(`${key}=${JSON.stringify(got)}`);
  }
  return misses;
}

const toolOk = (c, name) => name === c.expected_tool || (c.also_ok ?? []).includes(name);

/** --check: the eval set fits the tools, without calling any model. */
function check(tools) {
  const byName = new Map(tools.map((t) => [t.name, t]));
  const problems = [];
  if (evalSet.cases.length < SET.minimum) problems.push(`only ${evalSet.cases.length} cases; the step asks for ${SET.minimum}`);
  const ids = new Set();
  for (const c of evalSet.cases) {
    if (ids.has(c.id)) problems.push(`${c.id}: duplicate id`);
    ids.add(c.id);
    for (const name of [c.expected_tool, ...(c.also_ok ?? [])]) {
      if (name !== null && !byName.has(name)) problems.push(`${c.id}: no tool ${name}`);
    }
    const tool = byName.get(c.expected_tool);
    if (!tool) continue;
    for (const key of Object.keys(c.expected_args ?? {})) {
      if (!(key in (tool.inputSchema?.properties ?? {}))) problems.push(`${c.id}: ${tool.name} has no argument ${key}`);
    }
    if (c.expected_widget !== undefined && c.expected_widget !== tool.widget) problems.push(`${c.id}: ${tool.name} shows ${tool.widget}, not ${c.expected_widget}`);
    if (c.connector && tool.annotations?.readOnlyHint !== true) problems.push(`${c.id}: connector run allows read-only tools only, and ${tool.name} isn't one`);
  }
  return problems;
}

/** The MCP inputSchema as a Messages API input_schema ($schema removed). */
function inputSchema(schema) {
  const { $schema: _ignored, ...rest } = schema ?? { type: "object", properties: {} };
  return rest;
}

async function choiceOnly(client, tools) {
  const definitions = tools.map((t) => ({ name: t.name, description: t.description, input_schema: inputSchema(t.inputSchema) }));
  const widgetOf = new Map(tools.map((t) => [t.name, t.widget]));
  const rows = [];
  for (const c of cases) {
    const response = await client.messages.create({
      model: MODEL,
      max_tokens: 4096,
      system: SYSTEM,
      tools: definitions,
      tool_choice: { type: "auto" },
      messages: [{ role: "user", content: c.prompt }],
    });
    // The model's choice is the first tool_use content block (name + input), never parsed from text.
    const use = response.content.find((b) => b.type === "tool_use");
    const chosen = use?.name ?? null;
    const misses = use ? argsMatch(c.expected_args, use.input) : [];
    const widget = chosen ? (widgetOf.get(chosen) ?? null) : null;
    const pass =
      response.stop_reason !== "refusal" &&
      (c.expected_tool === null ? chosen === null : toolOk(c, chosen) && (chosen !== c.expected_tool || misses.length === 0));
    rows.push({ id: c.id, expected: c.expected_tool, chosen, args: misses.length ? misses.join("; ") : "ok", widget, pass, stop: response.stop_reason });
    console.log(`${pass ? "PASS" : "FAIL"} ${c.id}: chose ${chosen}${misses.length ? ` (${misses.join("; ")})` : ""}`);
  }
  return rows;
}

async function throughConnector(client, tools) {
  // Allowlist: only read-only tools are enabled, so the live server is never written to.
  const readOnly = tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name);
  const rows = [];
  for (const c of cases.filter((x) => x.connector)) {
    const response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 8192,
      betas: ["mcp-client-2025-11-20"],
      system: SYSTEM,
      mcp_servers: [{ type: "url", url: MCP_URL, name: "stockroom", authorization_token: MCP_TOKEN }],
      tools: [
        {
          type: "mcp_toolset",
          mcp_server_name: "stockroom",
          default_config: { enabled: false },
          configs: Object.fromEntries(readOnly.map((name) => [name, { enabled: true }])),
        },
      ],
      messages: [{ role: "user", content: c.prompt }],
    });
    const use = response.content.find((b) => b.type === "mcp_tool_use");
    const result = use ? response.content.find((b) => b.type === "mcp_tool_result" && b.tool_use_id === use.id) : undefined;
    const chosen = use?.name ?? null;
    const misses = use ? argsMatch(c.expected_args, use.input) : [];
    const ran = result ? (result.is_error ? "error" : "ok") : "not run";
    const pass = toolOk(c, chosen) && (chosen !== c.expected_tool || misses.length === 0) && ran === "ok";
    rows.push({ id: c.id, expected: c.expected_tool, chosen, args: misses.length ? misses.join("; ") : "ok", ran, pass });
    console.log(`${pass ? "PASS" : "FAIL"} connector ${c.id}: ${chosen} (${ran})`);
  }
  return rows;
}

function table(rows, columns) {
  const head = `| ${columns.join(" | ")} |\n| ${columns.map(() => "---").join(" | ")} |`;
  return `${head}\n${rows.map((r) => `| ${columns.map((k) => String(r[k] ?? "").replaceAll("|", "\\|")).join(" | ")} |`).join("\n")}`;
}

async function main() {
  const { source, tools } = await loadTools();
  const problems = check(tools);
  if (args.includes("--check")) {
    if (problems.length) {
      console.error(`The eval set doesn't fit the tools (${source}):\n- ${problems.join("\n- ")}`);
      process.exit(1);
    }
    console.log(`OK: ${SET.file}: ${evalSet.cases.length} cases fit ${tools.length} tools (${source}).`);
    return;
  }
  if (problems.length) throw new Error(`Fix the eval set first:\n- ${problems.join("\n- ")}`);

  const client = new Anthropic();
  const started = new Date().toISOString();
  console.log(`Model ${MODEL}, tools from ${source}`);
  let choice;
  try {
    choice = await choiceOnly(client, tools);
  } catch (error) {
    if (error instanceof Anthropic.AuthenticationError) {
      console.error("No working Claude API credentials: run `ant auth login`, or put ANTHROPIC_API_KEY in .dev.vars (git-ignored).");
      process.exit(1);
    }
    throw error;
  }
  const connector = MCP_URL && MCP_TOKEN ? await throughConnector(client, tools) : null;

  const passed = (rows) => `${rows.filter((r) => r.pass).length} of ${rows.length}`;
  const report = [
    `# Automated eval results (${SET.file})`,
    "",
    `Written by \`npm run evals\` on ${started}. Model \`${MODEL}\`. Tool definitions from ${source}.`,
    "",
    `## Part 1: choice only (${passed(choice)} passed)`,
    "",
    "Claude saw the tool definitions and each prompt; nothing ran. `args` lists expected arguments it got wrong; `widget` is the chosen tool's widget.",
    "",
    table(choice, ["id", "expected", "chosen", "args", "widget", "pass"]),
    "",
    connector
      ? `## Part 2: through the MCP connector (${passed(connector)} passed)\n\nThe live server was attached with only its read-only tools enabled. \`ran\` is whether the server answered without an error. No widgets here: see the manual pass.\n\n${table(connector, ["id", "expected", "chosen", "args", "ran", "pass"])}\n`
      : "## Part 2: through the MCP connector\n\nNot run: set EVAL_MCP_URL and EVAL_MCP_TOKEN (an access token for a test user of the live server) to run it.\n",
  ].join("\n");
  writeFileSync(join(root, `${SET.results}.md`), report);
  // Step 18: the same counts as JSON, for the release gate (scripts/staging-gate.mjs),
  // which compares them with evals/eval-baseline.json. Git-ignored: a run's output.
  const counts = (rows) => (rows ? { passed: rows.filter((r) => r.pass).length, total: rows.length, failed: rows.filter((r) => !r.pass).map((r) => r.id) } : null);
  writeFileSync(
    join(root, `${SET.results}.json`),
    `${JSON.stringify({ written: started, model: MODEL, source, choice: counts(choice), connector: counts(connector) }, null, 2)}\n`,
  );
  console.log(`Wrote ${SET.results}.md: part 1 ${passed(choice)}${connector ? `, part 2 ${passed(connector)}` : ""}.`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
