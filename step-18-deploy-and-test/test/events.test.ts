import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type EventMessage, checkWebhookUrl, isPrivateAddress, parseEventMessage, signWebhook } from "../src/events";
import { tenantObjectName } from "../src/tenant";
import { addMember, callMcp, callTool, signUp, tokenFor } from "./helpers";
import { deliver } from "./queue";
import { freshOrgId, makeCompany } from "./tenants";

// Step 15: create_order puts order.created on the events queue, and the
// queue() consumer delivers it to the company's subscribers. The tests
// capture what create_order sends and hand it to queue() themselves, so they
// can deliver a message twice, or remove or demote a user in between.

const EVENTS_QUEUE = "learn-mcp-step-18-dev-events";
const EVENTS_CLIENT = { extensions: { "io.modelcontextprotocol/events": {} } };

type Company = Awaited<ReturnType<typeof makeCompany>>;
let shopA: Company;
let shopB: Company;
const sent: EventMessage[] = [];

beforeAll(async () => {
  shopA = await makeCompany(freshOrgId("events-a"));
  shopB = await makeCompany(freshOrgId("events-b"));
  vi.spyOn(env.EVENTS, "send").mockImplementation(async (body: unknown) => {
    sent.push(structuredClone(body) as EventMessage);
    return undefined as unknown as QueueSendResponse;
  });
});
afterAll(() => vi.restoreAllMocks());

async function newUser(company: Company, role: "admin" | "member", name = "eventsuser") {
  const user = await signUp(name);
  await addMember(company.orgId, user.userId, role);
  return { userId: user.userId, orgId: company.orgId, token: await tokenFor({ userId: user.userId, orgId: company.orgId }) };
}

/** Creates an order through the tool and returns the event message it queued. */
async function order(token: string, company: Company, date: string, items = [{ product: "Tea 100g", quantity: 1 }]) {
  const before = sent.length;
  const result = await callTool(token, "create_order", { customer_email: company.customerEmail, order_date: date, items });
  expect(result.isError).toBeFalsy();
  expect(result.content[0].text).toMatch(/order\.created event was queued/);
  expect(sent.length).toBe(before + 1);
  return { result, message: sent.at(-1)! };
}

const recent = async (token: string) => (await callTool(token, "list_recent_events", { limit: 50 })).structuredContent as { events: any[]; subscriptions: any[] };

describe("order.created", () => {
  it("is queued by create_order with a small payload, an ID and the tenant envelope", async () => {
    const admin = await newUser(shopA, "admin");
    const { result, message } = await order(admin.token, shopA, "2026-01-10");
    expect(message.tenant).toEqual({ orgId: shopA.orgId, userId: admin.userId, requestId: expect.any(String) });
    expect(message.event).toEqual({
      eventId: `evt_order_${result.structuredContent.orderNumber}`,
      name: "order.created",
      timestamp: expect.any(String),
      data: { orderId: result.structuredContent.orderNumber, total: 450, customerName: "Test Shop" },
    });
    expect(message.month).toBe("2026-01");
    // No email, city or order lines in the event.
    expect(JSON.stringify(message.event)).not.toMatch(/@|Lahore|quantity/);
  });
});

describe("tenant isolation: events and subscriptions never cross companies", () => {
  it("delivers company A's order only to A's subscribers", async () => {
    const a = await newUser(shopA, "member");
    const b = await newUser(shopB, "admin");
    await callTool(a.token, "subscribe_to_events", { event: "order.created" });
    await callTool(b.token, "subscribe_to_events", { event: "order.created" });

    const { message } = await order(a.token, shopA, "2026-01-11");
    await deliver([message], { queue: EVENTS_QUEUE });

    expect((await recent(a.token)).events.map((e) => e.eventId)).toContain(message.event.eventId);
    const seenByB = await recent(b.token);
    expect(seenByB.events).toEqual([]);
    // B sees only B's own subscription, and A's company list doesn't hold B.
    expect(seenByB.subscriptions.map((s) => s.name)).toEqual(["order.created"]);
    const directoryA = env.USER_STATE.getByName(tenantObjectName({ orgId: shopA.orgId, userId: "-" }, "company"));
    expect(await directoryA.subscribers()).not.toContain(b.userId);

    // Even handed straight to B's object, an event of company A is refused.
    const bState = env.USER_STATE.getByName(tenantObjectName({ orgId: shopB.orgId, userId: b.userId }));
    expect(await bState.receive(shopA.orgId, { ...message.event, eventId: "evt_forged" }, "admin")).toEqual({ delivered: false, reason: "other-company" });
  });

  it("a message whose envelope names company B never reaches company A", async () => {
    const a = await newUser(shopA, "admin");
    await callTool(a.token, "subscribe_to_events", { event: "order.created" });
    const forged: EventMessage = {
      tenant: { orgId: shopB.orgId, userId: "someone", requestId: "r" },
      event: { eventId: "evt_order_B-1", name: "order.created", timestamp: new Date().toISOString(), data: { orderId: "B-1", total: 1, customerName: "B" } },
    };
    await deliver([forged], { queue: EVENTS_QUEUE });
    expect((await recent(a.token)).events.map((e) => e.eventId)).not.toContain("evt_order_B-1");
  });
});

