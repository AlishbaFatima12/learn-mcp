// Seeds one company's stockroom with a starting catalogue, so a signed-in
// account sees real-looking data in Claude and ChatGPT.
//
//   npm run db:seed -- --env production --org <companyId> --profile solar
//   npm run db:seed -- --env production --org <companyId> --profile hardware
//   npm run db:seed -- --env production --org <companyId> --profile wholesale --database enterprise
//   (add --replace to wipe that company's stockroom first)
//
// Profiles:
//   solar      A&U EnergyDynamics: 43 products in 6 categories (panels,
//              inverters, batteries, breakers and protection, cables,
//              mounting). The SKUs and categories follow what the store
//              sells; the names, prices, quantities and supplier names are
//              SAMPLE values, to be replaced with A&U's own list.
//   hardware   a sample second company (a hardware shop), to show isolation.
//   wholesale  a sample enterprise company, for the dedicated database.
//
// Find a company's ID in the sign-in database, for example:
//   npx wrangler d1 execute DB --remote --env production --command "SELECT o.id, o.name FROM organization o"
//
// Runs as the database owner (from the Neon CLI, never printed), in one
// transaction, with app.tenant_id set to the company like the Worker does.
// Orders are seeded as received or sent only: an order waiting for approval
// needs a Workflow run, which only create_purchase_order starts.

import pg from "pg";
import { NEON_DATABASES, neonOwnerUrl } from "./environments.mjs";

// ── The catalogues ──────────────────────────────────────────────────────────
// [sku, name, category, unit, unit cost, sale price, reorder point, reorder qty, supplier, opening qty]

