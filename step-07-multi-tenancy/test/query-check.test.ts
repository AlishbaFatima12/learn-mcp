import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db";
import * as orders from "../src/orders";
import * as sales from "../src/sales";
import * as settings from "../src/settings";
import { asOwner, freshOrgId, makeCompany } from "./tenants";

// The query check: catches what the data matrix can't.
//
// If a tool's query forgets `org_id = $1`, row-level security still hides the
// other companies' rows, so every tool answers correctly and the data matrix
// passes. The bug is real all the same: one policy change, or one role with
// BYPASSRLS, and that query leaks.
//
// So this runs every tool query twice for the same company: once as the
// Worker does (stockroom_app inside forTenant, RLS on), and once as the owner,
// which BYPASSES row-level security, on this test database full of other
// companies' rows. A query that filters by company itself gives the same
// answer both ways; one that doesn't returns other companies' rows as the
// owner, and the answers differ.

let company: Awaited<ReturnType<typeof makeCompany>>;
let other: Awaited<ReturnType<typeof makeCompany>>;

beforeAll(async () => {
  company = await makeCompany(freshOrgId("qc"));
  other = await makeCompany(freshOrgId("qc-other")); // same product names, so a leak shows
});

const asWorker = <T>(work: (db: Client) => Promise<T>) => forTenant(env.HYPERDRIVE.connectionString, company.orgId, work);

/** As the owner (RLS bypassed), in a transaction that is always rolled back. */
const bypassingRls = <T>(work: (db: Client) => Promise<T>) =>
  asOwner(async (db) => {
    await db.query("BEGIN");
    try {
      return await work(db);
    } finally {
      await db.query("ROLLBACK");
    }
  });

async function sameBothWays<T>(label: string, work: (db: Client) => Promise<T>) {
  const [worker, owner] = [await asWorker(work), await bypassingRls(work)];
  expect(owner, label).toEqual(worker);
}

/** Every query function the tools use, so a new one can't be added unchecked. */
const CHECKED = {
  sales: ["askQuestion", "compareDesigns", "describeSchema", "hasSalesData"],
  orders: ["createOrder", "getOrder", "listOrders", "salesSummary"],
  // getCompanySettings and updateCompanySettings add only the KV cache around
  // readSettings and writeSettings (checked below); the cache key is tested in test/tenancy.
  settings: ["getCompanySettings", "readSettings", "updateCompanySettings", "writeSettings"],
};

describe("query check: every tool query filters by company itself", () => {
  it("covers every exported query function", () => {
    const functions = (module: object) =>
      Object.entries(module).filter(([, v]) => typeof v === "function" && v.length >= 2).map(([name]) => name).sort();
    expect(functions(sales)).toEqual(CHECKED.sales);
    expect(functions(orders)).toEqual(CHECKED.orders);
    expect(functions(settings)).toEqual(CHECKED.settings);
  });

  it("describe_schema, answer_business_question and compare_designs", async () => {
    const org = company.orgId;
    await sameBothWays("describeSchema", (db) => sales.describeSchema(db, org));
    await sameBothWays("hasSalesData", (db) => sales.hasSalesData(db, org));
    for (const question of sales.QUESTION_NAMES) {
      await sameBothWays(question, (db) => sales.askQuestion(db, org, question, { limit: 20 }));
    }
    for (const comparison of sales.COMPARISON_NAMES) {
      await sameBothWays(comparison, (db) => sales.compareDesigns(db, org, comparison));
    }
  });

  it("list_orders and get_sales_summary", async () => {
    const org = company.orgId;
    await sameBothWays("listOrders", (db) => orders.listOrders(db, org, { limit: 50 }));
    await sameBothWays("listOrders filtered", (db) =>
      orders.listOrders(db, org, { limit: 50, customer: "Test", product: "Rice", from: "2026-01-01", to: "2026-12-31" }),
    );
    const firstPage = await asWorker((db) => orders.listOrders(db, org, { limit: 1 }));
    await sameBothWays("listOrders page 2", (db) => orders.listOrders(db, org, { limit: 1, cursor: firstPage.nextCursor! }));
    for (const groupBy of orders.SUMMARY_GROUPS) {
      await sameBothWays(`salesSummary ${groupBy}`, (db) => orders.salesSummary(db, org, { groupBy, limit: 50 }));
    }
  });

  it("create_order (rolled back as the owner)", async () => {
    const input = { customerEmail: company.customerEmail, orderDate: "2026-12-02", items: [{ product: "Tea 100g", quantity: 2 }] };
    const owner = await bypassingRls((db) => orders.createOrder(db, company.orgId, input));
    // Same number the Worker would give next, same catalog price.
    expect(owner).toMatchObject({ orderNumber: "SO-1003", customer: "Test Shop", total: 900 });

    // Another company's customer stays "not found" even with RLS bypassed.
    await expect(
      bypassingRls((db) => orders.createOrder(db, company.orgId, { ...input, customerEmail: other.customerEmail })),
    ).rejects.toThrow(/No customer with the email/);
  });

  it("get_order", async () => {
    const org = company.orgId;
    await sameBothWays("getOrder", (db) => orders.getOrder(db, org, "SO-1001"));
    await sameBothWays("getOrder lower case", (db) => orders.getOrder(db, org, "so-1002"));
    await sameBothWays("getOrder missing", (db) => orders.getOrder(db, org, "SO-9999"));
    // Both companies have an SO-1001; with RLS bypassed it must still be this company's.
    const owner = await bypassingRls((db) => orders.getOrder(db, org, "SO-1001"));
    expect(owner).toMatchObject({ order_number: "SO-1001", total: 1050 });
  });

  it("get_company_settings and update_company_settings (written as the owner, rolled back)", async () => {
    const org = company.orgId;
    // Another company's settings exist, so a query without its own filter shows them.
    await asOwner((db) => settings.writeSettings(db, other.orgId, "someone", { currency: "USD", largeOrderThreshold: 99 }));
    await sameBothWays("readSettings", (db) => settings.readSettings(db, org));
    const written = await bypassingRls(async (db) => {
      await settings.writeSettings(db, org, "me", { currency: "EUR" });
      return settings.readSettings(db, org);
    });
    expect(written).toMatchObject({ currency: "EUR", fiscalYearStartMonth: 7, largeOrderThreshold: 1200 });
    // The other company's row is untouched by this company's write.
    const others = await bypassingRls(async (db) => {
      await settings.writeSettings(db, org, "me", { currency: "EUR" });
      return settings.readSettings(db, other.orgId);
    });
    expect(others).toMatchObject({ currency: "USD", largeOrderThreshold: 99 });
  });
});
