import type { Client } from "pg";

/**
 * Every query the sales tools can run. The SQL is fixed and reviewed here;
 * the model only picks a question by name and fills in typed parameters.
 * $1 is always the caller's company (org_id) from the verified token, so
 * every query is scoped to one company. Money is summed as numeric, then
 * rounded and returned as a JSON number.
 */

/** The normalized tables, in the order a reader should meet them. */
export const SALES_TABLES = ["categories", "products", "customers", "orders", "order_items"] as const;

/** The design, for the model to show or explain. */
export const ER_DIAGRAM = `erDiagram
  categories ||--o{ products : "groups"
  customers ||--o{ orders : "places"
  orders ||--|{ order_items : "contains"
  products ||--o{ order_items : "sold as"
  categories { text org_id PK; int category_id PK; text name; numeric tax_rate }
  products { text org_id PK; int product_id PK; int category_id FK; text name; numeric list_price }
  customers { text org_id PK; int customer_id PK; text name; text email; text city }
  orders { text org_id PK; int order_id PK; text order_number; int customer_id FK; date order_date }
  order_items { text org_id PK; int order_id PK; int product_id PK; int quantity; numeric unit_price }`;

// Orders in the company and inside the optional date range ($2 from, $3 to).
const IN_RANGE = "o.org_id = $1 AND ($2::date IS NULL OR o.order_date >= $2::date) AND ($3::date IS NULL OR o.order_date <= $3::date)";
const LINES = "JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id";
const REVENUE = "round(sum(i.quantity * i.unit_price), 2)::float8";

interface Question {
  title: string;
  /** Which parameters the SQL uses after $1: the date range ($2, $3) and the row limit ($4). */
  uses: "org" | "dates" | "dates+limit";
  sql: string;
}

