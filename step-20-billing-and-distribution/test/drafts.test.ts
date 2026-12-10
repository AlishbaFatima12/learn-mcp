import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { type Draft, DRAFT_TTL_MS, UserState, WINDOW_MS, WRITE_LIMIT, userStateFor } from "../src/user-state";
import { addMember, callConfirmed, callTool, signUp, tokenFor } from "./helpers";
import { TOOL_POLICY } from "../src/security";
import { asOwner, freshOrgId, makeCompany } from "./tenants";

// Step 11: the UserState Durable Object (one per user in a company), the
// draft-order tools and the per-user write limit. Each test that counts
// writes uses its own user, so one test never uses up another's limit.

type Company = Awaited<ReturnType<typeof makeCompany>>;
let shop: Company;

/** A new member of the shop company, with their own token and so their own object. */
async function newRep(name: string) {
  const user = await signUp(name);
  await addMember(shop.orgId, user.userId, "member");
  return { userId: user.userId, orgId: shop.orgId, token: await tokenFor({ userId: user.userId, orgId: shop.orgId }) };
}

const ordersFor = (draftId: string) =>
  asOwner(async (db) => (await db.query("SELECT order_number FROM orders WHERE org_id = $1 AND draft_id = $2", [shop.orgId, draftId])).rows);

const storedDraft = (stub: DurableObjectStub<UserState>) =>
  runInDurableObject(stub, (_instance: UserState, state) => state.storage.kv.get<Draft>("draft") ?? null);

beforeAll(async () => {
  shop = await makeCompany(freshOrgId("drafts"));
});

describe("one object per user, named from the verified company and user", () => {
  it("the same user ID in two companies gets two objects that never share a draft", async () => {
    const userId = `same-user-${crypto.randomUUID().slice(0, 8)}`;
    const inA = userStateFor(env, { orgId: "company-a", userId });
    const inB = userStateFor(env, { orgId: "company-b", userId });
    expect(inA.id.toString()).not.toBe(inB.id.toString());
    expect(inA.id.equals(env.USER_STATE.idFromName(`org:company-a:user:${userId}`))).toBe(true);

    await inA.updateDraft({ customerEmail: "a@a.test", items: [{ product: "Rice 1kg", quantity: 2 }] });
    expect((await inA.viewDraft())?.items).toEqual([{ product: "Rice 1kg", quantity: 2 }]);
    expect(await inB.viewDraft()).toBeNull();
    // And their rate limits are counted apart.
    for (let i = 0; i < WRITE_LIMIT; i++) await inA.checkWriteLimit();
    expect((await inA.checkWriteLimit()).allowed).toBe(false);
    expect((await inB.checkWriteLimit()).allowed).toBe(true);
  });

  it("through the tools: one person in two companies has a separate draft in each", async () => {
    const rep = await newRep("Sana");
    const other = await makeCompany(freshOrgId("drafts-other"));
    await addMember(other.orgId, rep.userId, "member");
    const inOther = await tokenFor({ userId: rep.userId, orgId: other.orgId });

    await callTool(rep.token, "add_to_draft", { customer_email: shop.customerEmail, items: [{ product: "Tea 100g", quantity: 4 }] });
    const there = await callTool(inOther, "view_draft");
    expect(there.structuredContent).toEqual({ draft: null });
    expect((await callTool(rep.token, "view_draft")).structuredContent.items).toEqual([{ product: "Tea 100g", quantity: 4 }]);
  });
});

