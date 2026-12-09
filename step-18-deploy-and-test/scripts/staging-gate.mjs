// npm run gate:staging: the release gate, run against the DEPLOYED staging
// Worker before anyone may approve production (CI's "staging-gate" job, and
// RELEASE.md by hand). It fails (exit 1) if any check fails.
//
// Part 1, cross-tenant check over the real staging /mcp (the in-runtime
// cross-tenant suite in test/tenancy/ runs on every push; this proves the
// deployed Worker, with its real Hyperdrive, D1 and tokens, keeps companies apart):
//   - GET / reports this package.json version and "staging", so the gate
//     tests the release that was just deployed, not an older one;
//   - two NEW users sign in through the real OAuth flow (scripts/staging-users.mjs),
//     each in a personal company of their own; company A gets the sample sales
//     data (scripts/seed-company.mjs), company B gets none;
//   - A sees its orders and order SO-1042; B sees no orders, B asking for
//     SO-1042 gets "no order", and neither sees the other in its member list;
//   - /mcp refuses a request without a token, and PRODUCTION refuses A's
//     staging token (401): environments share no sign-in, so a staging user
//     or token can never reach production's companies.
// Part 2, the step 17 eval (scripts/run-evals.mjs) against staging: tool
// definitions from staging's live tools/list and the read-only connector run
// as user A. It blocks the release if fewer cases pass than evals/eval-baseline.json.
// Needs ANTHROPIC_API_KEY (a CI secret, or .dev.vars locally); costs a little per run.
// --skip-evals runs part 1 only.
//
// At the end it deletes company A's seeded sales rows (only that company,
// which this run created), so staging doesn't grow by 151 orders a run. The
// two test users stay in staging's D1 (they own nothing).
//
// Needs the owner's connection string for staging's shared database
// (step18_staging): STAGING_OWNER_URL, or else NEON_API_KEY / a signed-in
// Neon CLI plus NEON_PROJECT_ID, from which it is fetched and never printed.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { environmentUrls, packageVersion } from "./environments.mjs";
import { callTool, connectTestUser } from "./staging-users.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const skipEvals = process.argv.includes("--skip-evals");
const version = packageVersion();

const urls = environmentUrls();
const STAGING = process.env.STAGING_URL ?? urls.staging;
const PRODUCTION = process.env.PRODUCTION_URL ?? urls.production;

