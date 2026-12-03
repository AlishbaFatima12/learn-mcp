import { env } from "cloudflare:workers";
import { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { withReadOnlyDb } from "../src/db";
import { callMcp, callTool, joinDemoCompany, signUp, tokenFor } from "./helpers";

// These run against a real, freshly migrated Postgres (a temporary Neon
// branch made by `npm test`), as the Worker's read-only role. The sample
// data belongs to the demo company, so the test user joins it.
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
    const totals = await withReadOnlyDb(env.DATABASE_URL, async (db) => {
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

  it("leave the Worker's database user unable to write anything", async () => {
    const client = new Client({ connectionString: env.DATABASE_URL });
    client.on("error", () => {});
    await client.connect();
    try {
      await expect(
        client.query("INSERT INTO categories (org_id, name, tax_rate) VALUES ('demo-stockroom', 'Hacked', 0)"),
      ).rejects.toThrow(/permission denied/);
      await expect(client.query("DROP TABLE order_items")).rejects.toThrow(/owner|permission denied/);
      await expect(client.query("SELECT * FROM schema_migrations")).rejects.toThrow(/permission denied/);
    } finally {
      await client.end();
    }
  });
});

describe("the sales tools", () => {
  it("lists four read-only tools with a closed list of questions", async () => {
    const { tools } = await callMcp(token, "tools/list");
    const byName = Object.fromEntries(tools.map((t: any) => [t.name, t]));
    expect(Object.keys(byName).sort()).toEqual([
      "answer_business_question",
      "compare_designs",
      "describe_schema",
      "list_company_members",
    ]);
    for (const tool of tools) expect(tool.annotations.readOnlyHint).toBe(true);
    expect(byName.answer_business_question.inputSchema.properties.question.enum).toHaveLength(10);
    // No tool accepts SQL, a company or a user.
    const allInputs = JSON.stringify(tools.map((t: any) => t.inputSchema));
    expect(allInputs).not.toMatch(/"(sql|query|org_?id|user_?id|company)"/i);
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