describe("a draft order built over several calls", () => {
  it("adds, changes and removes lines across calls, then submits it to Neon and clears it only after the save", async () => {
    const rep = await newRep("Usman");
    const stub = userStateFor(env, rep);

    // Three separate requests, as three chat messages would make.
    await callTool(rep.token, "add_to_draft", { items: [{ product: "Rice 1kg", quantity: 2 }] });
    await callTool(rep.token, "add_to_draft", { customer_email: shop.customerEmail, items: [{ product: "Tea 100g", quantity: 1 }, { product: "Salt 800g", quantity: 5 }] });
    const third = await callTool(rep.token, "add_to_draft", { items: [{ product: "rice 1KG", quantity: 3 }, { product: "Salt 800g", quantity: 0 }] });
    expect(third.structuredContent).toMatchObject({
      customerEmail: shop.customerEmail,
      items: [{ product: "Rice 1kg", quantity: 3 }, { product: "Tea 100g", quantity: 1 }],
    });
    // The draft ID stays inside the object: the model never sees or sends it.
    expect(JSON.stringify(third)).not.toMatch(/draftId/);
    const draftId = (await storedDraft(stub))!.draftId;

    const submitted = await callTool(rep.token, "submit_draft");
    expect(submitted.isError).toBeFalsy();
    expect(submitted.structuredContent).toMatchObject({ orderNumber: "SO-1003", total: 1350, alreadySubmitted: false, draftCleared: true });
    // The order is in Neon, tagged with the draft it came from, with catalog prices...
    expect(await ordersFor(draftId)).toEqual([{ order_number: "SO-1003" }]);
    const order = await callTool(shop.token, "get_order", { order_number: "SO-1003" });
    expect(order.structuredContent.items.map((i: any) => [i.product, i.quantity, i.unit_price])).toEqual([["Rice 1kg", 3, 300], ["Tea 100g", 1, 450]]);
    // ...and only then is the draft gone.
    expect((await callTool(rep.token, "view_draft")).structuredContent).toEqual({ draft: null });
    expect(await storedDraft(stub)).toBeNull();
  });

  it("keeps the draft when the order can't be saved, so nothing is lost", async () => {
    const rep = await newRep("Zara");
    await callTool(rep.token, "add_to_draft", { customer_email: shop.customerEmail, items: [{ product: "Caviar 50g", quantity: 1 }] });
    const failed = await callTool(rep.token, "submit_draft");
    expect(failed.isError).toBe(true);
    expect(failed.content[0].text).toContain("Unknown product(s): Caviar 50g");
    expect(failed.content[0].text).toContain("The draft is kept");
    expect((await callTool(rep.token, "view_draft")).structuredContent.items).toEqual([{ product: "Caviar 50g", quantity: 1 }]);

    // A draft that isn't ready says what's missing, and creates nothing.
    const noCustomer = await newRep("Omar");
    await callTool(noCustomer.token, "add_to_draft", { items: [{ product: "Tea 100g", quantity: 1 }] });
    const notReady = await callTool(noCustomer.token, "submit_draft");
    expect(notReady.isError).toBe(true);
    expect(notReady.content[0].text).toContain("needs a customer");
    expect((await callTool(noCustomer.token, "submit_draft")).isError).toBe(true);
    expect((await callTool((await newRep("Nida")).token, "submit_draft")).content[0].text).toContain("no draft order");
  });

  it("a retry after the order was saved but the draft not cleared returns the same order, never a second one", async () => {
    const rep = await newRep("Faisal");
    const stub = userStateFor(env, rep);
    await callTool(rep.token, "add_to_draft", { customer_email: shop.customerEmail, items: [{ product: "Tea 100g", quantity: 2 }] });
    const draft = (await storedDraft(stub))!;
    const first = await callTool(rep.token, "submit_draft");
    // As if the clear had failed after the save: the same draft is back.
    await runInDurableObject(stub, (_instance: UserState, state) => state.storage.kv.put("draft", draft));
    const retry = await callTool(rep.token, "submit_draft");
    expect(retry.structuredContent).toMatchObject({ orderNumber: first.structuredContent.orderNumber, total: 900, alreadySubmitted: true, draftCleared: true });
    expect(retry.content[0].text).toContain("no second order was created");
    expect(await ordersFor(draft.draftId)).toHaveLength(1);
  });

  it("clear_draft deletes the draft without creating an order", async () => {
    const rep = await newRep("Hamza");
    await callTool(rep.token, "add_to_draft", { customer_email: shop.customerEmail, items: [{ product: "Rice 1kg", quantity: 1 }] });
    const draftId = (await storedDraft(userStateFor(env, rep)))!.draftId;
    expect((await callConfirmed(rep.token, "clear_draft")).structuredContent).toEqual({ cleared: true });
    expect((await callConfirmed(rep.token, "clear_draft")).structuredContent).toEqual({ cleared: false });
    expect((await callTool(rep.token, "view_draft")).structuredContent).toEqual({ draft: null });
    expect(await ordersFor(draftId)).toEqual([]);
  });

  it("refuses more than twenty lines, and a product listed twice in one call", async () => {
    const rep = await newRep("Iqra");
    const many = Array.from({ length: 20 }, (_, i) => ({ product: `Product ${i}`, quantity: 1 }));
    expect((await callTool(rep.token, "add_to_draft", { items: many })).isError).toBeFalsy();
    const tooMany = await callTool(rep.token, "add_to_draft", { items: [{ product: "One more", quantity: 1 }] });
    expect(tooMany.isError).toBe(true);
    expect(tooMany.content[0].text).toContain("at most 20 lines");
    expect((await callTool(rep.token, "view_draft")).structuredContent.lines).toBe(20);
    const twice = await callTool(rep.token, "add_to_draft", { items: [{ product: "Tea 100g", quantity: 1 }, { product: "tea 100g", quantity: 2 }] });
    expect(twice.isError).toBe(true);
  });
});

