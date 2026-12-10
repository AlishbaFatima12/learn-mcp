import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { usagePeriod } from "../src/billing";
import { signStripePayload, verifyStripeSignature } from "../src/stripe";
import { tenantObjectName } from "../src/tenant";
import { addMember, callConfirmed, callMcp, callTool, send, signUp, tokenFor } from "./helpers";
import { captureImports, csvOf, deliver, startImport } from "./queue";
import { asApp, asOwner, freshOrgId, makeCompany } from "./tenants";
import { startReportRun } from "./workflow";

// Step 20: billing attack tests (README step 5). Every test uses companies of
// its own, on Free unless it buys a plan through the real webhook. Stripe is
// never called: fetch is stubbed where a Checkout session is created, and
// webhook bodies are signed with the test-only secret, exactly as Stripe signs them.

const WHSEC = env.STRIPE_WEBHOOK_SECRET!;
const now = () => Math.floor(Date.now() / 1000);
const URL_ELICITATION = { elicitation: { url: {} } };
const FORM_ELICITATION = { elicitation: { form: {} } };

afterEach(() => vi.restoreAllMocks());

/** A Stripe event as Stripe sends it (only the fields the server reads, plus what an attacker might add). */
function stripeEvent(type: string, object: Record<string, unknown>, created = now(), id = `evt_test_${crypto.randomUUID().replaceAll("-", "")}`) {
  return { id, object: "event", type, created, livemode: false, data: { object } };
}

/** POSTs an event to /stripe/webhook, signed like Stripe signs it (or with the given header). */
async function deliverWebhook(event: unknown, signature?: string) {
  const body = JSON.stringify(event);
  const response = await send(
    new Request("http://localhost/stripe/webhook", {
      method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": signature ?? (await signStripePayload(body, WHSEC)) },
      body,
    }),
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** A company on Free with its admin (owner role, as Better Auth makes it) and a member. */
async function freeCompany(label: string) {
  const company = await makeCompany(freshOrgId(label), "shared", "free");
  const member = await signUp(`member-${label}`);
  await addMember(company.orgId, member.userId, "member");
  return { ...company, memberToken: await tokenFor({ userId: member.userId, orgId: company.orgId }), memberId: member.userId };
}

/** What /billing/upgrade records before redirecting to Stripe: our own record of the session. */
const recordCheckout = (orgId: string, sessionId: string, plan: "pro" | "team", by = "test-admin") =>
  asOwner((db) => db.query("INSERT INTO checkout_sessions (org_id, session_id, plan_id, created_by) VALUES ($1, $2, $3, $4)", [orgId, sessionId, plan, by]));

const planRow = async (orgId: string) =>
  asOwner(async (db) => (await db.query("SELECT plan_id, status, stripe_subscription_id, updated_at FROM company_plans WHERE org_id = $1", [orgId])).rows[0] ?? null);

/** Buys a plan for a company through the real webhook (checkout recorded first, as the upgrade link does). */
async function buy(orgId: string, plan: "pro" | "team", created = now()) {
  const sessionId = `cs_test_${crypto.randomUUID().replaceAll("-", "")}`;
  const subscriptionId = `sub_test_${crypto.randomUUID().replaceAll("-", "")}`;
  await recordCheckout(orgId, sessionId, plan);
  const delivered = await deliverWebhook(
    stripeEvent("checkout.session.completed", { id: sessionId, object: "checkout.session", mode: "subscription", payment_status: "paid", customer: `cus_${orgId}`, subscription: subscriptionId }, created),
  );
  expect(delivered.body.outcome).toBe("applied");
  return { sessionId, subscriptionId };
}

const cancel = (subscriptionId: string, created = now()) =>
  deliverWebhook(stripeEvent("customer.subscription.deleted", { id: subscriptionId, object: "subscription", status: "canceled" }, created));

/** The company's own meter object (org:<orgId>), as hardenTools uses it. */
const meterOf = (orgId: string) => env.USER_STATE.getByName(tenantObjectName({ orgId, userId: "-" }, "company"));

/** Stubs Stripe's API for one Checkout: the price lookup and the session. Returns what was sent. */
function stubStripe(sessionId = `cs_test_${crypto.randomUUID().replaceAll("-", "")}`) {
  const sent: { url: string; body: string }[] = [];
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith("https://api.stripe.com/")) return real(input, init);
    sent.push({ url, body: String(init?.body ?? "") });
    if (url.includes("/prices")) return Response.json({ object: "list", data: [{ id: "price_test_pro" }] });
    return Response.json({ id: sessionId, object: "checkout.session", url: `https://checkout.stripe.com/c/pay/${sessionId}`, livemode: false });
  });
  return { sent, sessionId };
}

