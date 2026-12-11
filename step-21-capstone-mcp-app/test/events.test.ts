import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type EventMessage, checkWebhookUrl, isPrivateAddress, parseEventMessage, signWebhook } from "../src/events";
import { tenantObjectName } from "../src/tenant";
import { addMember, callMcp, callTool, signUp, tokenFor } from "./helpers";
import { EVENTS_QUEUE, deliver } from "./queue";
import { freshOrgId, makeCompany } from "./tenants";

// The Events extra: stock.low, po.approved, delivery.received and
// po.delivery_overdue go on the events queue, and the queue() consumer
// delivers them to the company's subscribers. The tests capture what the
// tools send and hand it to queue() themselves, so they can deliver a message
// twice, or remove or demote a user in between. (po.approved and
// po.delivery_overdue are sent by the Workflow: test/po-workflow.test.ts.)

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

/** Records a sale through the tool and returns the event messages it queued. */
async function sell(token: string, sku: string, quantity: number) {
  const before = sent.length;
  const result = await callTool(token, "record_stock_movement", { sku, kind: "sale", quantity });
  expect(result.isError).toBeFalsy();
  return { result, messages: sent.slice(before) };
}

const recent = async (token: string) => (await callTool(token, "list_recent_events", { limit: 50 })).structuredContent as { events: any[]; subscriptions: any[] };

describe("stock.low and delivery.received", () => {
  it("stock.low is queued once, by the sale that crosses the reorder point, with a small payload and the tenant envelope", async () => {
    const co = await makeCompany(freshOrgId("events-low"));
    const staff = await newUser(co, "member");
    // 20 -> 10: still above the reorder point (5), no event.
    expect((await sell(staff.token, "TP-100", 10)).messages).toEqual([]);
    // 10 -> 5: crosses it.
    const { messages } = await sell(staff.token, "TP-100", 5);
    expect(messages).toHaveLength(1);
    expect(messages[0]!.tenant).toEqual({ orgId: co.orgId, userId: staff.userId, requestId: expect.any(String) });
    expect(messages[0]!.event).toEqual({
      eventId: expect.stringMatching(/^evt_low_TP-100_\d+$/),
      name: "stock.low",
      timestamp: expect.any(String),
      data: { sku: "TP-100", name: "Test Panel", onHand: 5, reorderPoint: 5 },
    });
    // 5 -> 4: already low, no second event.
    expect((await sell(staff.token, "TP-100", 1)).messages).toEqual([]);
  });

  it("delivery.received is queued by confirm_delivery, once per order", async () => {
    const co = await makeCompany(freshOrgId("events-delivered"));
    const before = sent.length;
    await callTool(co.token, "confirm_delivery", { po_number: "PO-1001" });
    await callTool(co.token, "confirm_delivery", { po_number: "PO-1001" }); // refused: already received
    const mine = sent.slice(before);
    expect(mine.map((m) => m.event)).toEqual([
      { eventId: "evt_delivered_PO-1001", name: "delivery.received", timestamp: expect.any(String), data: { poNumber: "PO-1001", supplier: co.supplier, lines: 1, units: 10 } },
    ]);
  });

  it("a stock change is saved even when the events queue is down (the event is best effort)", async () => {
    const co = await makeCompany(freshOrgId("events-down"));
    vi.mocked(env.EVENTS.send).mockRejectedValueOnce(new Error("queue down")).mockRejectedValueOnce(new Error("queue down"));
    const r = await callTool(co.token, "record_stock_movement", { sku: "TP-100", kind: "sale", quantity: 15 });
    expect(r.structuredContent).toMatchObject({ after: 5, becameLow: true });
  });
});

