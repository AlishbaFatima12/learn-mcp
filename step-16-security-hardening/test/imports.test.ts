import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ImportInputError, handleImportQueue, parseImportCsv } from "../src/imports";
import { addMember, callConfirmed, callTool, signUp, tokenFor } from "./helpers";
import { DEAD_LETTER_QUEUE, IMPORT_QUEUE, captureImports, csvOf, deliver, startImport } from "./queue";
import { asOwner, freshOrgId, makeCompany } from "./tenants";

// Step 12: bulk_import_orders queues batches of rows, and the Worker's queue()
// handler writes them. The tests deliver each batch themselves (test/queue.ts),
// so they can deliver one twice, out of order, or after removing a user.

type Company = Awaited<ReturnType<typeof makeCompany>>;
let shop: Company;
let capture: ReturnType<typeof captureImports>;

beforeAll(async () => {
  shop = await makeCompany(freshOrgId("imports"));
  capture = captureImports();
});
afterAll(() => capture.restore());

/** Another admin of the shop company (each with their own write limit). */
async function newAdmin(name: string) {
  const user = await signUp(name);
  await addMember(shop.orgId, user.userId, "admin");
  return { userId: user.userId, token: await tokenFor({ userId: user.userId, orgId: shop.orgId }) };
}

const ordersOf = async (importId: string) =>
  asOwner(async (db) =>
    (
      await db.query("SELECT order_number, import_line FROM orders WHERE org_id = $1 AND import_id = $2 ORDER BY import_line", [shop.orgId, importId])
    ).rows.map((r) => r.import_line as number),
  );

const status = async (token: string, importId?: string) =>
  (await callTool(token, "get_import_status", importId ? { import_id: importId } : {})) as any;

const valid = (product: string, quantity: number, day = 1) => `${shop.customerEmail},2026-09-${String(day).padStart(2, "0")},${product},${quantity}`;
const badEmails = (n: number) => Array.from({ length: n }, () => "not-an-email,2026-11-01,Rice 1kg,1");

describe("the CSV is checked before anything is queued", () => {
  it("splits lines with the header in any order, quoted values and spreadsheet line numbers", () => {
    const rows = parseImportCsv('Product,QUANTITY,order_date,customer_email\r\n"Rice, 1kg",2,2026-11-01,a@b.test\r\n\r\nTea,"3",2026-11-02\n"open,1,2,3\n');
    expect(rows).toEqual([
      { line: 2, cells: ["a@b.test", "2026-11-01", "Rice, 1kg", "2"] },
      { line: 4, cells: [], problem: expect.stringMatching(/^Has 3 values; expected 4/) },
      { line: 5, cells: [], problem: expect.stringMatching(/quote/) },
    ]);
    expect(() => parseImportCsv("email,date,product,qty\nx,y,z,1")).toThrow(ImportInputError);
    expect(() => parseImportCsv(csvOf([]))).toThrow(/no rows/);
    expect(() => parseImportCsv(csvOf(Array.from({ length: 1001 }, () => "a@b.test,2026-11-01,Rice 1kg,1")))).toThrow(/limit is 1000/);
    expect(() => parseImportCsv("x".repeat(100_001))).toThrow(/limit is 100,000/);
  });

  it("refuses a wrong header, an empty file and a member, with nothing recorded or queued", async () => {
    const count = async () => asOwner(async (db) => (await db.query("SELECT count(*)::int AS n FROM imports WHERE org_id = $1", [shop.orgId])).rows[0].n);
    const sentBefore = capture.sent.length;
    const importsBefore = await count();

    const bad = await callConfirmed(shop.token, "bulk_import_orders", { csv: "email,date,item,qty\nx,y,z,1" });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toMatch(/first line must be the header customer_email,order_date,product,quantity/);
    const empty = await callConfirmed(shop.token, "bulk_import_orders", { csv: csvOf([]) });
    expect(empty.content[0].text).toMatch(/no rows/);
    const rep = await signUp("Rep");
    await addMember(shop.orgId, rep.userId, "member");
    const asMember = await callTool(await tokenFor({ userId: rep.userId, orgId: shop.orgId }), "bulk_import_orders", { csv: csvOf([valid("Rice 1kg", 1)]) });
    expect(asMember.content[0].text).toMatch(/^Forbidden \(403\): only company admins can/);

    expect(capture.sent.length).toBe(sentBefore);
    expect(await count()).toBe(importsBefore);
  });
});