describe("Stripe's webhook signature is verified on the raw body", () => {
  it("accepts Stripe's signature and refuses a changed body, another secret, an old timestamp or no header", async () => {
    const body = JSON.stringify(stripeEvent("checkout.session.completed", { id: "cs_test_x" }));
    const header = await signStripePayload(body, WHSEC);
    expect(await verifyStripeSignature(body, header, WHSEC)).toEqual({ ok: true });
    expect(await verifyStripeSignature(body.replace("cs_test_x", "cs_test_y"), header, WHSEC)).toEqual({ ok: false, reason: "mismatch" });
    expect(await verifyStripeSignature(body, await signStripePayload(body, "whsec_someoneElsesSecret123"), WHSEC)).toEqual({ ok: false, reason: "mismatch" });
    expect(await verifyStripeSignature(body, await signStripePayload(body, WHSEC, now() - 3600), WHSEC)).toEqual({ ok: false, reason: "too-old" });
    expect(await verifyStripeSignature(body, null, WHSEC)).toEqual({ ok: false, reason: "malformed" });
    // Re-serialized JSON is not the raw body: the signature no longer matches.
    const reserialized = JSON.stringify(JSON.parse(body), null, 2);
    expect(await verifyStripeSignature(reserialized, header, WHSEC)).toEqual({ ok: false, reason: "mismatch" });
  });

  it("the endpoint answers 400 to a forged or live-mode event and changes nothing", async () => {
    const a = await freeCompany("forged");
    const sessionId = `cs_test_${crypto.randomUUID().replaceAll("-", "")}`;
    await recordCheckout(a.orgId, sessionId, "team");
    const event = stripeEvent("checkout.session.completed", { id: sessionId, mode: "subscription", payment_status: "paid", subscription: "sub_forged" });
    expect((await deliverWebhook(event, `t=${now()},v1=${"0".repeat(64)}`)).status).toBe(400);
    const live = { ...event, livemode: true };
    expect((await deliverWebhook(live)).status).toBe(400);
    expect(await planRow(a.orgId)).toBeNull();
  });
});

