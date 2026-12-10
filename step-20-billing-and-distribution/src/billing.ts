import type { Client } from "pg";
import { lookupBillingCompany, withBillingDb } from "./db";
import { openUpgradeLink, sealUpgradeLink } from "./confirm";
import { logError, logInfo } from "./security";
import { StripeError, createCheckoutSession, stripeReady, verifyWebhookRequest } from "./stripe";
import { type TenantContext, resolveTenant, tenantObjectName } from "./tenant";
import type { UsageCheck } from "./user-state";

/**
 * Plans, usage limits and Stripe's webhook (step 20).
 *
 * - The plans and each company's plan live in Neon (migration 0015). A
 *   company with no row is on Free.
 * - Usage is counted per company, per calendar month (UTC), in the company's
 *   own Durable Object (org:<orgId>), and checked with the plan at the start
 *   of EVERY tool call (src/security.ts hardenTools), before the tool runs.
 * - Payment happens on Stripe's Checkout page, outside the chat. The plan
 *   changes ONLY when Stripe's signed webhook says the checkout completed,
 *   and the company and plan come from OUR checkout record, never from
 *   anything in the event that a client could have set.
 */

export type PlanId = "free" | "pro" | "team";
export const PAID_PLANS = ["pro", "team"] as const;
export type PaidPlanId = (typeof PAID_PLANS)[number];

/** Units, as the plans table's comment says: a tool call is 1. */
export const REPORT_UNITS_PER_MONTH = 5;
export const IMPORT_ROWS_PER_UNIT = 10;
/** An action that uses this share of the monthly limit or more asks the user first (form elicitation). */
export const CONFIRM_SHARE = 0.25;

/** Stripe subscription states in which the company keeps its paid plan (past_due: Stripe is still retrying the card). */
const PAID_STATUSES = ["active", "trialing", "past_due"];

export interface Plan {
  planId: PlanId;
  name: string;
  rank: number;
  monthlyUnits: number;
  allowsImports: boolean;
  priceUsdCents: number;
  lookupKey: string | null;
}

export interface CompanyPlan extends Plan {
  /** Stripe's subscription status for the company's paid plan, or null if it never paid. */
  status: string | null;
  /** The plan Stripe has on record (may differ from the plan in force, e.g. canceled). */
  stripePlanId: PlanId | null;
  customerId: string | null;
}

const toPlan = (r: Record<string, unknown>): Plan => ({
  planId: r.plan_id as PlanId,
  name: r.name as string,
  rank: r.rank as number,
  monthlyUnits: r.monthly_units as number,
  allowsImports: r.allows_imports as boolean,
  priceUsdCents: r.price_usd_cents as number,
  lookupKey: (r.stripe_lookup_key as string | null) ?? null,
});

/** The plan in force for the company set in this transaction (row-level security shows only its row). */
export async function readCompanyPlan(db: Client, orgId: string): Promise<CompanyPlan> {
  const { rows } = await db.query(
    `WITH cp AS (SELECT plan_id, status, stripe_customer_id FROM company_plans WHERE org_id = $1)
     SELECT p.*, (SELECT status FROM cp) AS status, (SELECT plan_id FROM cp) AS stripe_plan_id, (SELECT stripe_customer_id FROM cp) AS customer_id
       FROM plans p
      WHERE p.plan_id = coalesce((SELECT plan_id FROM cp WHERE status = ANY($2::text[])), 'free')`,
    [orgId, PAID_STATUSES],
  );
  const r = rows[0];
  if (!r) throw new Error("plans table is empty: run the migrations");
  return { ...toPlan(r), status: r.status ?? null, stripePlanId: r.stripe_plan_id ?? null, customerId: r.customer_id ?? null };
}

export async function listPlans(db: Client): Promise<Plan[]> {
  const { rows } = await db.query("SELECT * FROM plans ORDER BY rank");
  return rows.map(toPlan);
}

/** The company's plan in force, from Neon. */
export function companyPlan(env: Env, orgId: string): Promise<CompanyPlan> {
  return withBillingDb(env, orgId, (db) => readCompanyPlan(db, orgId));
}

/** This month's usage period (UTC) and the day it resets. */
export function usagePeriod(now = new Date()): { period: string; resetsOn: string } {
  const period = now.toISOString().slice(0, 7);
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return { period, resetsOn: next.toISOString().slice(0, 10) };
}

