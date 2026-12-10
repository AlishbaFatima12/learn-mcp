import { beforeAll, describe, expect, it } from "vitest";
import { callMcp, callTool, joinDemoCompany, signUp, tokenFor } from "./helpers";
import { asOwner } from "./tenants";

// These run against a real, freshly migrated Postgres (a temporary Neon
// branch made by `npm test`), through the HYPERDRIVE binding as the Worker's
// role, under row-level security. The sample data belongs to the demo
// company, so the test user joins it.
let token: string;

beforeAll(async () => {
  const user = await joinDemoCompany((await signUp("Ayesha")).userId, "member");
  token = await tokenFor(user);
});

const ask = (question: string, extra: Record<string, unknown> = {}) =>
  callTool(token, "answer_business_question", { question, ...extra });
const compare = (comparison: string) => callTool(token, "compare_designs", { comparison });

describe("the migrations", () => {
  it("normalize the spreadsheet without losing or inventing a single sale", async () => {
    // As the owner: the 1NF working table isn't granted to the Worker's role.
    const totals = await asOwner(async (db) => {
      const { rows } = await db.query(`
        SELECT (SELECT sum(quantity * unit_price) FROM staging.sales_1nf WHERE org_id = 'demo-stockroom')::text AS first_nf,
               (SELECT sum(quantity * unit_price) FROM order_items WHERE org_id = 'demo-stockroom')::text AS normalized,
               (SELECT count(DISTINCT order_number) FROM staging.flat_sales WHERE org_id = 'demo-stockroom')::int AS flat_orders,
               (SELECT count(*) FROM orders WHERE org_id = 'demo-stockroom')::int AS orders,
               (SELECT count(*) FROM staging.sales_1nf WHERE org_id = 'demo-stockroom')::int AS first_nf_lines,
               (SELECT count(*) FROM order_items WHERE org_id = 'demo-stockroom')::int AS order_items`);
      return rows[0];
    });
    expect(totals.normalized).toBe(totals.first_nf);
    expect(totals.orders).toBe(totals.flat_orders);
    expect(totals.order_items).toBe(totals.first_nf_lines);
  });
});