const SOLAR = {
  currency: "PKR",
  approvalThreshold: 250000,
  suppliers: [
    { name: "Sunrise Solar Distributors", city: "Lahore", lead: 4, terms: "50% advance, rest on delivery", notes: "Panels by the pallet (31 or 36 a pallet). Call before 2 pm for next-day dispatch." },
    { name: "PowerLink Inverters", city: "Karachi", lead: 6, terms: "Cash on delivery", notes: "Inverters and batteries; warranty cards come with each box." },
    { name: "Volt Storage Pakistan", city: "Lahore", lead: 7, terms: "15 days credit", notes: "Lithium and tubular batteries." },
    { name: "Electro Protect Traders", city: "Faisalabad", lead: 3, terms: "Cash", notes: "Breakers, fuses, surge protection." },
    { name: "Cable & Mount Co.", city: "Lahore", lead: 2, terms: "Cash", notes: "Cables, connectors and mounting structures." },
  ],
  products: [
    ["PNL-JNK-585", "Jinko Tiger Neo 585W N-type panel", "Solar Panels", "pcs", 17500, 19800, 30, 62, "Sunrise Solar Distributors", 96],
    ["PNL-LNG-580", "Longi Hi-MO 580W bifacial panel", "Solar Panels", "pcs", 17200, 19500, 30, 62, "Sunrise Solar Distributors", 70],
    ["PNL-CS-550", "Canadian Solar 550W mono panel", "Solar Panels", "pcs", 15800, 17900, 20, 36, "Sunrise Solar Distributors", 24],
    ["PNL-JA-545", "JA Solar 545W mono panel", "Solar Panels", "pcs", 15400, 17500, 20, 36, "Sunrise Solar Distributors", 40],
    ["PNL-TRN-600", "Trina Vertex 600W panel", "Solar Panels", "pcs", 18600, 21000, 12, 31, "Sunrise Solar Distributors", 18],
    ["PNL-LNG-450", "Longi 450W mono panel", "Solar Panels", "pcs", 13200, 15000, 10, 31, "Sunrise Solar Distributors", 8],
    ["PNL-JNK-620", "Jinko Tiger Neo 620W panel", "Solar Panels", "pcs", 19900, 22500, 8, 31, "Sunrise Solar Distributors", 12],
    ["INV-GRW-6KW", "Growatt 6kW hybrid inverter", "Inverters", "pcs", 182000, 205000, 4, 6, "PowerLink Inverters", 9],
    ["INV-GRW-10KW", "Growatt 10kW on-grid inverter", "Inverters", "pcs", 245000, 275000, 3, 4, "PowerLink Inverters", 5],
    ["INV-INX-4KW", "Inverex Nitrox 4kW hybrid inverter", "Inverters", "pcs", 128000, 145000, 3, 5, "PowerLink Inverters", 6],
    ["INV-INX-6KW", "Inverex Nitrox 6kW hybrid inverter", "Inverters", "pcs", 168000, 189000, 3, 5, "PowerLink Inverters", 4],
    ["INV-HUA-10KW", "Huawei SUN2000 10kW inverter", "Inverters", "pcs", 335000, 372000, 2, 3, "PowerLink Inverters", 3],
    ["INV-HUA-20KW", "Huawei SUN2000 20kW inverter", "Inverters", "pcs", 520000, 575000, 1, 2, "PowerLink Inverters", 2],
    ["INV-SLS-15KW", "Solis 15kW three-phase inverter", "Inverters", "pcs", 395000, 438000, 1, 2, "PowerLink Inverters", 2],
    ["INV-GDW-8KW", "GoodWe 8kW hybrid inverter", "Inverters", "pcs", 265000, 295000, 2, 3, "PowerLink Inverters", 3],
    ["BAT-PYL-US3000", "Pylontech US3000C 3.5kWh lithium battery", "Batteries", "pcs", 228000, 255000, 3, 4, "Volt Storage Pakistan", 6],
    ["BAT-PYL-US5000", "Pylontech US5000 4.8kWh lithium battery", "Batteries", "pcs", 315000, 350000, 3, 4, "Volt Storage Pakistan", 5],
    ["BAT-NAR-48V100", "Narada 48V 100Ah lithium battery", "Batteries", "pcs", 265000, 295000, 2, 3, "Volt Storage Pakistan", 3],
    ["BAT-DYN-B4850", "Dyness B4850 2.4kWh lithium battery", "Batteries", "pcs", 158000, 178000, 2, 4, "Volt Storage Pakistan", 4],
    ["BAT-OSK-TUB185", "Osaka 185Ah tubular battery", "Batteries", "pcs", 52000, 59000, 6, 10, "Volt Storage Pakistan", 14],
    ["BAT-PHX-TUB200", "Phoenix 200Ah tubular battery", "Batteries", "pcs", 56000, 63500, 6, 10, "Volt Storage Pakistan", 11],
    ["BAT-AGS-TUB180", "AGS 180Ah tubular battery", "Batteries", "pcs", 48500, 55000, 6, 10, "Volt Storage Pakistan", 9],
    ["BRK-DC-32A", "DC breaker 2-pole 32A 1000V", "Breakers & Protection", "pcs", 1650, 2200, 20, 50, "Electro Protect Traders", 64],
    ["BRK-DC-63A", "DC breaker 2-pole 63A 1000V", "Breakers & Protection", "pcs", 2100, 2800, 15, 40, "Electro Protect Traders", 33],
    ["BRK-AC-63A", "AC breaker 2-pole 63A", "Breakers & Protection", "pcs", 1350, 1800, 15, 40, "Electro Protect Traders", 27],
    ["BRK-MCCB-100A", "MCCB 3-pole 100A", "Breakers & Protection", "pcs", 9800, 12500, 4, 10, "Electro Protect Traders", 6],
    ["SPD-DC-1000V", "DC surge protector 1000V", "Breakers & Protection", "pcs", 2400, 3200, 12, 30, "Electro Protect Traders", 10],
    ["FUS-DC-15A", "DC fuse 15A with holder", "Breakers & Protection", "pcs", 420, 650, 30, 100, "Electro Protect Traders", 85],
    ["ISO-DC-32A", "DC isolator switch 32A", "Breakers & Protection", "pcs", 2900, 3800, 8, 20, "Electro Protect Traders", 15],
    ["CHG-4P-63A", "Changeover switch 4-pole 63A", "Breakers & Protection", "pcs", 3600, 4700, 6, 15, "Electro Protect Traders", 7],
    ["CBL-DC-4MM", "DC solar cable 4mm (100m roll)", "Cables & Accessories", "roll", 21500, 25500, 6, 10, "Cable & Mount Co.", 12],
    ["CBL-DC-6MM", "DC solar cable 6mm (100m roll)", "Cables & Accessories", "roll", 31000, 36500, 4, 8, "Cable & Mount Co.", 5],
    ["CBL-AC-10MM", "AC copper cable 10mm (per metre)", "Cables & Accessories", "m", 650, 820, 100, 300, "Cable & Mount Co.", 420],
    ["MC4-PAIR", "MC4 connector pair", "Cables & Accessories", "pair", 140, 250, 100, 300, "Cable & Mount Co.", 380],
    ["MC4-BRANCH-Y", "MC4 Y-branch connector", "Cables & Accessories", "pcs", 480, 750, 20, 50, "Cable & Mount Co.", 26],
    ["ERT-ROD-8FT", "Copper earthing rod 8ft", "Cables & Accessories", "pcs", 3800, 5000, 8, 20, "Cable & Mount Co.", 14],
    ["CBL-TIE-UV", "UV cable ties (pack of 100)", "Cables & Accessories", "pack", 350, 600, 20, 50, "Cable & Mount Co.", 44],
    ["MNT-RAIL-4M", "Aluminium mounting rail 4m", "Mounting Structures", "pcs", 4200, 5400, 20, 60, "Cable & Mount Co.", 72],
    ["MNT-CLMP-MID", "Mid clamp", "Mounting Structures", "pcs", 160, 260, 80, 200, "Cable & Mount Co.", 240],
    ["MNT-CLMP-END", "End clamp", "Mounting Structures", "pcs", 160, 260, 60, 200, "Cable & Mount Co.", 150],
    ["MNT-LFOOT", "L-foot roof bracket", "Mounting Structures", "pcs", 220, 350, 60, 200, "Cable & Mount Co.", 95],
    ["MNT-ELEV-10", "Elevated steel structure, 10 panels", "Mounting Structures", "set", 68000, 82000, 2, 4, "Cable & Mount Co.", 3],
    ["MNT-GI-GRND", "GI ground-mount structure, 6 panels", "Mounting Structures", "set", 42000, 51000, 2, 4, "Cable & Mount Co.", 1],
  ],
  // Sales this month and last month: [sku, quantity, days ago]
  sales: [
    ["PNL-JNK-585", 24, 2], ["PNL-JNK-585", 18, 9], ["PNL-LNG-580", 12, 4], ["PNL-JA-545", 10, 6],
    ["INV-GRW-6KW", 3, 3], ["INV-GRW-6KW", 2, 8], ["INV-INX-4KW", 2, 5], ["INV-HUA-10KW", 1, 7],
    ["BAT-PYL-US5000", 2, 3], ["BAT-OSK-TUB185", 6, 4], ["BAT-PHX-TUB200", 4, 1],
    ["BRK-DC-32A", 18, 2], ["SPD-DC-1000V", 6, 5], ["MC4-PAIR", 120, 3], ["MNT-RAIL-4M", 24, 2],
    ["MNT-CLMP-MID", 90, 2], ["CBL-DC-4MM", 3, 6], ["ISO-DC-32A", 4, 9],
    ["PNL-JNK-585", 30, 38], ["INV-GRW-6KW", 2, 40], ["BAT-OSK-TUB185", 5, 35],
  ],
  damaged: [["PNL-LNG-580", 2, 6, "Cracked glass, found in the warehouse"]],
  // [supplier, status, days ago raised, lines [[sku, qty]], notes]
  orders: [
    ["Sunrise Solar Distributors", "received", 30, [["PNL-JNK-585", 62], ["PNL-LNG-580", 31]], "Pallet order for the summer season."],
    ["PowerLink Inverters", "received", 12, [["INV-GRW-6KW", 6], ["INV-INX-4KW", 5]], "Restock after the Gulberg installs."],
    ["Sunrise Solar Distributors", "sent", 2, [["PNL-JNK-585", 62], ["PNL-CS-550", 36]], "Second pallet; deliver to the back gate."],
    ["Volt Storage Pakistan", "sent", 12, [["BAT-PYL-US5000", 4], ["BAT-PYL-US3000", 4]], "Batteries for two booked installs."],
  ],
  playbook: {
    reorderRules: ["Keep at least two weeks of panels in stock during the summer season", "Order panels by the full pallet", "Reorder lithium batteries one week earlier than other items (longer lead time)"],
    approvers: ["Store owner approves every order over PKR 250,000"],
  },
};

