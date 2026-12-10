// npm run check:live: the checks a person can't do by eye, run against the
// DEPLOYED step 20 Worker (its real Hyperdrive, D1, tokens and Neon databases).
// Step 18 ran this as the staging release gate; steps 19 and 20 have one
// production Worker, so it runs there. It fails (exit 1) if any check fails.
//
// Part 1, cross-tenant check over the real /mcp (test/tenancy/ runs in the
// Workers runtime on every push; this proves the deployed Worker):
//   - GET / reports this package.json version;
//   - two NEW test users sign in through the real OAuth flow
//     (scripts/test-users.mjs), each alone in a new personal company; company A
//     gets the sample sales data (scripts/seed-company.mjs), company B none;
//   - A sees its orders, SO-1042 and its KPIs; B sees none of them, and B's
//     dashboard (every sales panel) and KPI card are empty;
//   - neither sees the other in its member list; /mcp refuses no token;
//   - (step 20) both new companies are on Free, and get_my_plan shows each
//     one exactly its own calls, so usage is counted per company; an
//     unsigned POST to /stripe/webhook is refused and changes nothing.
// Part 2, the evals through the Claude API's MCP connector, as user A:
//   the step 17 set (evals/tool-choice.json -> evals/results-auto.md) and the
//   step 19 dashboard set (evals/dashboard.json -> evals/dashboard-results-auto.md).
//   Needs ANTHROPIC_API_KEY in .dev.vars (git-ignored); costs a little per run.
// --skip-evals runs part 1 only.
//
// At the end it deletes company A's seeded sales rows (only that company,
// which this run created). The two test users stay in D1 (they own nothing).
//
// Needs the owner's connection string for the shared database (step20):
// LIVE_OWNER_URL, or else NEON_PROJECT_ID with a signed-in Neon CLI (or
// NEON_API_KEY), from which it is fetched and never printed.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { environmentUrls, packageVersion } from "./environments.mjs";
import { NEON_BRANCH, NEON_DATABASES } from "./environments.mjs";
import { callTool, connectTestUser } from "./test-users.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const skipEvals = process.argv.includes("--skip-evals");
const version = packageVersion();

const urls = environmentUrls();
const LIVE = process.env.LIVE_URL ?? urls.production;
const SHARED_DB = NEON_DATABASES.production.HYPERDRIVE;

