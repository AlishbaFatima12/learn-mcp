// npm run check:live -- staging|production: the checks a person can't do by
// eye, run against a DEPLOYED Worker (its real Hyperdrive, D1, tokens, queue,
// Workflow and Neon databases). RELEASE.md runs it on staging before every
// production deploy, and once on production after it. Exit 1 if any fails.
//
// Part 1, the two-user cross-tenant check over the real /mcp (test/tenancy/
// runs in the Workers runtime on every push; this proves the deployed Worker):
//   - GET / reports this package.json version; /mcp refuses no token;
//   - two NEW test users sign in through the real OAuth flow
//     (scripts/test-users.mjs), each alone in a new personal company, where
//     each is the manager; company A gets the solar sample catalogue
//     (scripts/seed-company.mjs --profile solar), company B none;
//   - A sees its 43 products, PO-1001 and its dashboard numbers; B sees none
//     of them: its stock table, orders and dashboard are empty, and asking
//     for A's order or SKU gets the same answer as asking for a missing one;
//   - B's write naming A's SKU changes nothing in A;
//   - neither sees the other in its member list or audit of events.
// Part 2, the 25-prompt eval set through the Claude API's MCP connector, as
//   user A (read-only prompts only). Needs ANTHROPIC_API_KEY in .dev.vars
//   (git-ignored) and costs a little per run, so it runs only with --evals.
//
// At the end it deletes company A's seeded rows (only that company, which
// this run created). The two test users stay in D1 (they own nothing).
//
// Needs NEON_PROJECT_ID with a signed-in Neon CLI (or NEON_API_KEY); the
// owner's connection string is fetched and never printed.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { NEON_DATABASES, environmentUrls, neonOwnerUrl, packageVersion } from "./environments.mjs";
import { callTool, connectTestUser } from "./test-users.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const environment = process.argv[2];
const withEvals = process.argv.includes("--evals");
const version = packageVersion();
const LIVE = environmentUrls()[environment];
if (!LIVE) {
  console.error("Usage: npm run check:live -- <staging|production> [--evals]");
  process.exit(1);
}

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
}

/** Deletes the stockroom rows of one company this run created (children first). */
async function removeSeededRows(orgId) {
  const client = new pg.Client({ connectionString: neonOwnerUrl(NEON_DATABASES[environment].HYPERDRIVE) });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    for (const table of ["stock_movements", "purchase_order_lines", "purchase_orders", "products", "suppliers", "categories", "company_settings", "company_playbook"]) {
      await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [orgId]);
    }
    await client.query("COMMIT");
  } finally {
    await client.end().catch(() => {});
  }
}

const sc = (r) => r.result?.structuredContent;
const textOf = (r) => r.result?.content?.[0]?.text ?? "";