describe("an import runs in the background, idempotently", () => {
  it(
    "queues batches of 50 with the tenant envelope, writes good rows as orders and reports bad rows by line",
    async () => {
      const rows = [
        valid("Rice 1kg", 2, 1),
        valid("Tea 100g", 1, 2),
        valid("Salt 800g", 5, 3),
        valid("rice 1kg", 1, 4), // product names match without case, as in create_order
        valid("Tea 100g", 4, 5),
        valid("Rice 1kg", 7, 6),
        valid("Salt 800g", 1, 7),
        valid("Tea 100g", 2, 8), // lines 2–9: eight good rows
        valid("Caviar 50g", 1), // line 10: not in the catalog
        "nobody@example.test,2026-09-01,Rice 1kg,1", // line 11: not a customer
        `${shop.customerEmail},2026-02-30,Rice 1kg,1`, // line 12: no such date
        `${shop.customerEmail},2026-09-01,Rice 1kg,0`, // line 13: quantity 0
        `${shop.customerEmail},2026-09-01,Rice 1kg`, // line 14: a value missing
        ...badEmails(42), // lines 15–56
      ];
      const { result, messages } = await startImport(capture, shop.token, csvOf(rows));
      expect(result.isError).toBeFalsy();
      const importId = result.structuredContent.importId as string;
      expect(result.structuredContent).toMatchObject({ totalRows: 55, batches: 2, notQueued: 0, status: "running" });
      expect(result.content[0].text).toMatch(/^Import [0-9a-f-]{36} started: 55 row\(s\) in 2 batch\(es\)/);

      // Two messages, each with the envelope of the verified request and at most 50 rows.
      expect(messages.map((m) => [m.batch, m.rows.length, m.importId])).toEqual([
        [1, 50, importId],
        [2, 5, importId],
      ]);
      for (const m of messages) expect(m.tenant).toEqual({ orgId: shop.orgId, userId: shop.adminUserId, requestId: expect.any(String) });

      // Nothing is written until the consumer runs.
      expect((await status(shop.token, importId)).structuredContent).toMatchObject({ status: "running", finished: false, rowsDone: 0, rowsPending: 55 });

      // Out of order: the batches are independent.
      for (const m of [messages[1]!, messages[0]!]) {
        const { ids, result: queue } = await deliver([m]);
        expect(queue.explicitAcks).toEqual(ids);
        expect(queue.retryMessages).toEqual([]);
      }

      const done = await status(shop.token, importId);
      expect(done.structuredContent).toMatchObject({
        status: "done",
        finished: true,
        totalRows: 55,
        rowsDone: 8,
        rowsFailed: 47,
        rowsRefused: 0,
        rowsPending: 0,
        moreFailures: 27,
      });
      const failures = done.structuredContent.failures as { line: number; reason: string }[];
      expect(failures).toHaveLength(20);
      expect(failures.slice(0, 5)).toEqual([
        { line: 10, outcome: "failed", reason: "Unknown product(s): Caviar 50g." },
        { line: 11, outcome: "failed", reason: "No customer with the email nobody@example.test in your company." },
        { line: 12, outcome: "failed", reason: "order_date isn't a real date." },
        { line: 13, outcome: "failed", reason: "quantity must be a whole number from 1 to 10000." },
        { line: 14, outcome: "failed", reason: expect.stringMatching(/^Has 3 values; expected 4/) },
      ]);
      expect(done.structuredContent.failureSummary[0]).toEqual({ reason: "customer_email isn't a valid email address.", lines: 42, firstLine: 15 });
      expect(done.content[0].text).toMatch(/is finished: 8 of 55 row\(s\) imported, 47 failed/);
      expect(done.content[0].text).toContain('- line 10 (failed): "Unknown product(s): Caviar 50g."');

      // The eight good lines are eight orders, at catalog prices, keyed by import and line.
      expect(await ordersOf(importId)).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
      const first = await asOwner(async (db) =>
        (
          await db.query(
            `SELECT o.order_date::text AS order_date, i.quantity, i.unit_price::float8 AS unit_price
             FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
             WHERE o.org_id = $1 AND o.import_id = $2 AND o.import_line = 2`,
            [shop.orgId, importId],
          )
        ).rows,
      );
      expect(first).toEqual([{ order_date: "2026-09-01", quantity: 2, unit_price: 300 }]);

      // At-least-once delivery: both batches again, then batch 1 twice at the same moment.
      await deliver(messages);
      await Promise.all([deliver([messages[0]]), deliver([messages[0]])]);
      expect(await ordersOf(importId)).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
      expect((await status(shop.token, importId)).structuredContent).toMatchObject({ rowsDone: 8, rowsFailed: 47 });
    },
    240_000,
  );
});