function liveOwnerUrl() {
  if (process.env.LIVE_OWNER_URL) return process.env.LIVE_OWNER_URL;
  if (!process.env.NEON_PROJECT_ID) throw new Error("Set LIVE_OWNER_URL, or NEON_PROJECT_ID with NEON_API_KEY (or a signed-in Neon CLI).");
  const cli = join(dirname(require.resolve("neon/package.json")), "dist", "cli.js");
  const r = spawnSync(process.execPath, [cli, "connection-string", NEON_BRANCH, "--database-name", SHARED_DB, "--project-id", process.env.NEON_PROJECT_ID], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`Neon connection string for ${SHARED_DB}: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
  const url = new URL(r.stdout.trim());
  url.searchParams.delete("channel_binding");
  url.searchParams.set("sslmode", "verify-full");
  return url.href;
}

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
}

/** Deletes the sales rows of one company this run created (children first). */
async function removeSeededRows(ownerUrl, orgId) {
  const client = new pg.Client({ connectionString: ownerUrl });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    for (const table of ["order_items", "orders", "products", "categories", "customers", "staging.flat_sales"]) {
      await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [orgId]);
    }
    await client.query("COMMIT");
  } finally {
    await client.end().catch(() => {});
  }
}

async function crossTenant() {
  const home = await fetch(LIVE);
  const homeText = await home.text();
  check(`GET / reports v${version}`, home.status === 200 && homeText.includes(`v${version} (production)`), homeText.slice(0, 40));

  const noToken = await fetch(new URL("/mcp", LIVE), { method: "POST" });
  check("/mcp without a token is refused", noToken.status === 401, `HTTP ${noToken.status}`);

  const a = await connectTestUser(LIVE, "ci-a");
  const b = await connectTestUser(LIVE, "ci-b");
  check("two test users signed in, in two different companies", a.orgId !== b.orgId);

  const ownerUrl = liveOwnerUrl();
  const seed = spawnSync(process.execPath, [join(root, "scripts/seed-company.mjs"), "--org", a.orgId], { encoding: "utf8", env: { ...process.env, DATABASE_OWNER_URL: ownerUrl } });
  check("company A seeded with the sample sales data", seed.status === 0, (seed.stdout || seed.stderr).trim().replace(a.orgId, "A"));

  const aOrders = await callTool(LIVE, a.token, "list_orders", { limit: 5 });
  check("A sees its own orders", (aOrders.result?.structuredContent?.orders?.length ?? 0) > 0);
  const aOne = await callTool(LIVE, a.token, "get_order", { order_number: "SO-1042" });
  check("A can open its order SO-1042", aOne.result && !aOne.result.isError);

  const bOrders = await callTool(LIVE, b.token, "list_orders", { limit: 5 });
  check("B sees none of A's orders", bOrders.status === 200 && bOrders.result?.structuredContent?.orders?.length === 0);
  const bOne = await callTool(LIVE, b.token, "get_order", { order_number: "SO-1042" });
  check("B asking for A's order SO-1042 gets 'no order'", bOne.result?.isError === true);
  const bSummary = await callTool(LIVE, b.token, "get_sales_summary", { group_by: "month" });
  check("B's sales summary has no orders", JSON.stringify(bSummary.result?.content ?? "").includes("No orders"));

  const aMembers = await callTool(LIVE, a.token, "list_company_members");
  const bMembers = await callTool(LIVE, b.token, "list_company_members");
  const emails = (r) => (r.result?.structuredContent?.members ?? []).map((m) => m.email);
  check("A's member list is only A", JSON.stringify(emails(aMembers)) === JSON.stringify([a.email]));
  check("B's member list is only B", JSON.stringify(emails(bMembers)) === JSON.stringify([b.email]));

  // Step 19: the dashboard. A's numbers are real; B's every sales panel is empty.
  const year = { from: "2026-01-01", to: "2026-12-31" };
  const aKpis = await callTool(LIVE, a.token, "get_sales_kpis", year);
  check("A's KPI card shows its revenue", (aKpis.result?.structuredContent?.revenue ?? 0) > 0);
  const bKpis = await callTool(LIVE, b.token, "get_sales_kpis", year);
  check("B's KPI card shows none of A's sales", bKpis.result?.structuredContent?.revenue === 0 && bKpis.result?.structuredContent?.topProduct === null);
  const sales = ["kpis", "trend", "top_products", "top_customers", "recent_orders"];
  const aBoard = (await callTool(LIVE, a.token, "show_sales_dashboard", { panels: sales, ...year })).result?.structuredContent?.data;
  check("A's dashboard shows its top products and latest orders", (aBoard?.top_products?.rows?.length ?? 0) > 0 && (aBoard?.recent_orders?.length ?? 0) > 0);
  // A dashboard holds at most 6 panels, so B's 7 are asked for in two screens.
  const bSales = (await callTool(LIVE, b.token, "show_sales_dashboard", { panels: sales, ...year })).result?.structuredContent?.data;
  const bWork = (await callTool(LIVE, b.token, "show_sales_dashboard", { panels: ["imports", "reports"] })).result?.structuredContent?.data;
  check(
    "B's dashboard shows none of A's data in any panel",
    bSales?.kpis?.revenue === 0 && bSales?.trend?.rows?.length === 0 && bSales?.top_products?.rows?.length === 0 && bSales?.top_customers?.rows?.length === 0 && bSales?.recent_orders?.length === 0 && bWork?.imports?.length === 0 && bWork?.reports?.length === 0,
    bSales && bWork ? "" : "a dashboard call failed",
  );

  // Step 20: usage is counted per company. Every tool call above cost its
  // company 1 unit (get_my_plan itself is free): A made 5 calls, B made 7.
  const aPlan = (await callTool(LIVE, a.token, "get_my_plan")).result?.structuredContent;
  const bPlan = (await callTool(LIVE, b.token, "get_my_plan")).result?.structuredContent;
  check("both new companies are on Free", aPlan?.plan?.id === "free" && bPlan?.plan?.id === "free");
  check("each company's usage counts only its own calls (A 5, B 7)", aPlan?.usage?.used === 5 && bPlan?.usage?.used === 7, `A ${aPlan?.usage?.used}, B ${bPlan?.usage?.used}`);
  const forged = await fetch(new URL("/stripe/webhook", LIVE), {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": `t=${Math.floor(Date.now() / 1000)},v1=${"0".repeat(64)}` },
    body: JSON.stringify({ id: "evt_forged", type: "checkout.session.completed", livemode: false, created: 0, data: { object: { id: "cs_forged", metadata: { org_id: b.orgId } } } }),
  });
  // 400 once Stripe is set up (bad signature); 503 before, when there is no signing secret yet.
  check("an unsigned Stripe webhook is refused", forged.status === 400 || forged.status === 503, `HTTP ${forged.status}`);
  const bAfter = (await callTool(LIVE, b.token, "get_my_plan")).result?.structuredContent;
  check("B is still on Free after the forged webhook", bAfter?.plan?.id === "free");

  return { a, ownerUrl };
}

function runEvals(a) {
  for (const set of ["tool-choice", "dashboard"]) {
    const run = spawnSync(process.execPath, ["--env-file-if-exists=.dev.vars", join(root, "scripts/run-evals.mjs"), `--set=${set}`], {
      cwd: root,
      stdio: "inherit",
      env: { ...process.env, EVAL_MCP_URL: new URL("/mcp", LIVE).href, EVAL_MCP_TOKEN: a.token },
    });
    if (run.status !== 0) {
      check(`eval ${set} finished`, false, `exit ${run.status}`);
      continue;
    }
    const file = set === "dashboard" ? "evals/dashboard-results-auto.json" : "evals/results-auto.json";
    const got = JSON.parse(readFileSync(join(root, file), "utf8"));
    check(`eval ${set} part 2 ran through the MCP connector`, Boolean(got.connector), got.connector ? `${got.connector.passed}/${got.connector.total} passed` : "");
    console.log(`Eval ${set}: choice ${got.choice.passed}/${got.choice.total}${got.connector ? `, connector ${got.connector.passed}/${got.connector.total}` : ""} (${file.replace(".json", ".md")}).`);
  }
}

async function main() {
  console.log(`Live check on ${LIVE}, v${version}`);
  let seeded;
  try {
    seeded = await crossTenant();
    if (!skipEvals) runEvals(seeded.a);
  } catch (error) {
    check("gate ran to the end", false, error instanceof Error ? error.message : String(error));
  } finally {
    if (seeded) await removeSeededRows(seeded.ownerUrl, seeded.a.orgId).catch((e) => console.log(`Couldn't remove company A's test rows: ${e.message}`));
  }
  const failed = results.filter((r) => !r.ok);
  console.log(failed.length ? `Live check FAILED: ${failed.length} of ${results.length} checks.` : `Live check passed: ${results.length} checks${skipEvals ? " (evals skipped)" : ""}.`);
  process.exit(failed.length ? 1 : 0);
}

main();