async function crossTenant() {
  const home = await fetch(LIVE);
  const homeText = await home.text();
  check(`GET / reports v${version} (${environment})`, home.status === 200 && homeText.includes(`v${version} (${environment})`), homeText.slice(0, 60));
  const noToken = await fetch(new URL("/mcp", LIVE), { method: "POST" });
  check("/mcp without a token is refused", noToken.status === 401, `HTTP ${noToken.status}`);

  const a = await connectTestUser(LIVE, "live-a");
  const b = await connectTestUser(LIVE, "live-b");
  check("two test users signed in, in two different companies", a.orgId !== b.orgId);

  const seed = spawnSync(process.execPath, ["--env-file-if-exists=.env", join(root, "scripts/seed-company.mjs"), "--env", environment, "--org", a.orgId, "--profile", "solar"], { cwd: root, encoding: "utf8" });
  check("company A seeded with the solar sample catalogue", seed.status === 0, (seed.stdout || seed.stderr).trim().replace(a.orgId, "A"));

  // Stock table
  const aStock = sc(await callTool(LIVE, a.token, "list_stock", { search: "growatt" }));
  check("A finds its Growatt inverters", (aStock?.items ?? []).some((i) => i.sku === "INV-GRW-6KW"));
  const bStock = await callTool(LIVE, b.token, "list_stock");
  check("B's stock table is empty", bStock.status === 200 && sc(bStock)?.items?.length === 0);
  const bProduct = await callTool(LIVE, b.token, "get_product", { sku: "INV-GRW-6KW" });
  const bMissing = await callTool(LIVE, b.token, "get_product", { sku: "NO-SUCH-SKU" });
  check(
    "B asking for A's SKU gets the same answer as a missing SKU",
    bProduct.result?.isError === true && textOf(bProduct).replace("INV-GRW-6KW", "<sku>") === textOf(bMissing).replace("NO-SUCH-SKU", "<sku>"),
  );

  // A write from B naming A's SKU
  const before = sc(await callTool(LIVE, a.token, "get_product", { sku: "PNL-JNK-585" }))?.onHand;
  const bSale = await callTool(LIVE, b.token, "record_stock_movement", { sku: "PNL-JNK-585", kind: "sale", quantity: 1 });
  const after = sc(await callTool(LIVE, a.token, "get_product", { sku: "PNL-JNK-585" }))?.onHand;
  check("B's sale naming A's SKU is refused and A's stock is unchanged", bSale.result?.isError === true && typeof before === "number" && before === after, `A before ${before}, after ${after}`);

  // Purchase-order card
  const aPo = await callTool(LIVE, a.token, "get_purchase_order", { po_number: "PO-1001" });
  check("A opens its purchase order PO-1001", aPo.result && !aPo.result.isError && sc(aPo)?.supplier === "Sunrise Solar Distributors");
  const bPo = await callTool(LIVE, b.token, "get_purchase_order", { po_number: "PO-1001" });
  const bNone = await callTool(LIVE, b.token, "get_purchase_order", { po_number: "PO-999999" });
  check("B asking for PO-1001 gets 'no purchase order', worded like a missing one", bPo.result?.isError === true && textOf(bPo).replace("PO-1001", "<n>") === textOf(bNone).replace("PO-999999", "<n>"));
  const bOrders = sc(await callTool(LIVE, b.token, "list_purchase_orders", {}));
  check("B's order list is empty", bOrders?.orders?.length === 0);

  // Reorder form and KPI dashboard
  const aForm = sc(await callTool(LIVE, a.token, "open_reorder_form"));
  check("A's reorder form suggests its own low items", (aForm?.suggestions?.length ?? 0) > 0);
  const bForm = sc(await callTool(LIVE, b.token, "open_reorder_form"));
  check("B's reorder form has no suggestions or suppliers", bForm?.suggestions?.length === 0 && bForm?.suppliers?.length === 0);
  const aKpi = sc(await callTool(LIVE, a.token, "show_inventory_dashboard"));
  const bKpi = sc(await callTool(LIVE, b.token, "show_inventory_dashboard"));
  check("A's dashboard shows its stock value and sales", (aKpi?.stockValue ?? 0) > 0 && (aKpi?.salesThisMonth ?? 0) > 0);
  check("B's dashboard shows none of A's numbers", bKpi?.stockValue === 0 && bKpi?.salesThisMonth === 0 && bKpi?.openOrders === 0, JSON.stringify({ stockValue: bKpi?.stockValue, openOrders: bKpi?.openOrders }));

  // Members and events
  const emails = (r) => (sc(r)?.members ?? []).map((m) => m.email);
  check("A's member list is only A", JSON.stringify(emails(await callTool(LIVE, a.token, "list_company_members"))) === JSON.stringify([a.email]));
  check("B's member list is only B", JSON.stringify(emails(await callTool(LIVE, b.token, "list_company_members"))) === JSON.stringify([b.email]));
  await callTool(LIVE, b.token, "subscribe_to_events", { event: "stock.low" });
  const bEvents = sc(await callTool(LIVE, b.token, "list_recent_events"));
  check("B's alert inbox holds none of A's events", (bEvents?.events ?? []).length === 0);

  return { a };
}

function runEvals(a) {
  const run = spawnSync(process.execPath, ["--env-file-if-exists=.dev.vars", join(root, "scripts/run-evals.mjs")], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, EVAL_MCP_URL: new URL("/mcp", LIVE).href, EVAL_MCP_TOKEN: a.token },
  });
  if (run.status !== 0) return check("the eval set finished", false, `exit ${run.status}`);
  const got = JSON.parse(readFileSync(join(root, "evals/results-auto.json"), "utf8"));
  check("eval part 2 ran through the MCP connector", Boolean(got.connector), got.connector ? `${got.connector.passed}/${got.connector.total} passed` : "");
  console.log(`Evals: choice ${got.choice.passed}/${got.choice.total}${got.connector ? `, connector ${got.connector.passed}/${got.connector.total}` : ""} (evals/results-auto.md).`);
}

async function main() {
  console.log(`Live check on ${LIVE}, v${version}`);
  let seeded;
  try {
    seeded = await crossTenant();
    if (withEvals) runEvals(seeded.a);
  } catch (error) {
    check("check ran to the end", false, error instanceof Error ? error.message : String(error));
  } finally {
    if (seeded) await removeSeededRows(seeded.a.orgId).catch((e) => console.log(`Couldn't remove company A's test rows: ${e.message}`));
  }
  const failed = results.filter((r) => !r.ok);
  console.log(failed.length ? `Live check FAILED: ${failed.length} of ${results.length} checks.` : `Live check passed: ${results.length} checks${withEvals ? "" : " (evals not run)"}.`);
  process.exit(failed.length ? 1 : 0);
}

main();