describe("authority at run time: the consumer re-checks the user before every batch", () => {
  it(
    "a user removed mid-import: the remaining batches are refused, not written, even if they come back",
    async () => {
      const sana = await newAdmin("Sana");
      const csv = csvOf([valid("Rice 1kg", 1), valid("Tea 100g", 1), ...badEmails(48), valid("Rice 1kg", 3), valid("Tea 100g", 3), ...badEmails(48), valid("Salt 800g", 2), valid("Salt 800g", 3)]);
      const { result, messages } = await startImport(capture, sana.token, csv);
      const importId = result.structuredContent.importId as string;
      expect(messages).toHaveLength(3);

      await deliver([messages[0]]);
      expect(await ordersOf(importId)).toEqual([2, 3]);

      // Removed from the company between two batches.
      await env.DB.prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?").bind(shop.orgId, sana.userId).run();
      const { ids, result: queue } = await deliver([messages[1], messages[2]]);
      expect(queue.explicitAcks).toEqual(ids); // refused for good: acked, not retried
      expect(queue.retryMessages).toEqual([]);
      expect(await ordersOf(importId)).toEqual([2, 3]);

      // Added back: the import stays stopped, and a late copy of a batch writes nothing.
      await addMember(shop.orgId, sana.userId, "admin");
      await deliver([messages[1]]);
      expect(await ordersOf(importId)).toEqual([2, 3]);
      const stopped = await status(sana.token, importId);
      expect(stopped.structuredContent).toMatchObject({
        status: "refused",
        finished: true,
        rowsDone: 2,
        rowsFailed: 48,
        rowsRefused: 52,
        rowsPending: 0,
        refusedReason: "The person who started this import is no longer a member of the company, so the remaining rows were not imported.",
      });
      expect(stopped.content[0].text).toMatch(/stopped \(refused\).*\nWhy it stopped: The person who started this import is no longer a member/);
    },
    240_000,
  );

  it(
    "an admin demoted to member mid-import: the next batch is refused with the reason",
    async () => {
      const omar = await newAdmin("Omar");
      const { result, messages } = await startImport(capture, omar.token, csvOf([valid("Rice 1kg", 1), ...badEmails(49), valid("Tea 100g", 2)]));
      const importId = result.structuredContent.importId as string;
      await deliver([messages[0]]);
      await env.DB.prepare("UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?").bind(shop.orgId, omar.userId).run();
      await deliver([messages[1]]);
      expect(await ordersOf(importId)).toEqual([2]);
      // A member may still read their own import's status.
      expect((await status(omar.token, importId)).structuredContent).toMatchObject({
        status: "refused",
        rowsDone: 1,
        rowsRefused: 1,
        refusedReason: "The person who started this import is no longer a company admin, so the remaining rows were not imported.",
      });
    },
    240_000,
  );
});