describe("only an owner or admin can upgrade, and the checkout is made on the server", () => {
  it("a member who isn't an owner or admin is refused, and gets no upgrade link", async () => {
    const a = await freeCompany("member-upgrade");
    const refused = await callTool(a.memberToken, "upgrade_plan", { plan: "pro" });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/^Forbidden \(403\)/);
    expect(JSON.stringify(refused)).not.toContain("/billing/upgrade");
    const plan = await callTool(a.memberToken, "get_my_plan");
    expect(plan.structuredContent.upgrade).toMatchObject({ url: null });
    expect(await planRow(a.orgId)).toBeNull();
  });

  it("an admin gets a URL-mode elicitation to the checkout (never a form), or the plain link without one", async () => {
    const a = await freeCompany("admin-upgrade");
    const asked = await callMcp(a.token, "tools/call", { name: "upgrade_plan", arguments: { plan: "pro" } }, URL_ELICITATION);
    expect(asked.resultType).toBe("input_required");
    expect(asked.inputRequests.checkout.method).toBe("elicitation/create");
    expect(asked.inputRequests.checkout.params).toMatchObject({ mode: "url" });
    expect(asked.inputRequests.checkout.params.url).toMatch(/^http:\/\/localhost\/billing\/upgrade\?t=v1\./);
    expect(asked.inputRequests.checkout.params.requestedSchema).toBeUndefined();
    // Paying on Stripe takes minutes: the sealed state must outlive the 5-minute
    // confirmation window (live in Claude, a 5-minute state expired while the
    // user paid, and the app's return call failed). It lasts as long as the link.
    const body = (asked.requestState as string).split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/");
    const sealed = JSON.parse(atob(body.padEnd(Math.ceil(body.length / 4) * 4, "=")));
    expect(sealed.exp - now()).toBeGreaterThan(29 * 60);
    // The user went to the page: the plan is still Free until Stripe's webhook says otherwise.
    const back = await callMcp(
      a.token,
      "tools/call",
      { name: "upgrade_plan", arguments: { plan: "pro" }, requestState: asked.requestState, inputResponses: { checkout: { action: "accept" } } },
      URL_ELICITATION,
    );
    expect(back.structuredContent).toEqual({ plan: "free", upgraded: false });
    // A client with form elicitation only, or none, gets the link to open itself.
    for (const caps of [FORM_ELICITATION, {}]) {
      const link = await callMcp(a.token, "tools/call", { name: "upgrade_plan", arguments: { plan: "pro" } }, caps);
      expect(link.structuredContent.checkoutUrl).toMatch(/^http:\/\/localhost\/billing\/upgrade\?t=/);
    }
  });

  it("the link records the Checkout session against the company in Neon, sends Stripe no metadata, then redirects", async () => {
    const a = await freeCompany("link");
    const url = (await callTool(a.token, "upgrade_plan", { plan: "pro" })).structuredContent.checkoutUrl as string;
    const stripe = stubStripe();
    const opened = await send(new Request(url));
    expect(opened.status).toBe(303);
    expect(opened.headers.get("location")).toBe(`https://checkout.stripe.com/c/pay/${stripe.sessionId}`);
    const recorded = await asOwner(async (db) => (await db.query("SELECT org_id, plan_id, created_by, status FROM checkout_sessions WHERE session_id = $1", [stripe.sessionId])).rows);
    expect(recorded).toEqual([{ org_id: a.orgId, plan_id: "pro", created_by: a.adminUserId, status: "open" }]);
    const checkoutCall = stripe.sent.find((s) => s.url.endsWith("/checkout/sessions"))!;
    expect(checkoutCall.body).not.toMatch(/metadata|client_reference_id/);
    expect(new URLSearchParams(checkoutCall.body).get("mode")).toBe("subscription");
  });

  it("a link for an admin who was demoted since, or a changed link, starts no checkout", async () => {
    const a = await freeCompany("demoted-link");
    const url = (await callTool(a.token, "upgrade_plan", { plan: "pro" })).structuredContent.checkoutUrl as string;
    const stripe = stubStripe();
    const tampered = url.replace(/t=v1\.(.)/, (_m, c: string) => `t=v1.${c === "A" ? "B" : "A"}`);
    expect((await send(new Request(tampered))).status).toBe(400);
    await env.DB.prepare("UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?").bind(a.orgId, a.adminUserId).run();
    expect((await send(new Request(url))).status).toBe(403);
    expect(stripe.sent).toEqual([]);
    expect(await asOwner(async (db) => (await db.query("SELECT count(*)::int AS n FROM checkout_sessions WHERE org_id = $1", [a.orgId])).rows[0].n)).toBe(0);
  });
});

describe("the webhook believes only our own checkout record", () => {
  it("a session recorded against company A can't change company B's plan, even when its metadata names B", async () => {
    const a = await freeCompany("record-a");
    const b = await freeCompany("record-b");
    const sessionId = `cs_test_${crypto.randomUUID().replaceAll("-", "")}`;
    await recordCheckout(a.orgId, sessionId, "pro");
    const forged = stripeEvent("checkout.session.completed", {
      id: sessionId,
      mode: "subscription",
      payment_status: "paid",
      customer: "cus_a",
      subscription: "sub_test_record_a",
      // What an attacker (or a bug) could put in: B's company and a bigger plan.
      metadata: { org_id: b.orgId, orgId: b.orgId, plan: "team" },
      client_reference_id: b.orgId,
    });
    expect((await deliverWebhook(forged)).body.outcome).toBe("applied");
    expect(await planRow(a.orgId)).toMatchObject({ plan_id: "pro", status: "active" });
    expect(await planRow(b.orgId)).toBeNull();
    expect((await callTool(b.token, "get_my_plan")).structuredContent.plan.id).toBe("free");
    expect((await callTool(a.token, "get_my_plan")).structuredContent.plan.id).toBe("pro");
  });

  it("a session this server never recorded changes nobody's plan", async () => {
    const event = stripeEvent("checkout.session.completed", { id: "cs_test_not_ours", mode: "subscription", payment_status: "paid", metadata: { org_id: "demo-stockroom" } });
    expect((await deliverWebhook(event)).body).toEqual({ received: true, outcome: "ignored" });
  });

  it("the narrow lookups return only one company ID for one Stripe ID, and nothing without one", async () => {
    const a = await freeCompany("lookup");
    const { sessionId, subscriptionId } = await buy(a.orgId, "pro");
    const rows = await asApp(async (db) => {
      return (await db.query("SELECT billing_company_for_checkout($1) AS c, billing_company_for_subscription($2) AS s, billing_company_for_checkout('cs_nope') AS none", [sessionId, subscriptionId])).rows;
    });
    expect(rows).toEqual([{ c: a.orgId, s: a.orgId, none: null }]);
  });
});

