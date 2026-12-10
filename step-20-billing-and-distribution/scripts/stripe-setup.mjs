// npm run stripe:setup
//
// Step 20, run once per Stripe account, in TEST MODE only. Reads your Stripe
// test secret key from .dev.vars (STRIPE_SECRET_KEY=sk_test_…, which you
// paste there yourself) and:
//
// 1. creates the Pro and Team products and their monthly prices, with the
//    lookup keys the plans table names (stockroom_pro_monthly,
//    stockroom_team_monthly). Run it again and it finds them instead;
// 2. creates the webhook endpoint for this Worker's /stripe/webhook (the URL
//    from BETTER_AUTH_URL in wrangler.jsonc) for the three events the server
//    handles, and hands its signing secret (whsec_…) straight to
//    `wrangler secret put STRIPE_WEBHOOK_SECRET`, without printing it. If the
//    endpoint already exists, it leaves it alone: Stripe shows a secret only
//    once, so roll it in the dashboard if you lost it.
//
// It refuses a live key (sk_live_ / rk_live_). It never prints a key or a secret.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { environmentUrls } from "./environments.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const vars = Object.fromEntries(
  readFileSync(join(root, ".dev.vars"), "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#") && l.includes("="))
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
);
const key = vars.STRIPE_SECRET_KEY ?? "";
if (/^(sk|rk)_live_/.test(key)) {
  console.error("Refusing: that is a LIVE Stripe key. This bootcamp runs Stripe in test mode only; use your sk_test_… key.");
  process.exit(1);
}
if (!/^(sk|rk)_test_[A-Za-z0-9]+$/.test(key)) {
  console.error("Put your Stripe TEST secret key in .dev.vars first: STRIPE_SECRET_KEY=sk_test_… (Stripe dashboard, Test mode, Developers > API keys).");
  process.exit(1);
}

async function stripe(method, path, form) {
  const response = await fetch(`https://api.stripe.com/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${key}`, ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
    body: form ? new URLSearchParams(form) : undefined,
  });
  const body = await response.json();
  if (!response.ok) throw new Error(`Stripe ${method} ${path.split("?")[0]}: ${response.status} ${body?.error?.type ?? ""} ${body?.error?.code ?? ""}`);
  if (body.livemode === true) throw new Error("Stripe answered in live mode: stopping.");
  return body;
}

const PLANS = [
  { lookupKey: "stockroom_pro_monthly", name: "Stockroom Pro", cents: 1900, units: 2000 },
  { lookupKey: "stockroom_team_monthly", name: "Stockroom Team", cents: 7900, units: 10000 },
];

for (const plan of PLANS) {
  const found = await stripe("GET", `/prices?active=true&limit=1&lookup_keys[]=${plan.lookupKey}`);
  if (found.data?.[0]) {
    console.log(`${plan.name}: price with lookup key ${plan.lookupKey} already exists.`);
    continue;
  }
  const product = await stripe("POST", "/products", { name: plan.name, description: `${plan.units} usage units a month for one company (Stripe test mode).` });
  await stripe("POST", "/prices", {
    product: product.id,
    currency: "usd",
    unit_amount: String(plan.cents),
    "recurring[interval]": "month",
    lookup_key: plan.lookupKey,
  });
  console.log(`${plan.name}: created the product and a $${plan.cents / 100}/month price (lookup key ${plan.lookupKey}).`);
}

const webhookUrl = new URL("/stripe/webhook", environmentUrls().production).href;
const endpoints = await stripe("GET", "/webhook_endpoints?limit=100");
if (endpoints.data?.some((e) => e.url === webhookUrl)) {
  console.log(`The webhook endpoint ${webhookUrl} already exists; left as it is.`);
} else {
  const endpoint = await stripe("POST", "/webhook_endpoints", {
    url: webhookUrl,
    "enabled_events[0]": "checkout.session.completed",
    "enabled_events[1]": "customer.subscription.updated",
    "enabled_events[2]": "customer.subscription.deleted",
    description: "learn-mcp step 20 (test mode)",
  });
  const require = createRequire(import.meta.url);
  const wrangler = join(dirname(require.resolve("wrangler/package.json")), "bin", "wrangler.js");
  const put = spawnSync(process.execPath, [wrangler, "secret", "put", "STRIPE_WEBHOOK_SECRET"], { cwd: root, input: endpoint.secret, encoding: "utf8" });
  if (put.status !== 0) {
    console.error(`Created the webhook endpoint ${webhookUrl}, but wrangler secret put failed. In the Stripe dashboard, roll its signing secret and run: npx wrangler secret put STRIPE_WEBHOOK_SECRET`);
    process.exit(1);
  }
  console.log(`Created the webhook endpoint ${webhookUrl} and stored its signing secret as the Worker secret STRIPE_WEBHOOK_SECRET (not printed).`);
}
console.log("Done. The production Worker still needs your test secret key once: npx wrangler secret put STRIPE_SECRET_KEY");