describe("retries and the dead-letter queue", () => {
  it("a batch whose database can't be reached is retried, then finished as failed by the dead-letter consumer", async () => {
    const huma = await newAdmin("Huma");
    const { result, messages } = await startImport(capture, huma.token, csvOf([valid("Rice 1kg", 1), valid("Tea 100g", 1)]));
    const importId = result.structuredContent.importId as string;

    // The company's database "goes away": its route points at a binding that doesn't exist.
    await env.DB.prepare("INSERT INTO tenant (organizationId, tier, databaseBinding, createdAt) VALUES (?, 'dedicated', 'HYPERDRIVE_GONE', ?)")
      .bind(shop.orgId, new Date().toISOString())
      .run();
    try {
      const { ids, result: queue } = await deliver([messages[0]], { attempts: 2 });
      expect(queue.explicitAcks).toEqual([]);
      // (The test runner records which messages were retried, not the delay asked for.)
      expect(queue.retryMessages.map((m) => m.msgId)).toEqual(ids);
      // The delay grows with each attempt: 10 s per attempt so far, here 20 s.
      const retry = vi.fn();
      const ack = vi.fn();
      const fake = { queue: IMPORT_QUEUE, messages: [{ id: "m1", timestamp: new Date(), attempts: 2, body: messages[0], ack, retry }] };
      await handleImportQueue(fake as unknown as MessageBatch<unknown>, env);
      expect(retry).toHaveBeenCalledWith({ delaySeconds: 20 });
      expect(ack).not.toHaveBeenCalled();
    } finally {
      await env.DB.prepare("DELETE FROM tenant WHERE organizationId = ?").bind(shop.orgId).run();
    }
    expect(await ordersOf(importId)).toEqual([]);

    // After its last retry the message is in the dead-letter queue, whose consumer marks its lines failed.
    const { ids, result: dead } = await deliver([messages[0]], { queue: DEAD_LETTER_QUEUE, attempts: 4 });
    expect(dead.explicitAcks).toEqual(ids);
    const finished = await status(huma.token, importId);
    expect(finished.structuredContent).toMatchObject({ status: "done", finished: true, rowsDone: 0, rowsFailed: 2, rowsPending: 0 });
    expect(finished.structuredContent.failures[0].reason).toMatch(/ran out of retries\. Import these lines again\./);

    // A late copy on the main queue finds every line handled: still no orders.
    await deliver([messages[0]]);
    expect(await ordersOf(importId)).toEqual([]);
  });

  it("acks a malformed message, a forged envelope and an unknown import without writing anything", async () => {
    const before = await asOwner(async (db) => (await db.query("SELECT count(*)::int AS n FROM import_rows WHERE org_id = $1", [shop.orgId])).rows[0].n);
    const { ids, result } = await deliver([
      "not even an object",
      { kind: "order-import", tenant: { orgId: `${shop.orgId}:org:other`, userId: shop.adminUserId, requestId: "r" }, importId: crypto.randomUUID(), batch: 1, rows: [{ line: 2, cells: [] }] },
      { kind: "order-import", tenant: { orgId: shop.orgId, userId: shop.adminUserId, requestId: "r" }, importId: crypto.randomUUID(), batch: 1, rows: [{ line: 2, cells: ["a@b.test", "2026-11-01", "Rice 1kg", "1"] }] },
    ]);
    expect(result.explicitAcks).toEqual(ids);
    expect(result.retryMessages).toEqual([]);
    const after = await asOwner(async (db) => (await db.query("SELECT count(*)::int AS n FROM import_rows WHERE org_id = $1", [shop.orgId])).rows[0].n);
    expect(after).toBe(before);
  });
});

describe("get_import_status", () => {
  it("shows only imports the caller started, in this company", async () => {
    const latest = await status(shop.token);
    expect(latest.isError).toBeFalsy();
    const other = await newAdmin("Zara");
    const theirs = await status(other.token, latest.structuredContent.importId);
    expect(theirs.isError).toBe(true);
    expect(theirs.content[0].text).toMatch(/^No import [0-9a-f-]{36} of yours in this company/);
    expect((await status(other.token)).content[0].text).toMatch(/haven't started any imports/);
  });
});