describe("tenant isolation: events and subscriptions never cross companies", () => {
  it("delivers company A's alert only to A's subscribers", async () => {
    const a = await newUser(shopA, "member");
    const b = await newUser(shopB, "admin");
    await callTool(a.token, "subscribe_to_events", { event: "stock.low" });
    await callTool(b.token, "subscribe_to_events", { event: "stock.low" });

    const { messages } = await sell(a.token, "TP-100", 15);
    await deliver(messages);

    expect((await recent(a.token)).events.map((e) => e.eventId)).toContain(messages[0]!.event.eventId);
    const seenByB = await recent(b.token);
    expect(seenByB.events).toEqual([]);
    // B sees only B's own subscription, and A's company list doesn't hold B.
    expect(seenByB.subscriptions.map((s) => s.name)).toEqual(["stock.low"]);
    const directoryA = env.USER_STATE.getByName(tenantObjectName({ orgId: shopA.orgId, userId: "-" }, "company"));
    expect(await directoryA.subscribers()).not.toContain(b.userId);

    // Even handed straight to B's object, an event of company A is refused.
    const bState = env.USER_STATE.getByName(tenantObjectName({ orgId: shopB.orgId, userId: b.userId }));
    expect(await bState.receive(shopA.orgId, { ...messages[0]!.event, eventId: "evt_forged" }, "manager")).toEqual({ delivered: false, reason: "other-company" });
  });

  it("a message whose envelope names company B never reaches company A", async () => {
    const a = await newUser(shopA, "admin");
    await callTool(a.token, "subscribe_to_events", { event: "delivery.received" });
    const forged: EventMessage = {
      tenant: { orgId: shopB.orgId, userId: "someone", requestId: "r" },
      event: { eventId: "evt_delivered_PO-4242", name: "delivery.received", timestamp: new Date().toISOString(), data: { poNumber: "PO-4242", supplier: "B", lines: 1, units: 1 } },
    };
    await deliver([forged]);
    expect((await recent(a.token)).events.map((e) => e.eventId)).not.toContain("evt_delivered_PO-4242");
  });
});

describe("delivery", () => {
  it("ignores a duplicate delivery of the same event ID", async () => {
    const co = await makeCompany(freshOrgId("events-dupe"));
    const a = await newUser(co, "member");
    await callTool(a.token, "subscribe_to_events", { event: "stock.low" });
    const { messages } = await sell(a.token, "TP-100", 15);
    await deliver(messages);
    await deliver([...messages, ...messages]); // at-least-once: it comes again
    const ids = (await recent(a.token)).events.map((e) => e.eventId);
    expect(ids.filter((id) => id === messages[0]!.event.eventId)).toHaveLength(1);
  });

  it("stops delivering to a user removed mid-run, and drops their subscriptions", async () => {
    const co = await makeCompany(freshOrgId("events-leaver"));
    const leaver = await newUser(co, "member");
    await callTool(leaver.token, "subscribe_to_events", { event: "stock.low" });
    const { messages } = await sell(co.token, "TP-100", 15);
    // Removed after the sale, before the queue delivers its event.
    await env.DB.prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?").bind(co.orgId, leaver.userId).run();
    await deliver(messages);

    const state = env.USER_STATE.getByName(tenantObjectName({ orgId: co.orgId, userId: leaver.userId }));
    expect(await state.recentEvents(50)).toEqual([]);
    expect(await state.subscriptions()).toEqual([]);
    const directory = env.USER_STATE.getByName(tenantObjectName({ orgId: co.orgId, userId: "-" }, "company"));
    expect(await directory.subscribers()).not.toContain(leaver.userId);
  });

  it("po.delivery_overdue goes to managers only, and not to a manager demoted mid-run", async () => {
    const co = await makeCompany(freshOrgId("events-overdue"));
    const boss = await newUser(co, "admin");
    const demoted = await newUser(co, "admin");
    for (const u of [boss, demoted]) {
      const r = await callTool(u.token, "subscribe_to_events", { event: "po.delivery_overdue" });
      expect(r.structuredContent).toEqual({ event: "po.delivery_overdue", subscribed: true });
    }
    // Staff may not subscribe to it at all.
    const staff = await newUser(co, "member");
    expect((await callTool(staff.token, "subscribe_to_events", { event: "po.delivery_overdue" })).content[0].text).toMatch(/^Forbidden \(403\)/);

    await env.DB.prepare("UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?").bind(co.orgId, demoted.userId).run();
    const reminder: EventMessage = {
      tenant: { orgId: co.orgId, userId: boss.userId, requestId: "wf" },
      event: { eventId: "evt_overdue_PO-1001_1", name: "po.delivery_overdue", timestamp: new Date().toISOString(), data: { poNumber: "PO-1001", supplier: co.supplier, expectedOn: "2026-12-01", reminder: 1 } },
    };
    await deliver([reminder]);
    expect((await recent(boss.token)).events.map((e) => e.eventId)).toEqual(["evt_overdue_PO-1001_1"]);
    const demotedState = env.USER_STATE.getByName(tenantObjectName({ orgId: co.orgId, userId: demoted.userId }));
    expect(await demotedState.recentEvents(50)).toEqual([]);
    expect((await demotedState.subscriptions()).map((s) => s.name)).not.toContain("po.delivery_overdue");
  });
});

