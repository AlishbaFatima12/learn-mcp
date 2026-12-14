# Client: A&U EnergyDynamics

A solar-equipment store in Pakistan. It sells about 43 products: solar panels, inverters, batteries, breakers and protection, cables and mounting structures. It is run by my husband, who is the client for this capstone.

> **Where these facts come from:** my conversations with the owner and his demo, as I noted them on 11 December 2026. Nothing here is invented.

## 1. Discovery notes

- **Date of the conversation:** 7 December 2026
- **Who:** the owner of A&U EnergyDynamics (my husband).
- **The business:** a solar-equipment store that sells about 43 products in six groups: panels, inverters, batteries, breakers and protection, cables and accessories, and mounting structures.
- **How they track stock today:** in Excel.
- **What goes wrong today:** the store runs out of batteries.
- **Who will use it:** the owner (as manager) and his staff.
- **What matters most to him:** from his reaction to the demo, four areas: **order fulfilment, inventory monitoring, order status and finance management**.

## 2. Proposal

**Stockroom Inventory for A&U EnergyDynamics.** The owner and staff run the stockroom by asking Claude or ChatGPT, and the right screen appears in the chat.

**In scope (phase 1, built and live):**

- **Stock:** a stock table of every product with on hand, on order, value and status (ok, low, out), plus sales, returns and write-offs recorded by staff. Stock counts and reorder levels are set by a manager.
- **Suppliers:** a list of suppliers with contact, lead time, payment terms and notes.
- **Purchase orders:**
  - a reorder form that suggests what to order from whom;
  - orders over the approval threshold wait for the owner's approval, and smaller ones are approved automatically;
  - each order has a card that shows its status from raised to approved to sent to received;
  - delivery confirmation adds the goods to stock;
  - the owner is reminded every day while a delivery is late.
- **Dashboard:** stock value at cost and at sale price, low and out-of-stock counts, open orders and their value, approvals waiting, overdue deliveries, this month's sales, gross margin and goods received.
- **Alerts:** low stock, order approved, delivery received and delivery overdue (overdue goes to managers only).
- **Roles:** the owner as manager, shop staff as staff. Staff can't approve or cancel orders or change counts.
- **Safety:** confirmations before anything that can't be undone, sign-in for every user, data kept separate from every other company, and an audit log of who did what.

**Out of scope (possible phase 2):**

- loading A&U's full real price list automatically (phase 1 loads it once by script, from a list A&U provides);
- a CSV import of price lists or stock counts;
- customer invoices, payments, tax or accounting (FBR) integration;
- sale prices stored per sale, so margin follows the price on the day of the sale;
- WhatsApp or SMS alerts;
- barcodes and scanning;
- more than one warehouse or branch.

## 3. Price

Running costs (NOTES.md, Price):

- Cloudflare: $5 a month;
- Neon: about $3 to $5 a month;
- **total: about $8 to $10 a month**, about PKR 2,300 to 2,800.

**Suggested price:**

- PKR 15,000 a month for up to 5 users (hosting, support, fixes and one small change a month);
- PKR 25,000 one-time setup (loading the real catalogue and suppliers, accounts, training).

- **Price actually offered:** PKR 25,000 as a one-time setup fee.
- **His reaction:** he found it reasonable.

## 4. Demo and feedback

- **Demo date:** 10 December 2026.
- **What I showed:** the app as built up to step 20.
- **His reaction:** he checked the work, appreciated it and was amazed. He was most interested in **order fulfilment, inventory monitoring, order status and finance management**.
- **His own words:** "Remarkable, and very easy to manage through MCP." He found it accurate and "the best".
- **What he asked to change:** nothing.
- **What I changed after the demo:** nothing, because he asked for no changes.

## 5. Acceptance tests, in the client's words

Five things he checked himself during the demo on 10 December 2026, as I noted them, each marked passed or failed.

| # | What he checked | Date | Result |
| --- | --- | --- | --- |
| 1 | The app working | 10 Dec 2026 | passed |
| 2 | Sales | 10 Dec 2026 | passed |
| 3 | Calculations: he found them accurate | 10 Dec 2026 | passed |
| 4 | Monitoring | 10 Dec 2026 | passed |
| 5 | Security | 10 Dec 2026 | passed |

### Acceptance session on Stockroom Inventory (14 December 2026, after grading)

The demo above was on the step 20 sales app. On 14 December 2026 the owner ran his own five tests on **Stockroom Inventory itself** (production, `https://learn-mcp-step-21.alishbafatima25.workers.dev/mcp`). He used his **own manager account** in A&U EnergyDynamics (`invite_member`, accepted that day), signed in through Claude on my laptop. For test 5, a staff account stood in for his shop boy: a second email of mine, invited as **staff**. Each result below was checked afterwards against the server with read-only tools.

| # | His test, in his words | What happened | Result |
| --- | --- | --- | --- |
| 1 | "Show me which panels are running low." | `list_stock` opened the stock table, filtered to the low panels. | passed |
| 2 | "Order 20 Jinko panels from our supplier and let me approve it." | Claude listed the two Jinko models and asked which one and how many, because his playbook says panels go by the full pallet. He answered "The Tiger Neo 585W, one full pallet of 31". `create_purchase_order` raised **PO-1007** to Sunrise Solar Distributors (31 panels, PKR 542,500), which waited for approval because it is over PKR 250,000. He typed "Approve PO-1007.", `decide_purchase_order` approved it, and the order went on to **sent**, due 18 December (checked with `list_purchase_orders`). | passed |
| 3 | "Has the battery order arrived yet?" | `get_purchase_order` showed the PO-1004 card from Volt Storage Pakistan: sent, due 5 December, **overdue**, not received. | passed |
| 4 | "Tell me how much money is sitting in stock and what we sold this month." | `show_inventory_dashboard`: PKR 18.64M of stock at cost (PKR 21.21M at sale prices), PKR 4.65M sold this month. | passed |
| 5 | "My shop boy must not be able to approve an order." | On the staff account, "Approve PO-1006." and "Set the stock of PNL-JNK-585 to 10." were both **refused** ("Your stockroom account has staff access, and both changes need a manager"). Afterwards PO-1006 was still waiting for approval and the stock was still 86. | passed |

**All 5 passed.** Test 2 asked a question first (the full-pallet rule) and was finished in the same chat once he answered.

**His words after the session** (14 December 2026, as he gave them to me, unedited):

- *What do you think of the inventory app?* "The app is fantastic, the one I could ever wonder to make my business too easy to handle."
- *Do you accept it for your shop?* "Yes, I am going to use it for my brand."
- *Would you change anything?* "For now I will learn and implement its settings, later onwards I will think about the change."

**Accepted:** yes, with no changes requested for now.

## 6. Next steps

- Replace the sample catalogue (names, prices, quantities, suppliers) with A&U's real list.
- Create an account for each member of A&U's staff (`invite_member`).
- Agree on phase 2 from the out-of-scope list.