/** Whether the chat may offer upgrades (the "off" setting is for a listed ChatGPT plugin). */
// String(): wrangler types the var as its current literal ("on"); "off" is set per deployment.
export const upgradesInChat = (env: Env) => String(env.UPGRADE_IN_CHAT) !== "off";

const dollars = (cents: number) => `$${(cents / 100).toFixed(0)}`;

type ToolText = { type: "text"; text: string };
export type BillingResult = { isError?: boolean; content: ToolText[]; structuredContent?: Record<string, unknown> };

/**
 * Everything one request needs to bill its company: the plan (read once per
 * request), the company's meter (its own Durable Object), and the messages
 * for a reached limit. Created per request in createServer, from the
 * verified tenant only.
 */
export function billingFor(env: Env, tenant: TenantContext) {
  let planOnce: Promise<CompanyPlan> | undefined;
  let plansOnce: Promise<Plan[]> | undefined;
  const plan = () => (planOnce ??= companyPlan(env, tenant.orgId));
  const plans = () => (plansOnce ??= withBillingDb(env, tenant.orgId, listPlans));
  // The company's object, named org:<orgId> from the verified company only.
  const meter = () => env.USER_STATE.getByName(tenantObjectName(tenant, "company"));

  /** The next plan up, if there is one. */
  async function nextPlan(): Promise<Plan | null> {
    const current = await plan();
    return (await plans()).find((p) => p.rank > current.rank) ?? null;
  }

  /** A signed link that opens Stripe Checkout for this company, for owners and admins only. */
  async function upgradeUrl(target?: PaidPlanId): Promise<string | null> {
    if (!upgradesInChat(env) || tenant.role !== "admin") return null;
    const to = target ?? (await nextPlan())?.planId;
    if (to !== "pro" && to !== "team") return null;
    return upgradeLinkUrl(env, await sealUpgradeLink(env, tenant, to));
  }

  /** How to get more, in words for the user and the model. */
  async function howToGetMore(): Promise<{ text: string; url: string | null }> {
    const next = await nextPlan();
    if (!upgradesInChat(env)) return { text: "A company owner or admin can change the plan in your Stockroom account.", url: null };
    if (!next) return { text: "This is the largest plan; contact Stockroom for a higher limit.", url: null };
    if (tenant.role !== "admin") {
      return { text: `Only an owner or admin of your company can upgrade it, to ${next.name} (${next.monthlyUnits} units a month): ask them, and they can ask for upgrade_plan.`, url: null };
    }
    const url = await upgradeUrl(next.planId as PaidPlanId);
    return {
      text: `To keep going now, upgrade to ${next.name} (${next.monthlyUnits} units a month, ${dollars(next.priceUsdCents)} a month, Stripe test mode): open ${url} to pay on Stripe's own page, outside the chat (the link works for 30 minutes), or call upgrade_plan. The plan changes only when Stripe confirms the payment.`,
      url,
    };
  }

  /** The recoverable result for a reached usage limit: what, how many are left, when it resets, and the way up. */
  async function limitReached(check: UsageCheck, what: string, needed: number): Promise<BillingResult> {
    const current = await plan();
    const { period, resetsOn } = usagePeriod();
    const more = await howToGetMore();
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `Usage limit reached: your company's ${current.name} plan includes ${check.limit} units a month, ${check.used} are used in ${period} (${check.remaining} left), and ${what} needs ${needed}. Nothing was done. The limit resets on ${resetsOn}. ${more.text}`,
        },
      ],
      structuredContent: { error: "usage_limit", plan: current.planId, limit: check.limit, used: check.used, remaining: check.remaining, needed, period, resetsOn, upgradeUrl: more.url },
    };
  }

  /** The recoverable result for something the plan doesn't include at all (bulk imports on Free). */
  async function notInPlan(what: string): Promise<BillingResult> {
    const current = await plan();
    const more = await howToGetMore();
    return {
      isError: true,
      content: [{ type: "text", text: `Not in your plan: ${what} isn't included in your company's ${current.name} plan. Nothing was done. ${more.text}` }],
      structuredContent: { error: "plan_limit", plan: current.planId, upgradeUrl: more.url },
    };
  }

  return {
    plan,
    plans,
    upgradeUrl,
    limitReached,
    notInPlan,
    /** Units this company used this month. */
    used: () => meter().unitsUsed(tenant.orgId, usagePeriod().period) as Promise<number>,
    /** Counts `units` against the plan's monthly limit, or refuses them all. */
    charge: async (units: number): Promise<UsageCheck> => {
      const current = await plan();
      return meter().useUnits(tenant.orgId, usagePeriod().period, units, current.monthlyUnits) as Promise<UsageCheck>;
    },
  };
}