describe("the per-user write limit", () => {
  it(`lets exactly ${WRITE_LIMIT} of 30 truly simultaneous calls through`, async () => {
    const stub = userStateFor(env, { orgId: shop.orgId, userId: `burst-${crypto.randomUUID().slice(0, 8)}` });
    const results = await Promise.all(Array.from({ length: 30 }, () => stub.checkWriteLimit()));
    expect(results.filter((r) => r.allowed)).toHaveLength(WRITE_LIMIT);
    const refused = results.filter((r) => !r.allowed);
    expect(refused).toHaveLength(10);
    for (const r of refused) if (!r.allowed) expect(r.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  });

  it("through the tools: simultaneous write calls past the limit get a clear error that says when to retry", async () => {
    const rep = await newRep("Ali");
    const calls = Array.from({ length: WRITE_LIMIT + 5 }, (_, i) =>
      callTool(rep.token, "add_to_draft", { items: [{ product: "Tea 100g", quantity: i + 1 }] }),
    );
    const results = await Promise.all(calls);
    const limited = results.filter((r) => r.isError);
    expect(results.filter((r) => !r.isError)).toHaveLength(WRITE_LIMIT);
    expect(limited).toHaveLength(5);
    expect(limited[0].content[0].text).toMatch(/^Rate limit reached: you can make at most 20 changes .* per 60 seconds.*Nothing was changed.*Try again in \d+ second/);
    expect(limited[0].structuredContent).toMatchObject({ error: "rate_limited", limit: 20, windowSeconds: 60 });

    // Every write tool checks the limit first, the existing ones included, and does nothing.
    const before = await asOwner(async (db) => (await db.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [shop.orgId])).rows[0].n);
    const order = await callTool(rep.token, "create_order", { customer_email: shop.customerEmail, items: [{ product: "Rice 1kg", quantity: 1 }] });
    expect(order.isError).toBe(true);
    expect(order.structuredContent.error).toBe("rate_limited");
    const after = await asOwner(async (db) => (await db.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [shop.orgId])).rows[0].n);
    expect(after).toBe(before);
    for (const name of ["submit_draft", "clear_draft", "update_company_settings", "update_company_playbook", "invite_member", "remove_member", "add_policy_document", "bulk_import_orders", "start_sales_report", "approve_report"]) {
      const args: Record<string, Record<string, unknown>> = {
        bulk_import_orders: { csv: "customer_email,order_date,product,quantity\nx@example.test,2026-11-01,Rice 1kg,1" },
        update_company_settings: { currency: "USD" },
        update_company_playbook: { monthly_revenue_target: 1 },
        invite_member: { email: "x@example.test" },
        remove_member: { email: "x@example.test" },
        add_policy_document: { document_id: "x", title: "X", text: "1. x" },
        start_sales_report: { year: 2026 },
        approve_report: { report_id: crypto.randomUUID() },
      };
      const result = await callTool(rep.token, name, args[name] ?? {});
      // Step 16: an admin-only tool refuses a member before anything is counted (TOOL_POLICY), so a member gets 403 there.
      const adminOnly = TOOL_POLICY[name]?.role === "admin";
      expect(result.structuredContent?.error, name).toBe(adminOnly ? "forbidden" : "rate_limited");
    }
    // Read-only tools still work, and another user of the same company is unaffected.
    expect((await callTool(rep.token, "view_draft")).isError).toBeFalsy();
    expect((await callTool((await newRep("Maha")).token, "add_to_draft", { items: [{ product: "Tea 100g", quantity: 1 }] })).isError).toBeFalsy();
  });

  it("frees a slot as soon as the oldest call is a minute old: a sliding window, not a fixed minute", async () => {
    const stub = userStateFor(env, { orgId: shop.orgId, userId: `window-${crypto.randomUUID().slice(0, 8)}` });
    const start = 1_000_000;
    for (let i = 0; i < WRITE_LIMIT; i++) expect((await stub.checkWriteLimit(start + i * 1000)).allowed).toBe(true);
    const refused = await stub.checkWriteLimit(start + 30_000);
    expect(refused).toMatchObject({ allowed: false, retryAfterSeconds: 30 });
    expect((await stub.checkWriteLimit(start + WINDOW_MS - 1)).allowed).toBe(false);
    expect((await stub.checkWriteLimit(start + WINDOW_MS + 1)).allowed).toBe(true);
  });
});

