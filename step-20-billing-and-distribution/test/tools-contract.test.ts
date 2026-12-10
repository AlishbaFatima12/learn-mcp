import { describe, expect, it } from "vitest";
import dashboardSet from "../evals/dashboard.json";
import evalSet from "../evals/tool-choice.json";
import { callMcp, signUp, tokenFor } from "./helpers";

// Step 17: the tool set is a contract with the model. A reworded description
// can make Claude or ChatGPT stop choosing a tool while every other test
// passes, so this test:
//  1. keeps evals/tools.snapshot.json equal to what tools/list really returns
//     (name, title, description, input schema, annotations, widget). A
//     changed description fails here until the snapshot is updated on
//     purpose (`npm test -- test/tools-contract.test.ts -u`), and the diff
//     says exactly what the model will see differently: then run `npm run evals`.
//  2. checks the eval set still fits the tools: every expected tool exists,
//     and every expected argument is a field of that tool's input schema.
// The eval script (scripts/run-evals.mjs) sends this same snapshot to the
// Claude API as the tool definitions for the choice-only run.

interface EvalCase {
  id: string;
  expected_tool: string | null;
  expected_args?: Record<string, unknown>;
  expected_widget?: string | null;
}

async function listTools() {
  const user = await signUp("Contract");
  const token = await tokenFor(user);
  const { tools } = await callMcp(token, "tools/list");
  return (tools as any[])
    .map((t) => ({
      name: t.name,
      title: t.title,
      description: t.description,
      inputSchema: t.inputSchema,
      annotations: t.annotations,
      widget: t._meta?.ui?.resourceUri ?? null,
    }))
    .sort((x, y) => x.name.localeCompare(y.name));
}

describe("tool contract", () => {
  it("tools/list matches evals/tools.snapshot.json (update on purpose with -u, then run the evals)", async () => {
    const tools = await listTools();
    await expect(`${JSON.stringify(tools, null, 2)}\n`).toMatchFileSnapshot("../evals/tools.snapshot.json");
  });

  it("every eval case names a real tool, real argument names and the tool's own widget", async () => {
    const tools = new Map((await listTools()).map((t) => [t.name, t]));
    const cases = (evalSet as { cases: EvalCase[] }).cases;
    expect(cases.length).toBeGreaterThanOrEqual(30);
    // Step 19: the dashboard's 20 intents, each with its expected tool and widget.
    const dashboard = (dashboardSet as { cases: EvalCase[] }).cases;
    expect(dashboard.length).toBeGreaterThanOrEqual(20);
    for (const c of [...cases, ...dashboard]) {
      if (c.expected_tool === null) continue; // a prompt that should call no tool
      const tool = tools.get(c.expected_tool);
      expect(tool, `${c.id}: no tool ${c.expected_tool}`).toBeDefined();
      const fields = Object.keys(tool!.inputSchema?.properties ?? {});
      for (const arg of Object.keys(c.expected_args ?? {})) expect(fields, `${c.id}: ${c.expected_tool} has no argument ${arg}`).toContain(arg);
      if (c.expected_widget !== undefined) expect(tool!.widget, `${c.id}: widget`).toBe(c.expected_widget);
    }
  });
});