describe("delivery", () => {
  it("ignores a duplicate delivery of the same event ID", async () => {
    const a = await newUser(shopA, "member");
    await callTool(a.token, "subscribe_to_events", { event: "order.created" });
    const { message } = await order(a.token, shopA, "2026-01-12");
    await deliver([message], { queue: EVENTS_QUEUE });
    await deliver([message, message], { queue: EVENTS_QUEUE }); // at-least-once: it comes again
    const ids = (await recent(a.token)).events.map((e) => e.eventId);
    expect(ids.filter((id) => id === message.event.eventId)).toHaveLength(1);
  });

  it("stops delivering to a user removed mid-run, and drops their subscriptions", async () => {
    const creator = await newUser(shopA, "admin");
    const leaver = await newUser(shopA, "member");
    await callTool(leaver.token, "subscribe_to_events", { event: "order.created" });
    const { message } = await order(creator.token, shopA, "2026-01-13");
    // Removed after the order, before the queue delivers its event.
    await env.DB.prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?").bind(shopA.orgId, leaver.userId).run();
    await deliver([message], { queue: EVENTS_QUEUE });

    const state = env.USER_STATE.getByName(tenantObjectName({ orgId: shopA.orgId, userId: leaver.userId }));
    expect(await state.recentEvents(50)).toEqual([]);
    expect(await state.subscriptions()).toEqual([]);
    const directory = env.USER_STATE.getByName(tenantObjectName({ orgId: shopA.orgId, userId: "-" }, "company"));
    expect(await directory.subscribers()).not.toContain(leaver.userId);
  });

  it("sends sales.threshold_reached once per month, and not to an admin demoted mid-run", async () => {
    const boss = await newUser(shopA, "admin");
    const demoted = await newUser(shopA, "admin");
    for (const u of [boss, demoted]) {
      const r = await callTool(u.token, "subscribe_to_events", { event: "sales.threshold_reached", threshold: 1000 });
      expect(r.structuredContent).toEqual({ event: "sales.threshold_reached", threshold: 1000, subscribed: true });
    }
    // 4 × Tea 450 = 1800 in March 2026 (no other orders that month): crosses 1000.
    const first = await order(boss.token, shopA, "2026-03-15", [{ product: "Tea 100g", quantity: 4 }]);
    await env.DB.prepare("UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?").bind(shopA.orgId, demoted.userId).run();
    await deliver([first.message], { queue: EVENTS_QUEUE });

    const bossEvents = (await recent(boss.token)).events.filter((e) => e.name === "sales.threshold_reached");
    expect(bossEvents).toEqual([
      { eventId: "evt_threshold_2026-03_1000", name: "sales.threshold_reached", timestamp: expect.any(String), data: { month: "2026-03", total: 1800, threshold: 1000 } },
    ]);
    // The demoted user: no threshold event, and the admin-only subscription is gone.
    const demotedState = env.USER_STATE.getByName(tenantObjectName({ orgId: shopA.orgId, userId: demoted.userId }));
    expect((await demotedState.recentEvents(50)).filter((e) => e.name === "sales.threshold_reached")).toEqual([]);
    expect((await demotedState.subscriptions()).map((s) => s.name)).not.toContain("sales.threshold_reached");

    // Another order the same month: the threshold was already sent.
    const second = await order(boss.token, shopA, "2026-03-20");
    await deliver([second.message], { queue: EVENTS_QUEUE });
    expect((await recent(boss.token)).events.filter((e) => e.name === "sales.threshold_reached")).toHaveLength(1);

    // A member may not subscribe to it at all.
    const member = await newUser(shopA, "member");
    expect((await callTool(member.token, "subscribe_to_events", { event: "sales.threshold_reached", threshold: 5 })).isError).toBe(true);
  });
});