describe("each Stripe event changes the plan once, and never backwards", () => {
  it("the same event delivered twice changes the plan once", async () => {
    const a = await freeCompany("twice");
    const sessionId = `cs_test_${crypto.randomUUID().replaceAll("-", "")}`;
    await recordCheckout(a.orgId, sessionId, "pro");
    const event = stripeEvent("checkout.session.completed", { id: sessionId, mode: "subscription", payment_status: "paid", subscription: "sub_test_twice" });
    expect((await deliverWebhook(event)).body.outcome).toBe("applied");
    const first = await planRow(a.orgId);
    expect((await deliverWebhook(event)).body.outcome).toBe("duplicate");
    expect(await planRow(a.orgId)).toEqual(first);
    const recorded = await asOwner(async (db) => (await db.query("SELECT event_id, outcome FROM stripe_events WHERE org_id = $1", [a.orgId])).rows);
    expect(recorded).toEqual([{ event_id: event.id, outcome: "applied" }]);
  });

  it("an older event arriving after a newer one doesn't undo it", async () => {
    const a = await freeCompany("order");
    const t = now();
    const { subscriptionId } = await buy(a.orgId, "pro", t);
    expect((await cancel(subscriptionId, t + 100)).body.outcome).toBe("applied");
    // Stripe's earlier "active" update, delivered late.
    const late = stripeEvent("customer.subscription.updated", { id: subscriptionId, status: "active" }, t + 50);
    expect((await deliverWebhook(late)).body.outcome).toBe("stale");
    expect(await planRow(a.orgId)).toMatchObject({ plan_id: "pro", status: "canceled" });
    const plan = await callTool(a.token, "get_my_plan");
    expect(plan.structuredContent).toMatchObject({ plan: { id: "free" }, status: "canceled", stripePlan: "pro" });
  });
});