describe("the sales tools", () => {
  it("lists thirty-six tools, read-only except the fifteen that change something, with a closed list of questions", async () => {
    const { tools } = await callMcp(token, "tools/list");
    const byName = Object.fromEntries(tools.map((t: any) => [t.name, t]));
    expect(Object.keys(byName).sort()).toEqual([
      "add_policy_document",
      "add_to_draft",
      "answer_business_question",
      "approve_report",
      "bulk_import_orders",
      "clear_draft",
      "compare_designs",
      "create_order",
      "describe_schema",
      "find_products",
      "generate_sales_report",
      "get_company_playbook",
      "get_company_settings",
      "get_import_status",
      "get_my_plan",
      "get_order",
      "get_report_status",
      "get_sales_kpis",
      "get_sales_summary",
      "invite_member",
      "list_company_members",
      "list_my_companies",
      "list_orders",
      "list_recent_events",
      "load_skill",
      "open_order_form",
      "remove_member",
      "search_sales_policy",
      "show_sales_dashboard",
      "start_sales_report",
      "submit_draft",
      "subscribe_to_events",
      "update_company_playbook",
      "update_company_settings",
      "upgrade_plan",
      "view_draft",
    ]);
    const WRITES = [
      "add_policy_document",
      "add_to_draft",
      "approve_report",
      "bulk_import_orders",
      "clear_draft",
      "create_order",
      "generate_sales_report",
      "invite_member",
      "remove_member",
      "start_sales_report",
      "submit_draft",
      "subscribe_to_events",
      "update_company_playbook",
      "update_company_settings",
      "upgrade_plan",
    ];
    for (const tool of tools) expect(tool.annotations.readOnlyHint, tool.name).toBe(!WRITES.includes(tool.name));
    expect(byName.create_order.annotations).toMatchObject({ destructiveHint: false, idempotentHint: false });
    expect(byName.update_company_settings.annotations).toMatchObject({ destructiveHint: true, idempotentHint: true });
    expect(byName.get_company_playbook.inputSchema.properties ?? {}).toEqual({});
    // No tool schema may carry a Unicode-class pattern: ChatGPT rejects the whole
    // tool list ("Couldn't update the app") when one does.
    expect(JSON.stringify(tools)).not.toMatch(/\\p{/);
    expect(byName.update_company_playbook.annotations).toMatchObject({ destructiveHint: true, idempotentHint: true });
    expect(byName.invite_member.annotations).toMatchObject({ destructiveHint: false, idempotentHint: true });
    expect(byName.remove_member.annotations).toMatchObject({ destructiveHint: true, idempotentHint: true });
    expect(byName.add_policy_document.annotations).toMatchObject({ destructiveHint: true, idempotentHint: true });
    // Step 11: the draft tools. A quantity replaces a line and clear_draft deletes the
    // draft (destructive); submitting the same draft twice makes one order (idempotent).
    expect(byName.add_to_draft.annotations).toMatchObject({ destructiveHint: true, idempotentHint: true });
    expect(byName.clear_draft.annotations).toMatchObject({ destructiveHint: true, idempotentHint: true });
    expect(byName.submit_draft.annotations).toMatchObject({ destructiveHint: false, idempotentHint: true });
    expect(byName.add_to_draft.inputSchema.properties.items.maxItems).toBe(20);
    // Step 12: each import adds new orders (not idempotent, nothing overwritten);
    // its status is read-only and takes only the import ID.
    expect(byName.bulk_import_orders.annotations).toMatchObject({ destructiveHint: false, idempotentHint: false });
    expect(byName.bulk_import_orders.inputSchema.properties.csv.maxLength).toBe(100_000);
    expect(Object.keys(byName.get_import_status.inputSchema.properties)).toEqual(["import_id"]);
    // Step 13: each start is a new run; approving the same report twice publishes it once.
    expect(byName.start_sales_report.annotations).toMatchObject({ destructiveHint: false, idempotentHint: false });
    expect(byName.approve_report.annotations).toMatchObject({ destructiveHint: false, idempotentHint: true });
    expect(Object.keys(byName.start_sales_report.inputSchema.properties)).toEqual(["year", "confirmation_token"]);
    expect(Object.keys(byName.get_report_status.inputSchema.properties)).toEqual(["report_id"]);
    // Step 16: destructive tools also take the fallback's confirmation_token.
    expect(Object.keys(byName.approve_report.inputSchema.properties)).toEqual(["report_id", "confirmation_token"]);
    expect(byName.view_draft.inputSchema.properties ?? {}).toEqual({});
    expect(byName.submit_draft.inputSchema.properties ?? {}).toEqual({});
    expect(byName.answer_business_question.inputSchema.properties.question.enum).toHaveLength(10);
    // Step 19: the dashboard's panels are a closed list; the model can't invent one.
    expect(byName.show_sales_dashboard.inputSchema.properties.panels.items.enum).toEqual(["kpis", "trend", "top_products", "top_customers", "recent_orders", "draft", "imports", "reports"]);
    // No tool accepts SQL, a company or a user.
    const allInputs = JSON.stringify(tools.map((t: any) => t.inputSchema));
    expect(allInputs).not.toMatch(/"(sql|query|org_?id|user_?id|company)"/i);
  });

  it("links the table, chart and form widgets to their tools, and serves them as MCP Apps pages", async () => {
    const { tools } = await callMcp(token, "tools/list");
    const ui = Object.fromEntries(tools.filter((t: any) => t._meta?.ui).map((t: any) => [t.name, t._meta.ui.resourceUri]));
    expect(ui).toEqual({
      generate_sales_report: "ui://stockroom/task-status.html",
      get_my_plan: "ui://stockroom/plan-card.html",
      get_report_status: "ui://stockroom/task-status.html",
      get_sales_kpis: "ui://stockroom/kpi-card.html",
      get_sales_summary: "ui://stockroom/sales-chart.html",
      list_orders: "ui://stockroom/orders-table.html",
      open_order_form: "ui://stockroom/order-form.html",
      show_sales_dashboard: "ui://stockroom/dashboard.html",
    });
    const { resources } = await callMcp(token, "resources/list");
    const pages = resources.filter((r: any) => r.uri.startsWith("ui://")).map((r: any) => r.uri).sort();
    expect(pages).toEqual([...new Set(Object.values(ui))].sort());
    for (const uri of pages) {
      const { contents } = await callMcp(token, "resources/read", { uri });
      expect(contents[0].mimeType).toBe("text/html;profile=mcp-app");
      // Self-contained: no script or stylesheet loaded from anywhere else.
      expect(contents[0].text).toMatch(/^<!doctype html>/i);
      expect(contents[0].text).not.toMatch(/<script[^>]+src=|<link[^>]+stylesheet/i);
    }
  });

  it("open_order_form returns the company's customers and catalog for the form", async () => {
    const result = await callTool(token, "open_order_form", {});
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.customers.length).toBeGreaterThan(0);
    expect(result.structuredContent.products[0]).toMatchObject({ name: expect.any(String), listPrice: expect.any(Number) });
  });

  it("describes the schema with the company in every primary and foreign key", async () => {
    const result = await callTool(token, "describe_schema");
    const tables = result.structuredContent.tables;
    expect(tables.map((t: any) => t.table)).toEqual(["categories", "products", "customers", "orders", "order_items"]);
    for (const table of tables) {
      expect(table.rowsInYourCompany).toBeGreaterThan(0);
      const keys = table.constraints.filter((c: any) => c.kind === "primary key" || c.kind === "foreign key");
      expect(keys.length).toBeGreaterThan(0);
      for (const key of keys) expect(key.definition).toMatch(/\(org_id, /);
    }
    expect(result.content[0].text).toContain("erDiagram");
  });

  it("answers monthly revenue for twelve months that add up to the total", async () => {
    const months = (await ask("monthly_revenue")).structuredContent.rows;
    expect(months.map((m: any) => m.month)).toEqual([
      "2025-12", "2026-01", "2026-02", "2026-03", "2026-04", "2026-05",
      "2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11",
    ]);
    const sum = months.reduce((total: number, m: any) => total + m.revenue, 0);
    const total = (await compare("total_revenue")).structuredContent.normalized[0].revenue;
    expect(sum).toBeCloseTo(total, 2);
  });

  it("filters by date and limits top lists", async () => {
    const november = (await ask("monthly_revenue", { from: "2026-11-01", to: "2026-11-30" })).structuredContent.rows;
    expect(november.map((m: any) => m.month)).toEqual(["2026-11"]);

    const top = (await ask("top_products", { limit: 3 })).structuredContent.rows;
    expect(top).toHaveLength(3);
    expect(top[0].revenue).toBeGreaterThanOrEqual(top[1].revenue);
    expect(top[1].revenue).toBeGreaterThanOrEqual(top[2].revenue);

    const backwards = await ask("monthly_revenue", { from: "2026-11-30", to: "2026-11-01" });
    expect(backwards.isError).toBe(true);
  });

  it("finds the price change, the lapsed customer and the products never sold", async () => {
    const prices = (await ask("price_changes")).structuredContent.rows;
    expect(prices).toContainEqual(expect.objectContaining({
      product: "Basmati Rice 5kg", lowest_sale_price: 2400, highest_sale_price: 2600, list_price_now: 2600,
    }));

    const inactive = (await ask("inactive_customers")).structuredContent.rows.map((r: any) => r.customer);
    expect(inactive).toContain("Gwadar Fresh");

    const neverSold = (await ask("products_never_sold")).structuredContent.rows.map((r: any) => r.product);
    expect(neverSold).toEqual(["Green Tea 25 bags", "Jasmine Rice 5kg"]);
  });

  it("rejects a question that isn't on the list", async () => {
    const result = await ask("drop_all_tables").catch((error: Error) => ({ isError: true, thrown: error.message }));
    expect(result.isError).toBe(true);
  });
});

describe("compare_designs", () => {
  it("shows Karachi Foods with two cities in the sheet and one in customers", async () => {
    const result = (await compare("customer_details")).structuredContent;
    const karachiFlat = result.flat.find((r: any) => r.email === "orders@karachifoods.pk");
    expect(karachiFlat.cities).toEqual(["Hyderabad", "Karachi"]);
    const karachi = result.normalized.find((r: any) => r.email === "orders@karachifoods.pk");
    expect(karachi.city).toBe("Hyderabad");
    expect(result.normalForm).toBe("3NF");
  });

  it("shows the sheet undercounting revenue because of multi-product cells (1NF)", async () => {
    const result = (await compare("total_revenue")).structuredContent;
    expect(result.flat[0].rows_with_several_products).toBeGreaterThan(0);
    expect(result.flat[0].revenue_from_summable_rows).toBeLessThan(result.normalized[0].revenue);
  });

  it("shows one customer counted twice by name, and once in customers", async () => {
    const result = (await compare("customer_count")).structuredContent;
    expect(result.flat[0].distinct_names).toBeGreaterThan(result.flat[0].distinct_emails);
    expect(result.normalized[0].customers).toBe(result.flat[0].distinct_emails);
  });

  it("shows the category and tax-rate conflicts, gone after normalizing", async () => {
    const categories = (await compare("product_categories")).structuredContent;
    expect(categories.flat).toContainEqual(expect.objectContaining({ product: "Cooking Oil 1L" }));
    expect(categories.normalized).toEqual([{ product: "Cooking Oil 1L", category: "Oils & Ghee" }]);

    const taxes = (await compare("category_tax_rates")).structuredContent;
    expect(taxes.flat.map((r: any) => r.category)).toEqual(["Beverages"]);
    expect(taxes.normalized.find((r: any) => r.category === "Beverages").tax_rate).toBe(0.18);
  });
});