export const QUESTIONS = {
  monthly_revenue: {
    title: "Revenue and orders per month",
    uses: "dates",
    sql: `SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
                 count(DISTINCT o.order_id)::int AS orders, ${REVENUE} AS revenue
          FROM orders o ${LINES}
          WHERE ${IN_RANGE}
          GROUP BY 1 ORDER BY 1`,
  },
  top_products: {
    title: "Top products by revenue",
    uses: "dates+limit",
    sql: `SELECT p.name AS product, c.name AS category, sum(i.quantity)::int AS units, ${REVENUE} AS revenue
          FROM orders o ${LINES}
          JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
          JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
          WHERE ${IN_RANGE}
          GROUP BY p.product_id, p.name, c.name
          ORDER BY revenue DESC, product LIMIT $4`,
  },
  best_customers: {
    title: "Best customers by revenue",
    uses: "dates+limit",
    sql: `SELECT cu.name AS customer, cu.city, count(DISTINCT o.order_id)::int AS orders, ${REVENUE} AS revenue
          FROM orders o ${LINES}
          JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
          WHERE ${IN_RANGE}
          GROUP BY cu.customer_id, cu.name, cu.city
          ORDER BY revenue DESC, customer LIMIT $4`,
  },
  revenue_by_category: {
    title: "Revenue and sales tax by category",
    uses: "dates",
    sql: `SELECT c.name AS category, c.tax_rate::float8 AS tax_rate, sum(i.quantity)::int AS units,
                 ${REVENUE} AS revenue, round(sum(i.quantity * i.unit_price) * c.tax_rate, 2)::float8 AS sales_tax
          FROM orders o ${LINES}
          JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
          JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
          WHERE ${IN_RANGE}
          GROUP BY c.category_id, c.name, c.tax_rate
          ORDER BY revenue DESC`,
  },
  revenue_by_city: {
    title: "Revenue by customer city (each customer's current city)",
    uses: "dates",
    sql: `SELECT cu.city, count(DISTINCT cu.customer_id)::int AS customers,
                 count(DISTINCT o.order_id)::int AS orders, ${REVENUE} AS revenue
          FROM orders o ${LINES}
          JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
          WHERE ${IN_RANGE}
          GROUP BY cu.city
          ORDER BY revenue DESC`,
  },
  average_order_value: {
    title: "Average order value per month",
    uses: "dates",
    sql: `SELECT to_char(date_trunc('month', t.order_date), 'YYYY-MM') AS month, count(*)::int AS orders,
                 round(avg(t.total), 2)::float8 AS average_order_value
          FROM (SELECT o.order_id, o.order_date, sum(i.quantity * i.unit_price) AS total
                FROM orders o ${LINES}
                WHERE ${IN_RANGE}
                GROUP BY o.order_id, o.order_date) AS t
          GROUP BY 1 ORDER BY 1`,
  },
  repeat_customers: {
    title: "Repeat customers (two or more orders)",
    uses: "dates",
    sql: `SELECT cu.name AS customer, cu.city, count(*)::int AS orders,
                 min(o.order_date)::text AS first_order, max(o.order_date)::text AS last_order
          FROM orders o
          JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
          WHERE ${IN_RANGE}
          GROUP BY cu.customer_id, cu.name, cu.city
          HAVING count(*) >= 2
          ORDER BY orders DESC, customer`,
  },
  inactive_customers: {
    title: "Customers with no order in the 60 days before the end of the range (or of the data)",
    uses: "dates",
    sql: `WITH ref AS (
            SELECT coalesce($3::date, max(order_date)) AS day FROM orders WHERE org_id = $1
          ), last_orders AS (
            SELECT cu.name, cu.city, max(o.order_date) AS last_order
            FROM customers cu
            LEFT JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
              AND ($2::date IS NULL OR o.order_date >= $2::date) AND ($3::date IS NULL OR o.order_date <= $3::date)
            WHERE cu.org_id = $1
            GROUP BY cu.customer_id, cu.name, cu.city
          )
          SELECT l.name AS customer, l.city, l.last_order::text AS last_order,
                 (ref.day - l.last_order)::int AS days_since_last_order
          FROM last_orders l CROSS JOIN ref
          WHERE l.last_order IS NULL OR ref.day - l.last_order >= 60
          ORDER BY l.last_order NULLS FIRST, customer`,
  },
  price_changes: {
    title: "Products sold at more than one price (why order lines keep their own price)",
    uses: "dates",
    sql: `SELECT p.name AS product, p.list_price::float8 AS list_price_now,
                 min(i.unit_price)::float8 AS lowest_sale_price, max(i.unit_price)::float8 AS highest_sale_price,
                 count(DISTINCT i.unit_price)::int AS distinct_prices,
                 min(o.order_date) FILTER (WHERE i.unit_price = p.list_price)::text AS current_price_since
          FROM orders o ${LINES}
          JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
          WHERE ${IN_RANGE}
          GROUP BY p.product_id, p.name, p.list_price
          HAVING count(DISTINCT i.unit_price) > 1
          ORDER BY product`,
  },
  products_never_sold: {
    title: "Products in the catalog that have never been sold",
    uses: "org",
    sql: `SELECT p.name AS product, c.name AS category, p.list_price::float8 AS list_price
          FROM products p
          JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
          WHERE p.org_id = $1
            AND NOT EXISTS (SELECT 1 FROM order_items i WHERE i.org_id = p.org_id AND i.product_id = p.product_id)
          ORDER BY product`,
  },
} satisfies Record<string, Question>;

export type QuestionName = keyof typeof QUESTIONS;
export const QUESTION_NAMES = Object.keys(QUESTIONS) as [QuestionName, ...QuestionName[]];

export interface AskOptions {
  from?: string;
  to?: string;
  limit: number;
}

export async function askQuestion(db: Client, orgId: string, name: QuestionName, options: AskOptions) {
  const question: Question = QUESTIONS[name];
  const params: unknown[] = [orgId];
  if (question.uses !== "org") params.push(options.from ?? null, options.to ?? null);
  if (question.uses === "dates+limit") params.push(options.limit);
  const { rows } = await db.query(question.sql, params);
  return { title: question.title, rows: rows as Record<string, unknown>[] };
}

/**
 * The same question asked of the flat spreadsheet (staging.flat_sales) and
 * of the normalized tables. Each says which normal form fixes the problem.
 */
interface Comparison {
  title: string;
  normalForm: "1NF" | "2NF" | "3NF";
  explanation: string;
  flatSql: string;
  normalizedSql: string;
}

// Flat rows that hold one product each; rows with "A; B" can't be summed.
const FLAT_LINE_REVENUE = "CASE WHEN unit_price NOT LIKE '%;%' THEN unit_price::numeric * quantity::integer END";
const CONFLICTING_CUSTOMERS = `SELECT customer_email FROM staging.flat_sales WHERE org_id = $1
  GROUP BY customer_email HAVING count(DISTINCT customer_name) > 1 OR count(DISTINCT customer_city) > 1`;