describe("the alarm that clears stale drafts", () => {
  it("clears a draft untouched for 24 hours, and the object's storage with it", async () => {
    const stub = userStateFor(env, { orgId: shop.orgId, userId: `stale-${crypto.randomUUID().slice(0, 8)}` });
    await stub.updateDraft({ items: [{ product: "Tea 100g", quantity: 1 }] });
    const alarmAt = await runInDurableObject(stub, (_i: UserState, state) => state.storage.getAlarm());
    const draft = (await storedDraft(stub))!;
    expect(alarmAt).toBe(draft.updatedAt + DRAFT_TTL_MS);
    // Age the draft past 24 hours, then fire the alarm.
    await runInDurableObject(stub, (_i: UserState, state) => state.storage.kv.put("draft", { ...draft, updatedAt: Date.now() - DRAFT_TTL_MS - 1000 }));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.viewDraft()).toBeNull();
    expect(await runInDurableObject(stub, (_i: UserState, state) => [...state.storage.kv.list()].length)).toBe(0);
  });

  it("keeps a draft touched within the day, and sets the next alarm for its own deadline", async () => {
    const stub = userStateFor(env, { orgId: shop.orgId, userId: `fresh-${crypto.randomUUID().slice(0, 8)}` });
    await stub.updateDraft({ items: [{ product: "Rice 1kg", quantity: 2 }] });
    const draft = (await storedDraft(stub))!;
    // The alarm fires early (as if the draft was touched after it was set).
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await stub.viewDraft())?.items).toEqual([{ product: "Rice 1kg", quantity: 2 }]);
    expect(await runInDurableObject(stub, (_i: UserState, state) => state.storage.getAlarm())).toBe(draft.updatedAt + DRAFT_TTL_MS);
  });

  it("clearing a draft removes its alarm", async () => {
    const stub = userStateFor(env, { orgId: shop.orgId, userId: `cleared-${crypto.randomUUID().slice(0, 8)}` });
    await stub.updateDraft({ items: [{ product: "Rice 1kg", quantity: 1 }] });
    await stub.clearDraft();
    expect(await runDurableObjectAlarm(stub)).toBe(false);
  });
});