const HARDWARE = {
  currency: "PKR",
  approvalThreshold: 50000,
  suppliers: [{ name: "City Tools Wholesale", city: "Rawalpindi", lead: 3, terms: "Cash", notes: "Hand tools and fasteners." }],
  products: [
    ["HW-HAM-16OZ", "Claw hammer 16oz", "Hand Tools", "pcs", 900, 1300, 10, 24, "City Tools Wholesale", 30],
    ["HW-SCR-SET6", "Screwdriver set (6)", "Hand Tools", "set", 1100, 1600, 8, 20, "City Tools Wholesale", 6],
    ["HW-NAIL-2IN", "Nails 2 inch (1kg)", "Fasteners", "kg", 380, 520, 20, 50, "City Tools Wholesale", 45],
    ["HW-BOLT-M8", "M8 bolts (box of 50)", "Fasteners", "box", 650, 900, 10, 30, "City Tools Wholesale", 4],
  ],
  sales: [["HW-HAM-16OZ", 4, 3], ["HW-NAIL-2IN", 12, 2], ["HW-SCR-SET6", 2, 5]],
  damaged: [],
  orders: [["City Tools Wholesale", "sent", 1, [["HW-BOLT-M8", 30]], "Monthly fasteners order."]],
  playbook: { reorderRules: ["Reorder fasteners monthly"], approvers: ["Shop manager approves orders over PKR 50,000"] },
};