describe("the Events extension and the fallback tool", () => {
  it("events/list, then events/poll from a cursor, returns the same events as list_recent_events", async () => {
    const admin = await newUser(shopB, "admin");
    const list = await callMcp(admin.token, "events/list", {}, EVENTS_CLIENT);
    expect(list.events.map((e: any) => [e.name, e.delivery])).toEqual([
      ["order.created", ["poll", "webhook"]],
      ["sales.threshold_reached", ["poll", "webhook"]],
    ]);
    // cursor null: the subscription starts now, with no history.
    const start = await callMcp(admin.token, "events/poll", { name: "order.created", arguments: {}, cursor: null }, EVENTS_CLIENT);
    expect(start).toMatchObject({ resultType: "complete", events: [], hasMore: false, truncated: false });

    const { message } = await order(admin.token, shopB, "2026-01-14");
    await deliver([message], { queue: EVENTS_QUEUE });
    const next = await callMcp(admin.token, "events/poll", { name: "order.created", arguments: {}, cursor: start.cursor }, EVENTS_CLIENT);
    expect(next.events.map((e: any) => e.eventId)).toEqual([message.event.eventId]);
    // Polling again from the new cursor returns nothing new.
    const again = await callMcp(admin.token, "events/poll", { name: "order.created", arguments: {}, cursor: next.cursor }, EVENTS_CLIENT);
    expect(again.events).toEqual([]);

    // The fallback tool shows the same event to a client without the extension.
    const fallback = await callTool(admin.token, "list_recent_events", {});
    expect(fallback.structuredContent.events.map((e: any) => e.eventId)).toContain(message.event.eventId);
    expect(fallback.content[0].text).toMatch(/order\.created: order .*customer "Test Shop"/);

    await expect(callMcp(admin.token, "events/stream", { name: "order.created" }, EVENTS_CLIENT)).rejects.toThrow(/-32026/);
    await expect(callMcp(admin.token, "events/poll", { name: "nope", cursor: null }, EVENTS_CLIENT)).rejects.toThrow(/-32023/);
  });

  it("list_recent_events tells a user with no subscription to subscribe first", async () => {
    const fresh = await newUser(shopB, "member");
    const result = await callTool(fresh.token, "list_recent_events", {});
    expect(result.content[0].text).toMatch(/no event subscriptions/);
    expect(result.structuredContent.events).toEqual([]);
  });
});

describe("webhooks", () => {
  const publicDns = async () => ["104.16.0.1"];
  it("accepts only https URLs on public addresses", async () => {
    await expect(checkWebhookUrl("https://hooks.example.com/mcp", publicDns)).resolves.toBeInstanceOf(URL);
    for (const bad of ["http://hooks.example.com/x", "https://localhost/x", "https://10.0.0.5/x", "https://169.254.169.254/latest", "https://[::1]/x", "https://user:pw@hooks.example.com/x", "not a url"]) {
      await expect(checkWebhookUrl(bad, publicDns), bad).rejects.toThrow();
    }
    // A public-looking name that resolves to a private address.
    await expect(checkWebhookUrl("https://rebind.example.com/x", async () => ["192.168.1.10"])).rejects.toThrow(/public/);
    expect(isPrivateAddress("8.8.8.8")).toBe(false);
    expect(isPrivateAddress("::ffff:127.0.0.1")).toBe(true);
  });

  it("signs bodies as Standard Webhooks do", async () => {
    const secret = `whsec_${btoa("0123456789abcdef01234567")}`;
    const signature = await signWebhook(secret, "msg_1", 1700000000, '{"a":1}');
    expect(signature).toMatch(/^v1,[A-Za-z0-9+/]+=*$/);
    expect(await signWebhook(secret, "msg_1", 1700000000, '{"a":1}')).toBe(signature);
    expect(await signWebhook(secret, "msg_2", 1700000000, '{"a":1}')).not.toBe(signature);
  });

  it("drops queue messages that aren't events", () => {
    expect(() => parseEventMessage({ tenant: { orgId: "x" }, event: {} })).toThrow();
  });
});