export type Billing = ReturnType<typeof billingFor>;

// ── Upgrade links and Checkout ──

const upgradeLinkUrl = (env: Env, token: string) => new URL(`/billing/upgrade?t=${encodeURIComponent(token)}`, env.BETTER_AUTH_URL).href;

/** A small page for the browser (the upgrade link and Stripe's return URLs). Text is escaped. */
export function billingPage(title: string, message: string, status = 200): Response {
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>
<style>body{font-family:system-ui,sans-serif;background:#f6f7f9;color:#1d2430;margin:0}main{max-width:440px;margin:10vh auto;background:#fff;padding:28px;border-radius:12px;box-shadow:0 1px 4px rgba(0,0,0,.08)}h1{font-size:1.3rem;margin:0 0 8px}</style>
</head><body><main><h1>${esc(title)}</h1><p>${esc(message)}</p></main></body></html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" } },
  );
}

/**
 * GET /billing/upgrade?t=<sealed>: where an upgrade link leads, in the
 * user's browser. Checks the seal, then the person's role in D1 NOW (an
 * admin demoted since the link was made is refused), creates the Checkout
 * session on the server for THAT company, records its ID against the
 * company in Neon, and only then redirects to Stripe's page.
 */
export async function handleUpgradeLink(request: Request, env: Env): Promise<Response> {
  const token = new URL(request.url).searchParams.get("t") ?? "";
  const opened = await openUpgradeLink(env, token);
  if (!opened.ok) return billingPage("This upgrade link can't be used", `It was refused: ${opened.reason}. Ask for a new link in the chat (upgrade_plan).`, 400);
  const { orgId, userId, plan: target } = opened.link;

  const resolved = await resolveTenant(env.DB, { sub: userId, org_id: orgId }, crypto.randomUUID());
  if (!resolved.ok || resolved.tenant.role !== "admin") {
    return billingPage("Only an owner or admin can upgrade", "This link was made for someone who is no longer an owner or admin of the company, so no checkout was started.", 403);
  }
  const tenant = resolved.tenant;
  try {
    const result = await withBillingDb(env, orgId, async (db) => {
      const current = await readCompanyPlan(db, orgId);
      const wanted = (await listPlans(db)).find((p) => p.planId === target);
      if (!wanted?.lookupKey) return { done: `There is no ${target} plan to buy.` };
      if (current.rank >= wanted.rank) return { done: `Your company is already on the ${current.name} plan. Nothing was charged.` };
      const session = await createCheckoutSession(env, {
        lookupKey: wanted.lookupKey,
        customerId: current.customerId,
        successUrl: new URL("/billing/success", env.BETTER_AUTH_URL).href,
        cancelUrl: new URL("/billing/cancelled", env.BETTER_AUTH_URL).href,
      });
      // Our record: this session is for THIS company and THIS plan. The webhook trusts nothing else.
      await db.query("INSERT INTO checkout_sessions (org_id, session_id, plan_id, created_by) VALUES ($1, $2, $3, $4)", [orgId, session.id, wanted.planId, tenant.userId]);
      return { url: session.url };
    }, { write: true });
    if ("done" in result) return billingPage("Nothing to pay", result.done!);
    logInfo("checkout started", { event: "checkout_started", orgId, userId, plan: target, requestId: tenant.requestId });
    return new Response(null, { status: 303, headers: { location: result.url, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
  } catch (error) {
    logError("checkout could not start", { orgId, error: error instanceof Error ? error.message : String(error) });
    const message = error instanceof StripeError ? error.message : "The billing service didn't answer just now. Try the link again in a moment.";
    return billingPage("Checkout couldn't start", `${message} Nothing was charged.`, 503);
  }
}

// ── The webhook ──

/** The fields of a Stripe event we read. Everything else is ignored, metadata included. */
interface StripeEvent {
  id: string;
  type: string;
  created: number;
  livemode: boolean;
  data: { object: Record<string, unknown> };
}

function parseEvent(raw: string): StripeEvent | null {
  try {
    const e = JSON.parse(raw) as Partial<StripeEvent>;
    if (typeof e.id !== "string" || typeof e.type !== "string" || typeof e.created !== "number" || typeof e.livemode !== "boolean") return null;
    if (!e.data || typeof e.data.object !== "object" || e.data.object === null) return null;
    return e as StripeEvent;
  } catch {
    return null;
  }
}

const SUBSCRIPTION_STATUSES = new Set(["active", "trialing", "past_due", "canceled", "unpaid", "incomplete", "incomplete_expired", "paused"]);
const str = (v: unknown) => (typeof v === "string" && v.length > 0 && v.length <= 255 ? v : null);

export type WebhookOutcome = "applied" | "duplicate" | "stale" | "ignored";

/** Records the event as processed; a second delivery finds this row and changes nothing. */
async function recordEvent(db: Client, orgId: string, event: StripeEvent, outcome: Exclude<WebhookOutcome, "duplicate">): Promise<WebhookOutcome> {
  // A plain INSERT: if the same event is being applied at this moment by
  // another delivery, the primary key makes this one fail and roll back, and
  // Stripe's retry then finds it recorded.
  await db.query("INSERT INTO stripe_events (org_id, event_id, type, outcome) VALUES ($1, $2, $3, $4)", [orgId, event.id, event.type, outcome]);
  return outcome;
}

async function seen(db: Client, orgId: string, eventId: string): Promise<boolean> {
  const { rows } = await db.query("SELECT 1 FROM stripe_events WHERE org_id = $1 AND event_id = $2", [orgId, eventId]);
  return rows.length > 0;
}

/** checkout.session.completed: the company and plan come from OUR checkout record for that session ID. */
async function applyCheckoutCompleted(env: Env, event: StripeEvent): Promise<WebhookOutcome> {
  const session = event.data.object;
  const sessionId = str(session.id);
  if (!sessionId) return "ignored";
  const orgId = await lookupBillingCompany(env, "checkout", sessionId);
  // Not a session this server created (another app on the same Stripe account).
  if (!orgId) return "ignored";
  return withBillingDb(env, orgId, async (db) => {
    if (await seen(db, orgId, event.id)) return "duplicate";
    const { rows } = await db.query("SELECT plan_id FROM checkout_sessions WHERE org_id = $1 AND session_id = $2", [orgId, sessionId]);
    const planId = rows[0]?.plan_id as PlanId | undefined;
    const paid = session.payment_status === "paid" || session.payment_status === "no_payment_required";
    if (!planId || session.mode !== "subscription" || !paid) return recordEvent(db, orgId, event, "ignored");
    const { rows: current } = await db.query("SELECT extract(epoch FROM stripe_event_at)::bigint AS at FROM company_plans WHERE org_id = $1", [orgId]);
    if (current[0] && Number(current[0].at) > event.created) return recordEvent(db, orgId, event, "stale");
    await db.query(
      `INSERT INTO company_plans (org_id, plan_id, status, stripe_customer_id, stripe_subscription_id, stripe_event_at)
       VALUES ($1, $2, 'active', $3, $4, to_timestamp($5))
       ON CONFLICT (org_id) DO UPDATE SET plan_id = EXCLUDED.plan_id, status = 'active',
         stripe_customer_id = EXCLUDED.stripe_customer_id, stripe_subscription_id = EXCLUDED.stripe_subscription_id,
         stripe_event_at = EXCLUDED.stripe_event_at, updated_at = now()`,
      [orgId, planId, str(session.customer), str(session.subscription), event.created],
    );
    await db.query("UPDATE checkout_sessions SET status = 'completed', completed_at = now() WHERE org_id = $1 AND session_id = $2", [orgId, sessionId]);
    logInfo("plan changed", { event: "plan_changed", orgId, plan: planId, status: "active", stripeEvent: event.id });
    return recordEvent(db, orgId, event, "applied");
  }, { write: true });
}

/** customer.subscription.updated / deleted: the company comes from OUR record of that subscription. */
async function applySubscriptionChange(env: Env, event: StripeEvent): Promise<WebhookOutcome> {
  const subscription = event.data.object;
  const subscriptionId = str(subscription.id);
  if (!subscriptionId) return "ignored";
  const orgId = await lookupBillingCompany(env, "subscription", subscriptionId);
  if (!orgId) return "ignored";
  const status = event.type === "customer.subscription.deleted" ? "canceled" : String(subscription.status);
  return withBillingDb(env, orgId, async (db) => {
    if (await seen(db, orgId, event.id)) return "duplicate";
    if (!SUBSCRIPTION_STATUSES.has(status)) return recordEvent(db, orgId, event, "ignored");
    // Only if this event is not older than the last one applied: Stripe
    // doesn't promise order, and a late "active" must not undo a cancellation.
    const { rowCount } = await db.query(
      `UPDATE company_plans SET status = $3, stripe_event_at = to_timestamp($4), updated_at = now()
        WHERE org_id = $1 AND stripe_subscription_id = $2 AND stripe_event_at <= to_timestamp($4)`,
      [orgId, subscriptionId, status, event.created],
    );
    if (rowCount === 0) return recordEvent(db, orgId, event, "stale");
    logInfo("plan changed", { event: "plan_changed", orgId, status, stripeEvent: event.id });
    return recordEvent(db, orgId, event, "applied");
  }, { write: true });
}

/**
 * POST /stripe/webhook. Order matters: (1) verify the signature on the RAW
 * body, (2) refuse live-mode events (this server is test mode only), (3)
 * find the company from our own record, (4) set it with forTenant and apply
 * the event once. Answers 400 for anything unsigned, 200 once handled
 * (including "duplicate", "stale" and "ignored", so Stripe stops retrying),
 * and 500 if the database failed, so Stripe retries.
 */
export async function handleStripeWebhook(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { allow: "POST" } });
  const raw = await request.text();
  if (raw.length > 256 * 1024) return new Response("Payload too large", { status: 413 });
  const check = await verifyWebhookRequest(env, raw, request.headers.get("stripe-signature"));
  if (!check.ok) {
    logError("stripe webhook refused", { reason: check.reason });
    return Response.json({ error: "signature", reason: check.reason }, { status: check.reason === "not-configured" ? 503 : 400 });
  }
  const event = parseEvent(raw);
  if (!event) return Response.json({ error: "malformed event" }, { status: 400 });
  if (event.livemode) return Response.json({ error: "live-mode events are refused: this server runs Stripe in test mode only" }, { status: 400 });
  try {
    let outcome: WebhookOutcome = "ignored";
    if (event.type === "checkout.session.completed") outcome = await applyCheckoutCompleted(env, event);
    else if (event.type === "customer.subscription.updated" || event.type === "customer.subscription.deleted") outcome = await applySubscriptionChange(env, event);
    logInfo("stripe webhook", { event: "stripe_webhook", type: event.type, stripeEvent: event.id, outcome });
    return Response.json({ received: true, outcome });
  } catch (error) {
    logError("stripe webhook failed, Stripe will retry", { stripeEvent: event.id, type: event.type, error: error instanceof Error ? error.message : String(error) });
    return Response.json({ error: "not processed, retry" }, { status: 500 });
  }
}

// ── Authority at run time, for queued work (imports and reports) ──

/**
 * Background work records the plan it was started (and paid) under. Right
 * before each run it checks the company's plan NOW: if it dropped below that
 * plan (a cancellation, a failed payment), the work stops instead of
 * finishing on a plan the company no longer has. Null means it may go on.
 */
export async function planDroppedReason(env: Env, orgId: string, startedUnder: PlanId | undefined): Promise<string | null> {
  if (!startedUnder || startedUnder === "free") return null;
  return withBillingDb(env, orgId, async (db) => {
    const now = await readCompanyPlan(db, orgId);
    const was = (await listPlans(db)).find((p) => p.planId === startedUnder);
    if (!was || now.rank >= was.rank) return null;
    return `The company's plan changed from ${was.name} to ${now.name} after this work was started, so it was stopped and nothing more was done.`;
  });
}

/** Whether a Stripe test key is set, for get_my_plan's wording. */
export const checkoutReady = stripeReady;