describe("the Events extension and the fallback tools", () => {
  it("events/list, then events/poll from a cursor, returns the same events as list_recent_events", async () => {
    const co = await makeCompany(freshOrgId("events-poll"));
    const manager = { token: co.token };
    const list = await callMcp(manager.token, "events/list", {}, EVENTS_CLIENT);
    expect(list.events.map((e: any) => [e.name, e.delivery])).toEqual([
      ["stock.low", ["poll", "webhook"]],
      ["po.approved", ["poll", "webhook"]],
      ["delivery.received", ["poll", "webhook"]],
      ["po.delivery_overdue", ["poll", "webhook"]],
    ]);
    // Staff don't see the managers-only event.
    const staff = await newUser(co, "member");
    expect((await callMcp(staff.token, "events/list", {}, EVENTS_CLIENT)).events.map((e: any) => e.name)).not.toContain("po.delivery_overdue");

    // cursor null: the subscription starts now, with no history.
    const start = await callMcp(manager.token, "events/poll", { name: "stock.low", arguments: {}, cursor: null }, EVENTS_CLIENT);
    expect(start).toMatchObject({ resultType: "complete", events: [], hasMore: false, truncated: false });

    const { messages } = await sell(manager.token, "TP-100", 15);
    await deliver(messages);
    const next = await callMcp(manager.token, "events/poll", { name: "stock.low", arguments: {}, cursor: start.cursor }, EVENTS_CLIENT);
    expect(next.events.map((e: any) => e.eventId)).toEqual([messages[0]!.event.eventId]);
    // Polling again from the new cursor returns nothing new.
    const again = await callMcp(manager.token, "events/poll", { name: "stock.low", arguments: {}, cursor: next.cursor }, EVENTS_CLIENT);
    expect(again.events).toEqual([]);

    // The fallback tool shows the same event to a client without the extension, fenced as data.
    const fallback = await callTool(manager.token, "list_recent_events", {});
    expect(fallback.structuredContent.events.map((e: any) => e.eventId)).toContain(messages[0]!.event.eventId);
    expect(fallback.content[0].text).toMatch(/stock\.low: sku "TP-100", name "Test Panel", onHand 5, reorderPoint 5/);
    expect(fallback.content[0].text).toContain("<untrusted-data>");

    await expect(callMcp(manager.token, "events/stream", { name: "stock.low" }, EVENTS_CLIENT)).rejects.toThrow(/-32026/);
    await expect(callMcp(manager.token, "events/poll", { name: "nope", cursor: null }, EVENTS_CLIENT)).rejects.toThrow(/-32023/);
    await expect(callMcp(staff.token, "events/poll", { name: "po.delivery_overdue", cursor: null }, EVENTS_CLIENT)).rejects.toThrow(/-32024/);
  });

  it("list_recent_events tells a user with no subscription to subscribe first", async () => {
    const fresh = await newUser(shopB, "member");
    const result = await callTool(fresh.token, "list_recent_events", {});
    expect(result.content[0].text).toMatch(/no alert subscriptions: subscribe with subscribe_to_events first/);
    expect(result.structuredContent.events).toEqual([]);
  });

  it("unsubscribing stops new alerts", async () => {
    const co = await makeCompany(freshOrgId("events-unsub"));
    const u = await newUser(co, "member");
    await callTool(u.token, "subscribe_to_events", { event: "stock.low" });
    expect((await callTool(u.token, "subscribe_to_events", { event: "stock.low", unsubscribe: true })).structuredContent).toEqual({ event: "stock.low", unsubscribed: true });
    const { messages } = await sell(co.token, "TP-100", 15);
    await deliver(messages);
    expect((await recent(u.token)).events).toEqual([]);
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

  it("drops queue messages that aren't events", async () => {
    expect(() => parseEventMessage({ tenant: { orgId: "x" }, event: {} })).toThrow();
    const { result } = await deliver([{ not: "an event" }], { queue: EVENTS_QUEUE });
    expect(result.explicitAcks).toHaveLength(1);
  });
});
