import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db";
import * as imports from "../src/imports";
import * as orders from "../src/orders";
import * as reports from "../src/reports";
import * as sales from "../src/sales";
import { testEmbed, toPgVector } from "../src/embedding";
import * as search from "../src/search";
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
  orders: ["createOrder", "getOrder", "listOrders", "orderFormOptions", "salesSummary"],
  // getCompanySettings and updateCompanySettings add only the KV cache around
  // readSettings and writeSettings (checked below); the cache key is tested in test/tenancy.
  settings: ["getCompanySettings", "readSettings", "updateCompanySettings", "writeSettings"],
  // citeOrAbstain and preparePolicyDocument touch no database; the rest are checked below.
  search: ["citeOrAbstain", "findProducts", "nearestPassages", "preparePolicyDocument", "replacePolicyDocument", "searchPolicies"],
  // Step 12. The producer and consumer (startImport, runImportBatch,
  // deadLetterBatch, handleImportQueue) are run end to end, as both companies,
  // in test/imports.test.ts and test/tenancy; importStatus is checked below.
  imports: ["deadLetterBatch", "handleImportQueue", "importStatus", "runImportBatch", "startImport"],
  // Step 13. computeReport touches no database; runState and sendApproval only
  // call the Workflow binding; startReport and publishReport run end to end in
  // test/reports.test.ts and test/tenancy. readOrdersPage and reportStatus are checked below.
  // Step 14: cancelReport, checkConfirmation and sendConfirmation are covered by
  // test/tasks.test.ts (they go through withTenantDb or the Workflow); countOrders is checked below.
  reports: [
    "cancelReport",
    "checkConfirmation",
    "computeReport",
    "countOrders",
    "publishReport",
    "readOrdersPage",
    "reportStatus",
    "runState",
    "sendApproval",
    "sendConfirmation",
    "startReport",
  ],
};

describe("query check: every tool query filters by company itself", () => {
  it("covers every exported query function", () => {
    const functions = (module: object) =>
      Object.entries(module).filter(([, v]) => typeof v === "function" && v.length >= 2).map(([name]) => name).sort();
    expect(functions(sales)).toEqual(CHECKED.sales);
    expect(functions(orders)).toEqual(CHECKED.orders);
    expect(functions(settings)).toEqual(CHECKED.settings);
    expect(functions(search)).toEqual(CHECKED.search);
    expect(functions(imports)).toEqual(CHECKED.imports);
    expect(functions(reports)).toEqual(CHECKED.reports);
  });

  it("search_sales_policy, find_products and add_policy_document", async () => {
    const org = company.orgId;
    // Both companies get the SAME document and products, so a query without
    // its own company filter would return the other company's rows too.
    const doc = (orgId: string) =>
      asOwner(async (db) => {
        await db.query("BEGIN");
        await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
        const passages = await search.preparePolicyDocument(async (t) => testEmbed(t), "Discount policy", "1. Up to 10% off.\n2. More needs a manager.");
        await search.replacePolicyDocument(db, orgId, "test", { documentId: "discounts", title: "Discount policy", passages });
        const [vector] = testEmbed(["Rice 1kg: long grain rice"]);
        await db.query("UPDATE products SET description = 'long grain rice', description_embedding = $2::vector WHERE org_id = $1", [orgId, toPgVector(vector!)]);
        await db.query("COMMIT");
      });
    await doc(org);
    await doc(other.orgId);
    const [question] = testEmbed(["how much discount can I give"]);
    await sameBothWays("nearestPassages", (db) => search.nearestPassages(db, org, question!));
    await sameBothWays("searchPolicies", (db) => search.searchPolicies(db, org, question!, 0));
    await sameBothWays("findProducts", (db) => search.findProducts(db, org, question!, 5));
    const owner = await bypassingRls((db) => search.nearestPassages(db, org, question!, 10));
    expect(owner).toHaveLength(2); // this company's two rules, not four

    // Replacing as the owner (rolled back) touches only this company's document.
    const others = await bypassingRls(async (db) => {
      const passages = await search.preparePolicyDocument(async (t) => testEmbed(t), "Discount policy", "1. No discounts.");
      await search.replacePolicyDocument(db, org, "me", { documentId: "discounts", title: "Discount policy", passages });
      return search.nearestPassages(db, other.orgId, question!, 10);
    });
    expect(others).toHaveLength(2);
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
    await sameBothWays("orderFormOptions", (db) => orders.orderFormOptions(db, org));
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

  it("get_import_status (the same import ID and user in both companies)", async () => {
    // The other company has an import with the SAME ID, started by the SAME
    // user ID, with more lines: a query without its own company filter mixes them.
    const importId = crypto.randomUUID();
    await asOwner(async (db) => {
      for (const [org, rows] of [[company.orgId, 2], [other.orgId, 5]] as const) {
        await db.query("INSERT INTO imports (org_id, import_id, started_by, total_rows, batch_count) VALUES ($1, $2, 'same-user', $3, 1)", [org, importId, rows]);
        await db.query(
          "INSERT INTO import_rows (org_id, import_id, line, outcome, reason) SELECT $1, $2, line, 'failed', 'bad' FROM generate_series(2, $3 + 1) AS line",
          [org, importId, rows],
        );
      }
    });
    await sameBothWays("importStatus by ID", (db) => imports.importStatus(db, company.orgId, "same-user", importId));
    await sameBothWays("importStatus latest", (db) => imports.importStatus(db, company.orgId, "same-user"));
    const owner = await bypassingRls((db) => imports.importStatus(db, company.orgId, "same-user", importId));
    expect(owner).toMatchObject({ totalRows: 2, rowsFailed: 2 });
  });

  it("the sales report's page reads and get_report_status (the same report ID and user in both companies)", async () => {
    // Both companies have orders in 2026 (makeCompany), and a report with the SAME ID by the SAME user.
    const reportId = crypto.randomUUID();
    await asOwner(async (db) => {
      for (const [org, year] of [[company.orgId, 2026], [other.orgId, 2024]] as const) {
        await db.query("INSERT INTO sales_reports (org_id, report_id, started_by, year) VALUES ($1, $2, 'same-user', $3)", [org, reportId, year]);
      }
    });
    await sameBothWays("readOrdersPage", (db) => reports.readOrdersPage(db, company.orgId, 2026, 0));
    await sameBothWays("readOrdersPage, 18 months", (db) => reports.readOrdersPage(db, company.orgId, 2026, 0, 18));
    await sameBothWays("countOrders", (db) => reports.countOrders(db, company.orgId, 2026, 18));
    await sameBothWays("reportStatus by ID", (db) => reports.reportStatus(db, company.orgId, "same-user", reportId));
    await sameBothWays("reportStatus latest", (db) => reports.reportStatus(db, company.orgId, "same-user"));
    const page = await asWorker((db) => reports.readOrdersPage(db, company.orgId, 2026, 0));
    expect(page.partial).toMatchObject({ orders: 2 });
    expect(page.nextAfter).toBeNull();
    expect(await bypassingRls((db) => reports.reportStatus(db, company.orgId, "same-user", reportId))).toMatchObject({ year: 2026 });
  });
});