export const COMPARISONS = {
  customer_details: {
    title: "One customer, several names or cities",
    normalForm: "3NF",
    explanation:
      "In the flat sheet the customer's name and city are typed again on every row, so a change (a move, a new spelling) reaches only some rows: an update anomaly. In 3NF they depend on the customer, so they live once in customers, and every order points at that one row.",
    flatSql: `SELECT customer_email AS email,
                     array_agg(DISTINCT customer_name ORDER BY customer_name) AS names,
                     array_agg(DISTINCT customer_city ORDER BY customer_city) AS cities,
                     count(*)::int AS rows
              FROM staging.flat_sales WHERE org_id = $1
              GROUP BY customer_email
              HAVING count(DISTINCT customer_name) > 1 OR count(DISTINCT customer_city) > 1
              ORDER BY email`,
    normalizedSql: `SELECT email, name, city FROM customers
                    WHERE org_id = $1 AND email IN (${CONFLICTING_CUSTOMERS})
                    ORDER BY email`,
  },
  product_categories: {
    title: "One product filed under several categories",
    normalForm: "2NF",
    explanation:
      "A product's category depends only on the product (part of the order-line key), yet the flat sheet repeats it on every sale, so a few rows disagree. In 2NF the product's facts move to products, where each product has exactly one category.",
    flatSql: `SELECT product, array_agg(DISTINCT category ORDER BY category) AS categories, count(*)::int AS rows
              FROM staging.flat_sales WHERE org_id = $1 AND product NOT LIKE '%;%'
              GROUP BY product HAVING count(DISTINCT category) > 1
              ORDER BY product`,
    normalizedSql: `SELECT p.name AS product, c.name AS category
                    FROM products p JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
                    WHERE p.org_id = $1 AND p.name IN (
                      SELECT product FROM staging.flat_sales WHERE org_id = $1 AND product NOT LIKE '%;%'
                      GROUP BY product HAVING count(DISTINCT category) > 1)
                    ORDER BY product`,
  },
  category_tax_rates: {
    title: "One category, several tax rates",
    normalForm: "3NF",
    explanation:
      "The tax rate depends on the category, not on the product or the sale (product -> category -> tax rate, a transitive dependency). Repeated on every row, one row got it wrong. In 3NF the rate is stored once, in categories.",
    flatSql: `SELECT category, array_agg(DISTINCT category_tax_rate ORDER BY category_tax_rate) AS tax_rates, count(*)::int AS rows
              FROM staging.flat_sales WHERE org_id = $1 AND category NOT LIKE '%;%'
              GROUP BY category HAVING count(DISTINCT category_tax_rate) > 1
              ORDER BY category`,
    normalizedSql: `SELECT name AS category, tax_rate::float8 AS tax_rate FROM categories
                    WHERE org_id = $1 ORDER BY name`,
  },
  total_revenue: {
    title: "Total revenue",
    normalForm: "1NF",
    explanation:
      "Some flat rows hold several products, prices and quantities in one cell (\"A; B\"), which SQL can't multiply or add, so a plain SUM over the sheet misses those sales. In 1NF each cell holds one value, so every sale is counted.",
    flatSql: `SELECT round(sum(${FLAT_LINE_REVENUE}), 2)::float8 AS revenue_from_summable_rows,
                     count(*) FILTER (WHERE unit_price LIKE '%;%')::int AS rows_with_several_products,
                     count(*)::int AS rows
              FROM staging.flat_sales WHERE org_id = $1`,
    normalizedSql: `SELECT round(sum(quantity * unit_price), 2)::float8 AS revenue, count(*)::int AS order_lines
                    FROM order_items WHERE org_id = $1`,
  },
  customer_count: {
    title: "How many customers?",
    normalForm: "3NF",
    explanation:
      "Counting distinct names in the flat sheet counts one customer twice when its name was typed two ways. With a customers table keyed per company and unique by email, each customer is one row.",
    flatSql: `SELECT count(DISTINCT customer_name)::int AS distinct_names,
                     count(DISTINCT lower(customer_email))::int AS distinct_emails
              FROM staging.flat_sales WHERE org_id = $1`,
    normalizedSql: "SELECT count(*)::int AS customers FROM customers WHERE org_id = $1",
  },
  revenue_by_city: {
    title: "Revenue by city",
    normalForm: "3NF",
    explanation:
      "The flat sheet files each sale under whatever city that row says, so a customer who moved is split across two cities (and rows with several products can't be summed at all). Normalized, each customer has one current city, so all of their sales count there.",
    flatSql: `SELECT customer_city AS city, round(sum(${FLAT_LINE_REVENUE}), 2)::float8 AS revenue
              FROM staging.flat_sales WHERE org_id = $1
              GROUP BY customer_city ORDER BY revenue DESC NULLS LAST`,
    normalizedSql: `SELECT cu.city, round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue
                    FROM order_items i
                    JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
                    JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
                    WHERE i.org_id = $1
                    GROUP BY cu.city ORDER BY revenue DESC`,
  },
} satisfies Record<string, Comparison>;