const WHOLESALE = {
  currency: "PKR",
  approvalThreshold: 1000000,
  suppliers: [{ name: "Northern Solar Imports", city: "Islamabad", lead: 10, terms: "LC at sight", notes: "Container orders only." }],
  products: [
    ["WS-PNL-585-PAL", "585W panel pallet (36 panels)", "Panels by the pallet", "pallet", 610000, 680000, 4, 10, "Northern Solar Imports", 12],
    ["WS-INV-10KW", "10kW hybrid inverter", "Inverters", "pcs", 240000, 262000, 10, 20, "Northern Solar Imports", 25],
    ["WS-BAT-5KWH", "5kWh lithium battery", "Batteries", "pcs", 300000, 328000, 10, 20, "Northern Solar Imports", 8],
  ],
  sales: [["WS-PNL-585-PAL", 3, 4], ["WS-INV-10KW", 6, 2]],
  damaged: [],
  orders: [["Northern Solar Imports", "sent", 5, [["WS-BAT-5KWH", 20]], "Container 2 of 3."]],
  playbook: { reorderRules: ["Order by the container"], approvers: ["Finance director approves orders over PKR 1,000,000"] },
};

const PROFILES = { solar: SOLAR, hardware: HARDWARE, wholesale: WHOLESALE };

// ── Arguments ───────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const option = (name) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : undefined);
const environment = option("env");
const org = option("org");
const profile = PROFILES[option("profile") ?? ""];
const database = option("database") ?? "shared";
const replace = args.includes("--replace");

if (!NEON_DATABASES[environment] || !org || !/^[A-Za-z0-9_-]{1,64}$/.test(org) || !profile || !["shared", "enterprise"].includes(database)) {
  console.error("Usage: npm run db:seed -- --env <dev|staging|production> --org <companyId> --profile <solar|hardware|wholesale> [--database shared|enterprise] [--replace]");
  process.exit(1);
}

const dbName = NEON_DATABASES[environment][database === "shared" ? "HYPERDRIVE" : "HYPERDRIVE_ENTERPRISE"];
const client = new pg.Client({ connectionString: neonOwnerUrl(dbName) });
client.on("error", (error) => console.error(`Postgres connection error: ${error.message}`));
await client.connect();

const SEEDER = "seed-script";
const daysAgo = (n) => `now() - interval '${Number(n)} days'`;