describe("usage is counted per company, on every call", () => {
  it("twenty tool calls at once can't go past the limit: the company's object counts them one at a time", async () => {
    const a = await freeCompany("twenty");
    const { period } = usagePeriod();
    // 95 of Free's 100 units already used this month: 5 left.
    expect(await meterOf(a.orgId).useUnits(a.orgId, period, 95, 100)).toMatchObject({ allowed: true, remaining: 5 });
    const results = await Promise.all(Array.from({ length: 20 }, () => callTool(a.token, "view_draft")));
    const ok = results.filter((r) => !r.isError);
    const limited = results.filter((r) => r.structuredContent?.error === "usage_limit");
    expect([ok.length, limited.length]).toEqual([5, 15]);
    expect(await meterOf(a.orgId).unitsUsed(a.orgId, period)).toBe(100);
  });

  it("at the limit: a clear message with the reset date and, for an admin, an upgrade link; get_my_plan still works", async () => {
    const a = await freeCompany("at-limit");
    const { period, resetsOn } = usagePeriod();
    await meterOf(a.orgId).useUnits(a.orgId, period, 100, 100);
    const admin = await callTool(a.token, "describe_schema");
    expect(admin.isError).toBe(true);
    expect(admin.content[0].text).toMatch(/^Usage limit reached: your company's Free plan includes 100 units a month, 100 are used/);
    expect(admin.content[0].text).toContain(`resets on ${resetsOn}`);
    expect(admin.structuredContent).toMatchObject({ error: "usage_limit", plan: "free", remaining: 0, resetsOn });
    expect(admin.structuredContent.upgradeUrl).toMatch(/\/billing\/upgrade\?t=/);
    const member = await callTool(a.memberToken, "describe_schema");
    expect(member.structuredContent).toMatchObject({ error: "usage_limit", upgradeUrl: null });
    expect(member.content[0].text).toMatch(/Only an owner or admin of your company can upgrade it/);
    // The billing tools aren't counted, so the company can see why and upgrade.
    const plan = await callTool(a.token, "get_my_plan");
    expect(plan.structuredContent.usage).toMatchObject({ used: 100, limit: 100, remaining: 0 });
    expect(plan.structuredContent.upgrade.url).toMatch(/\/billing\/upgrade\?t=/);
  });

  it("a year-long report asks first, stating how much of the monthly limit it uses; one that doesn't fit is refused", async () => {
    const a = await freeCompany("costly");
    const asked = await callMcp(a.token, "tools/call", { name: "start_sales_report", arguments: { year: 2026 } }, FORM_ELICITATION);
    expect(asked.resultType).toBe("input_required");
    expect(asked.inputRequests.confirm.params.message).toMatch(/uses 60 of your company's 100 monthly units on the Free plan \(60% of the month\)/);
    // Without elicitation: the two-call fallback says the same and starts nothing.
    const fallback = await callTool(a.token, "start_sales_report", { year: 2026 });
    expect(fallback.structuredContent).toMatchObject({ confirmationRequired: true });
    expect(fallback.structuredContent.summary).toContain("uses 60 of your company's 100 monthly units");
    // Two years can never fit in Free's 100 units.
    const tooBig = await callTool(a.token, "generate_sales_report", { year: 2025, months: 24, confirmed: true });
    expect(tooBig.structuredContent).toMatchObject({ error: "usage_limit", needed: 120 });
    expect(await asOwner(async (db) => (await db.query("SELECT count(*)::int AS n FROM sales_reports WHERE org_id = $1 AND started_by <> 'seed'", [a.orgId])).rows[0].n)).toBe(0);
  });

  it("bulk imports are not in the Free plan", async () => {
    const a = await freeCompany("free-import");
    const refused = await callTool(a.token, "bulk_import_orders", { csv: csvOf([`${a.customerEmail},2026-11-01,Rice 1kg,1`]) });
    expect(refused.structuredContent).toMatchObject({ error: "plan_limit", plan: "free" });
    expect(refused.content[0].text).toMatch(/^Not in your plan: Bulk order import/);
  });
});

describe("a cancellation stops queued work at its next run-time check", () => {
  it("an import queued on Pro stops when the plan is cancelled before its batch runs", async () => {
    const a = await freeCompany("cancel-import");
    const { subscriptionId } = await buy(a.orgId, "pro");
    const capture = captureImports();
    try {
      const started = await startImport(capture, a.token, csvOf([`${a.customerEmail},2026-11-01,Rice 1kg,1`]));
      expect(started.result.structuredContent).toMatchObject({ status: "running" });
      expect(started.messages[0]).toMatchObject({ plan: "pro" });
      expect((await cancel(subscriptionId)).body.outcome).toBe("applied");
      await deliver(started.messages);
      const status = await callTool(a.token, "get_import_status", { import_id: started.result.structuredContent.importId });
      expect(status.structuredContent).toMatchObject({ status: "refused", rowsDone: 0 });
      expect(status.structuredContent.refusedReason).toBe("The company's plan changed from Pro to Free after this work was started, so it was stopped and nothing more was done.");
      const orders = await asOwner(async (db) => (await db.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [a.orgId])).rows[0].n);
      expect(orders).toBe(2); // makeCompany's two orders, no imported one
    } finally {
      capture.restore();
    }
  });

  it("a report started on Pro stops at its next step when the plan is cancelled mid-run, and publishes nothing", async () => {
    const a = await freeCompany("cancel-report");
    const { subscriptionId } = await buy(a.orgId, "pro");
    // The first page read fails once, so its retry runs a few seconds later:
    // the cancellation lands in between, like a webhook during a long report.
    const run = await startReportRun(a.token, 2026, async (m) => {
      await m.mockStepError({ name: "read orders page 1" }, new Error("Neon timeout"), 1);
    });
    try {
      expect(run.result.structuredContent).toMatchObject({ status: "running" });
      await run.instance.waitForStepResult({ name: "check the starter" });
      expect((await cancel(subscriptionId)).body.outcome).toBe("applied");
      await run.instance.waitForStatus("complete");
      const reason = "The company's plan changed from Pro to Free after this work was started, so it was stopped and nothing more was done.";
      expect(await run.instance.getOutput()).toEqual({ status: "refused", reason });
      const row = await asOwner(async (db) => (await db.query("SELECT status, reason, published_at FROM sales_reports WHERE org_id = $1 AND report_id = $2", [a.orgId, run.reportId])).rows[0]);
      expect(row).toEqual({ status: "refused", reason, published_at: null });
    } finally {
      await run.dispose();
    }
  });
});