function stagingOwnerUrl() {
  if (process.env.STAGING_OWNER_URL) return process.env.STAGING_OWNER_URL;
  if (!process.env.NEON_PROJECT_ID) throw new Error("Set STAGING_OWNER_URL, or NEON_PROJECT_ID with NEON_API_KEY (or a signed-in Neon CLI).");
  const cli = join(dirname(require.resolve("neon/package.json")), "dist", "cli.js");
  const r = spawnSync(process.execPath, [cli, "connection-string", "step-13", "--database-name", "step18_staging", "--project-id", process.env.NEON_PROJECT_ID], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`Neon connection string for step18_staging: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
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
  const home = await fetch(STAGING);
  const homeText = await home.text();
  check(`GET / on staging reports v${version} (staging)`, home.status === 200 && homeText.includes(`v${version} (staging)`), homeText.slice(0, 40));

  const noToken = await fetch(new URL("/mcp", STAGING), { method: "POST" });
  check("staging /mcp without a token is refused", noToken.status === 401, `HTTP ${noToken.status}`);

  const a = await connectTestUser(STAGING, "ci-a");
  const b = await connectTestUser(STAGING, "ci-b");
  check("two test users signed in, in two different companies", a.orgId !== b.orgId);

  const ownerUrl = stagingOwnerUrl();
  const seed = spawnSync(process.execPath, [join(root, "scripts/seed-company.mjs"), "--org", a.orgId], { encoding: "utf8", env: { ...process.env, DATABASE_OWNER_URL: ownerUrl } });
  check("company A seeded with the sample sales data", seed.status === 0, (seed.stdout || seed.stderr).trim().replace(a.orgId, "A"));

  const aOrders = await callTool(STAGING, a.token, "list_orders", { limit: 5 });
  check("A sees its own orders", (aOrders.result?.structuredContent?.orders?.length ?? 0) > 0);
  const aOne = await callTool(STAGING, a.token, "get_order", { order_number: "SO-1042" });
  check("A can open its order SO-1042", aOne.result && !aOne.result.isError);

  const bOrders = await callTool(STAGING, b.token, "list_orders", { limit: 5 });
  check("B sees none of A's orders", bOrders.status === 200 && bOrders.result?.structuredContent?.orders?.length === 0);
  const bOne = await callTool(STAGING, b.token, "get_order", { order_number: "SO-1042" });
  check("B asking for A's order SO-1042 gets 'no order'", bOne.result?.isError === true);
  const bSummary = await callTool(STAGING, b.token, "get_sales_summary", { group_by: "month" });
  check("B's sales summary has no orders", JSON.stringify(bSummary.result?.content ?? "").includes("No orders"));

  const aMembers = await callTool(STAGING, a.token, "list_company_members");
  const bMembers = await callTool(STAGING, b.token, "list_company_members");
  const emails = (r) => (r.result?.structuredContent?.members ?? []).map((m) => m.email);
  check("A's member list is only A", JSON.stringify(emails(aMembers)) === JSON.stringify([a.email]));
  check("B's member list is only B", JSON.stringify(emails(bMembers)) === JSON.stringify([b.email]));

  const crossEnv = await callTool(PRODUCTION, a.token, "list_orders", { limit: 1 });
  check("production refuses a staging token (environments share no sign-in)", crossEnv.status === 401, `HTTP ${crossEnv.status}`);

  return { a, ownerUrl };
}

function evalGate(a) {
  const run = spawnSync(process.execPath, ["--env-file-if-exists=.dev.vars", join(root, "scripts/run-evals.mjs")], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, EVAL_MCP_URL: new URL("/mcp", STAGING).href, EVAL_MCP_TOKEN: a.token },
  });
  if (run.status !== 0) {
    check("eval run on staging finished", false, `exit ${run.status}`);
    return;
  }
  const got = JSON.parse(readFileSync(join(root, "evals/results-auto.json"), "utf8"));
  const base = JSON.parse(readFileSync(join(root, "evals/eval-baseline.json"), "utf8"));
  if (got.model !== base.model) console.log(`Note: the baseline was measured with ${base.model}, this run used ${got.model}.`);
  const rate = (x) => x.passed / x.total;
  check(
    `eval part 1 (choice): ${got.choice.passed}/${got.choice.total}, baseline ${base.choice.passed}/${base.choice.total}`,
    rate(got.choice) >= rate(base.choice),
    got.choice.failed.length ? `failed: ${got.choice.failed.join(", ")}` : "",
  );
  if (!got.connector) {
    check("eval part 2 (MCP connector) ran against staging", false);
  } else if (!base.connector) {
    console.log(`Eval part 2 (connector): ${got.connector.passed}/${got.connector.total}. No baseline recorded yet, so it doesn't gate; record it in evals/eval-baseline.json on purpose (RELEASE.md).`);
  } else {
    check(
      `eval part 2 (connector): ${got.connector.passed}/${got.connector.total}, baseline ${base.connector.passed}/${base.connector.total}`,
      rate(got.connector) >= rate(base.connector),
      got.connector.failed.length ? `failed: ${got.connector.failed.join(", ")}` : "",
    );
  }
}

async function main() {
  console.log(`Release gate on ${STAGING} (production ${PRODUCTION}), v${version}`);
  let seeded;
  try {
    seeded = await crossTenant();
    if (!skipEvals) evalGate(seeded.a);
  } catch (error) {
    check("gate ran to the end", false, error instanceof Error ? error.message : String(error));
  } finally {
    if (seeded) await removeSeededRows(seeded.ownerUrl, seeded.a.orgId).catch((e) => console.log(`Couldn't remove company A's test rows: ${e.message}`));
  }
  const failed = results.filter((r) => !r.ok);
  console.log(failed.length ? `Release gate FAILED: ${failed.length} of ${results.length} checks.` : `Release gate passed: ${results.length} checks${skipEvals ? " (evals skipped)" : ""}.`);
  process.exit(failed.length ? 1 : 0);
}

main();