try {
  await client.query("BEGIN");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
  const existing = (await client.query("SELECT count(*)::int AS n FROM products WHERE org_id = $1", [org])).rows[0].n;
  if (existing > 0 && !replace) throw new Error(`Company ${org} already has ${existing} products in ${dbName}. Add --replace to start it again.`);
  // Children first, so no foreign key is left pointing at a deleted row.
  for (const table of ["stock_movements", "purchase_order_lines", "purchase_orders", "products", "suppliers", "categories", "company_settings", "company_playbook"]) {
    await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [org]);
  }

  await client.query("INSERT INTO company_settings (org_id, currency, approval_threshold, updated_by) VALUES ($1, $2, $3, $4)", [org, profile.currency, profile.approvalThreshold, SEEDER]);
  await client.query("INSERT INTO company_playbook (org_id, reorder_rules, approvers, updated_by) VALUES ($1, $2, $3, $4)", [org, profile.playbook.reorderRules, profile.playbook.approvers, SEEDER]);

  const supplierId = {};
  for (const s of profile.suppliers) {
    const { rows } = await client.query(
      "INSERT INTO suppliers (org_id, name, city, lead_time_days, payment_terms, notes) VALUES ($1, $2, $3, $4, $5, $6) RETURNING supplier_id",
      [org, s.name, s.city, s.lead, s.terms, s.notes],
    );
    supplierId[s.name] = rows[0].supplier_id;
  }

  const categoryId = {};
  const product = {};
  for (const [sku, name, category, unit, cost, price, reorderPoint, reorderQty, supplier, opening] of profile.products) {
    if (!categoryId[category]) {
      categoryId[category] = (await client.query("INSERT INTO categories (org_id, name) VALUES ($1, $2) RETURNING category_id", [org, category])).rows[0].category_id;
    }
    const { rows } = await client.query(
      `INSERT INTO products (org_id, sku, name, category_id, unit, unit_cost, sale_price, reorder_point, reorder_qty, preferred_supplier_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, ${daysAgo(60)}) RETURNING product_id`,
      [org, sku, name, categoryId[category], unit, cost, price, reorderPoint, reorderQty, supplierId[supplier]],
    );
    product[sku] = { id: rows[0].product_id, cost };
    await client.query(
      `INSERT INTO stock_movements (org_id, product_id, quantity, kind, note, created_by, created_at) VALUES ($1, $2, $3, 'opening', 'Opening stock', $4, ${daysAgo(60)})`,
      [org, product[sku].id, opening, SEEDER],
    );
  }

  let number = 1001;
  for (const [supplier, status, raised, lines, notes] of profile.orders) {
    const lead = profile.suppliers.find((s) => s.name === supplier).lead;
    const received = status === "received";
    const { rows } = await client.query(
      `INSERT INTO purchase_orders (org_id, po_number, supplier_id, status, notes, created_by, created_at, approval_required,
         decided_by, decided_at, sent_at, expected_on, received_at, received_by)
       VALUES ($1, $2, $3, $4, $5, $6, ${daysAgo(raised)}, true, $6, ${daysAgo(raised)}, ${daysAgo(raised)},
         (current_date - ${Number(raised)} + ${Number(lead)}), ${received ? daysAgo(raised - lead) : "NULL"}, ${received ? "$6" : "NULL"})
       RETURNING po_id`,
      [org, `PO-${number}`, supplierId[supplier], status, notes, SEEDER],
    );
    const poId = rows[0].po_id;
    let lineNo = 1;
    for (const [sku, quantity] of lines) {
      await client.query("INSERT INTO purchase_order_lines (org_id, po_id, line_no, product_id, quantity, unit_cost) VALUES ($1, $2, $3, $4, $5, $6)", [
        org, poId, lineNo++, product[sku].id, quantity, product[sku].cost,
      ]);
      if (received) {
        await client.query(
          `INSERT INTO stock_movements (org_id, product_id, quantity, kind, note, po_id, created_by, created_at)
           VALUES ($1, $2, $3, 'receipt', $4, $5, $6, ${daysAgo(raised - lead)})`,
          [org, product[sku].id, quantity, `Received on PO-${number}`, poId, SEEDER],
        );
      }
    }
    number++;
  }

  for (const [sku, quantity, ago] of profile.sales) {
    await client.query(`INSERT INTO stock_movements (org_id, product_id, quantity, kind, note, created_by, created_at) VALUES ($1, $2, $3, 'sale', 'Counter sale', $4, ${daysAgo(ago)})`, [
      org, product[sku].id, -quantity, SEEDER,
    ]);
  }
  for (const [sku, quantity, ago, note] of profile.damaged) {
    await client.query(`INSERT INTO stock_movements (org_id, product_id, quantity, kind, note, created_by, created_at) VALUES ($1, $2, $3, 'damaged', $4, $5, ${daysAgo(ago)})`, [
      org, product[sku].id, -quantity, note, SEEDER,
    ]);
  }

  // No product may end up below zero.
  const negative = await client.query(
    "SELECT p.sku FROM products p JOIN stock_movements m USING (org_id, product_id) WHERE p.org_id = $1 GROUP BY p.sku HAVING sum(m.quantity) < 0",
    [org],
  );
  if (negative.rows.length > 0) throw new Error(`The seed would leave negative stock for ${negative.rows.map((r) => r.sku).join(", ")}`);

  await client.query("COMMIT");
  console.log(
    `Seeded ${dbName} for company ${org}: ${profile.products.length} products in ${Object.keys(categoryId).length} categories, ` +
      `${profile.suppliers.length} suppliers, ${profile.orders.length} purchase orders (PO-1001 to PO-${number - 1}).`,
  );
} catch (error) {
  await client.query("ROLLBACK").catch(() => {});
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await client.end();
}