export type ComparisonName = keyof typeof COMPARISONS;
export const COMPARISON_NAMES = Object.keys(COMPARISONS) as [ComparisonName, ...ComparisonName[]];

export async function compareDesigns(db: Client, orgId: string, name: ComparisonName) {
  const comparison: Comparison = COMPARISONS[name];
  const flat = await db.query(comparison.flatSql, [orgId]);
  const normalized = await db.query(comparison.normalizedSql, [orgId]);
  return {
    title: comparison.title,
    normalForm: comparison.normalForm,
    explanation: comparison.explanation,
    flat: flat.rows as Record<string, unknown>[],
    normalized: normalized.rows as Record<string, unknown>[],
  };
}

/** True if the company has any sales data, flat or normalized. */
export async function hasSalesData(db: Client, orgId: string): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT EXISTS (SELECT 1 FROM orders WHERE org_id = $1)
         OR EXISTS (SELECT 1 FROM staging.flat_sales WHERE org_id = $1) AS has_data`,
    [orgId],
  );
  return rows[0]?.has_data === true;
}

interface ColumnInfo {
  table: string;
  column: string;
  type: string;
  nullable: boolean;
}

interface ConstraintInfo {
  table: string;
  name: string;
  kind: "primary key" | "foreign key" | "unique" | "check";
  definition: string;
}

const CONSTRAINT_KINDS: Record<string, ConstraintInfo["kind"]> = { p: "primary key", f: "foreign key", u: "unique", c: "check" };

/** The normalized tables' columns, keys and checks, from Postgres's own catalog, plus this company's row counts. */
export async function describeSchema(db: Client, orgId: string) {
  const tables = [...SALES_TABLES];
  const columns = await db.query(
    `SELECT table_name AS table, column_name AS column, data_type AS type, is_nullable = 'YES' AS nullable
     FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = ANY($1)
     ORDER BY array_position($1, table_name::text), ordinal_position`,
    [tables],
  );
  const constraints = await db.query(
    `SELECT con.conrelid::regclass::text AS table, con.conname AS name, con.contype AS kind,
            pg_get_constraintdef(con.oid) AS definition
     FROM pg_constraint con
     JOIN pg_namespace n ON n.oid = con.connamespace
     WHERE n.nspname = 'public' AND con.conrelid::regclass::text = ANY($1)
     ORDER BY array_position($1, con.conrelid::regclass::text), con.contype DESC, con.conname`,
    [tables],
  );
  const counts = await db.query(
    `SELECT (SELECT count(*) FROM categories WHERE org_id = $1)::int AS categories,
            (SELECT count(*) FROM products WHERE org_id = $1)::int AS products,
            (SELECT count(*) FROM customers WHERE org_id = $1)::int AS customers,
            (SELECT count(*) FROM orders WHERE org_id = $1)::int AS orders,
            (SELECT count(*) FROM order_items WHERE org_id = $1)::int AS order_items,
            (SELECT count(*) FROM staging.flat_sales WHERE org_id = $1)::int AS flat_sales_rows`,
    [orgId],
  );

  const rowCounts = counts.rows[0] as Record<string, number>;
  const allConstraints = (constraints.rows as { table: string; name: string; kind: string; definition: string }[]).map(
    (c): ConstraintInfo => ({ ...c, kind: CONSTRAINT_KINDS[c.kind] ?? "check" }),
  );

  return {
    tables: tables.map((table) => ({
      table,
      rowsInYourCompany: rowCounts[table] ?? 0,
      columns: (columns.rows as ColumnInfo[])
        .filter((c) => c.table === table)
        .map(({ column, type, nullable }) => ({ column, type, nullable })),
      constraints: allConstraints
        .filter((c) => c.table === table)
        .map(({ name, kind, definition }) => ({ name, kind, definition })),
    })),
    flatSalesRowsInYourCompany: rowCounts.flat_sales_rows ?? 0,
  };
}
