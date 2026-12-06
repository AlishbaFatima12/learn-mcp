// Generates db/migrations/0001_staging_flat_sales.sql: a year of sales
// exported from a distributor's spreadsheet, one row per order line, with
// the customer's and product's details repeated on every row.
//
// It is deterministic (a fixed random seed), so running it again produces
// exactly the same file. Run with: node scripts/generate-flat-sales.mjs
//
// The spreadsheet has the problems real ones have, on purpose, so the
// normalization walkthrough in NOTES.md has something to fix:
// - a few rows hold several products in one cell ("A; B"), breaking 1NF
// - Karachi Foods moved to Hyderabad in August, and only the new rows say so
// - Lahore Mart is sometimes typed "Lahore Mart Pvt Ltd" (same email)
// - two rows file Cooking Oil under "Grocery" instead of "Oils & Ghee"
// - one row gives Beverages the wrong sales-tax rate
// - Basmati Rice went up in price in July (a real change, not a mistake)

import { writeFileSync } from "node:fs";

const DEMO_ORG = "demo-stockroom";

// A small, fixed pseudo-random generator (mulberry32), so output never changes.
let seed = 20261203;
function random() {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const pick = (list) => list[Math.floor(random() * list.length)];
const between = (lo, hi) => lo + Math.floor(random() * (hi - lo + 1));

// Category → sales-tax rate (a fact about the category, not the product).
const categories = {
  "Grains & Rice": "0.00",
  "Oils & Ghee": "0.18",
  "Beverages": "0.18",
  "Snacks": "0.18",
  "Household": "0.18",
};

const products = [
  { name: "Basmati Rice 5kg", category: "Grains & Rice", price: 2400 },
  { name: "Sella Rice 10kg", category: "Grains & Rice", price: 3900 },
  { name: "Chakki Atta 10kg", category: "Grains & Rice", price: 1450 },
  { name: "Daal Masoor 1kg", category: "Grains & Rice", price: 420 },
  { name: "Cooking Oil 1L", category: "Oils & Ghee", price: 610 },
  { name: "Banaspati Ghee 1kg", category: "Oils & Ghee", price: 560 },
  { name: "Olive Oil 500ml", category: "Oils & Ghee", price: 1850 },
  { name: "Black Tea 950g", category: "Beverages", price: 1700 },
  { name: "Mango Juice 1L", category: "Beverages", price: 280 },
  { name: "Mineral Water 1.5L (6 pack)", category: "Beverages", price: 540 },
  { name: "Salted Crisps 70g (12 pack)", category: "Snacks", price: 900 },
  { name: "Tea Rusk 200g", category: "Snacks", price: 210 },
  { name: "Dish Soap 500ml", category: "Household", price: 330 },
  { name: "Laundry Powder 1kg", category: "Household", price: 480 },
];

const customers = [
  { name: "Karachi Foods", email: "orders@karachifoods.pk", city: "Karachi" },
  { name: "Lahore Mart", email: "buying@lahoremart.pk", city: "Lahore" },
  { name: "Al-Madina Store", email: "almadina.store@gmail.com", city: "Islamabad" },
  { name: "Quetta Wholesale", email: "info@quettawholesale.pk", city: "Quetta" },
  { name: "Peshawar Traders", email: "accounts@peshawartraders.pk", city: "Peshawar" },
  { name: "Faisal Super Store", email: "faisal.super@outlook.com", city: "Faisalabad" },
  { name: "Multan General Store", email: "mgs.multan@gmail.com", city: "Multan" },
  { name: "Sialkot Cash & Carry", email: "procurement@sialkotcc.pk", city: "Sialkot" },
  { name: "Hyder Kiryana", email: "hyder.kiryana@gmail.com", city: "Hyderabad" },
  { name: "Rawal Mart", email: "rawalmart@rawalmart.pk", city: "Rawalpindi" },
  { name: "Gwadar Fresh", email: "hello@gwadarfresh.pk", city: "Gwadar" },
];

// How often each customer orders (Karachi Foods and Lahore Mart are big).
const weights = [9, 8, 5, 3, 4, 4, 3, 3, 2, 3, 1];
const weighted = customers.flatMap((c, i) => Array(weights[i]).fill(c));

const rows = [];
let orderNumber = 1001;
// Dec 2025 to Nov 2026: twelve whole months, so "last month" has data.
for (let month = 0; month < 12; month++) {
  const year = month === 0 ? 2025 : 2026;
  const mon = month === 0 ? 12 : month; // 12, then 1..11
  const ordersThisMonth = between(9, 15);
  for (let o = 0; o < ordersThisMonth; o++) {
    const customer = pick(weighted);
    // Gwadar Fresh stopped ordering after June (an "inactive customer").
    if (customer.name === "Gwadar Fresh" && (year === 2026 && mon > 6)) continue;
    const day = between(1, 28);
    const date = `${year}-${String(mon).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    const number = `SO-${orderNumber++}`;

    let name = customer.name;
    let city = customer.city;
    if (customer.name === "Karachi Foods" && year === 2026 && mon >= 8) city = "Hyderabad";
    if (customer.name === "Lahore Mart" && random() < 0.3) name = "Lahore Mart Pvt Ltd";

    const lineCount = between(1, 4);
    const chosen = [...products].sort(() => random() - 0.5).slice(0, lineCount);
    const lines = chosen.map((p) => {
      let price = p.price;
      if (p.name === "Basmati Rice 5kg" && year === 2026 && mon >= 7) price = 2600;
      return { product: p.name, category: p.category, price, quantity: between(1, 12) };
    });
    rows.push({ number, date, name, email: customer.email, city, lines });
  }
}

// Plant the remaining anomalies at fixed places.
let oilFixes = 0;
let taxFix = false;
const out = [];
for (const [index, row] of rows.entries()) {
  // About one order in twenty was typed with all its products in one row.
  if (index % 20 === 7 && row.lines.length >= 2) {
    const ls = row.lines.slice(0, 3);
    out.push({
      ...row,
      product: ls.map((l) => l.product).join("; "),
      category: ls.map((l) => l.category).join("; "),
      price: ls.map((l) => l.price.toFixed(2)).join("; "),
      quantity: ls.map((l) => l.quantity).join("; "),
      tax: ls.map((l) => categories[l.category]).join("; "),
    });
    continue;
  }
  for (const l of row.lines) {
    let category = l.category;
    let tax = categories[l.category];
    if (l.product === "Cooking Oil 1L" && oilFixes < 2 && index > 40) {
      category = "Grocery";
      tax = "0.18";
      oilFixes++;
    }
    if (l.category === "Beverages" && !taxFix && index > 60) {
      tax = "0.17";
      taxFix = true;
    }
    out.push({ ...row, product: l.product, category, price: l.price.toFixed(2), quantity: String(l.quantity), tax });
  }
}

const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
const values = out
  .map((r) =>
    `  (${[DEMO_ORG, r.number, r.date, r.name, r.email, r.city, r.product, r.category, r.tax, r.price, r.quantity].map(q).join(", ")})`,
  )
  .join(",\n");

const sql = `-- 0001: the flat sales spreadsheet, loaded as it arrived.
--
-- One row per order line, as exported from the distributor's spreadsheet.
-- The customer's name, email and city, and the product's name, category,
-- category tax rate and price, are repeated on every row. A few rows hold
-- several products in one cell ("A; B"), so the product, category, tax,
-- price and quantity columns are text, exactly as the spreadsheet had them.
--
-- This table is kept on purpose: compare_designs runs the same question
-- against it and against the normalized tables, to show what goes wrong.
-- Generated by scripts/generate-flat-sales.mjs (deterministic).

CREATE SCHEMA staging;

CREATE TABLE staging.flat_sales (
  row_id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id          text NOT NULL,  -- the company (tenant) this import belongs to
  order_number    text NOT NULL,
  order_date      date NOT NULL,
  customer_name   text NOT NULL,
  customer_email  text NOT NULL,
  customer_city   text NOT NULL,
  product         text NOT NULL,  -- sometimes "A; B; C"
  category        text NOT NULL,  -- sometimes "X; Y; Z"
  category_tax_rate text NOT NULL, -- sometimes "0.18; 0.00"
  unit_price      text NOT NULL,  -- sometimes "2400.00; 610.00"
  quantity        text NOT NULL   -- sometimes "2; 5"
);

CREATE INDEX flat_sales_org_idx ON staging.flat_sales (org_id);

INSERT INTO staging.flat_sales
  (org_id, order_number, order_date, customer_name, customer_email, customer_city,
   product, category, category_tax_rate, unit_price, quantity)
VALUES
${values};
`;

writeFileSync(new URL("../db/migrations/0001_staging_flat_sales.sql", import.meta.url), sql);
console.log(`Wrote ${out.length} flat rows for ${rows.length} orders.`);
