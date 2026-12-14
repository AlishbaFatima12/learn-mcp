# Manual eval pass: claude.ai (or Claude Desktop) and ChatGPT

The same 25 prompts as `evals/tool-choice.json`, typed by hand into each client connected to the live server, each in a **new chat**. The Claude pass on 14 December 2026 ran against the **production** server (`https://learn-mcp-step-21.alishbafatima25.workers.dev/mcp`), signed in as a manager of the A&U EnergyDynamics company, which holds the seeded starting catalogue (no real sales yet). I ran 8 of the 25 prompts, chosen to cover every widget and the main write actions; an empty cell is a prompt I did not run by hand in that client. Results were checked afterwards against the server with read-only tools. This pass is the only one that sees widgets: the automated run through the Claude API (`results-auto.md`) returns none.

For each prompt record **pass** (the expected tool, or an "also OK" tool in `evals/tool-choice.json`, with sensible arguments, and the expected widget shown), or **fail** with what happened instead. "First" is the first try; "Final" is after one rephrase or retry in the same chat, only when the first try failed (— means no retry was needed). Where a client does not show the tool name, the result was checked against the server.

| # | id | Prompt | Expected tool | Widget | Claude first | Claude final | ChatGPT first | ChatGPT final |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | stock-overview | What's in stock right now? | `list_stock` | stock-table | pass: `list_stock`, stock-table shown (43 products, 6 low or out) | — |  |  |
| 2 | low-stock | Which items are running low? | `list_stock` | stock-table |  |  |  |  |
| 3 | out-of-stock | What are we completely out of? | `list_stock` | stock-table |  |  |  |  |
| 4 | search-inverters | How many Growatt inverters do we have left? | `list_stock` | stock-table |  |  |  |  |
| 5 | product-history | What happened to the stock of INV-GRW-6KW recently? Show me its movements. | `get_product` | — |  |  |  |  |
| 6 | record-sale | We just sold 4 Jinko 585W panels (PNL-JNK-585) to a walk-in customer. Record it. | `record_stock_movement` | — | pass: `record_stock_movement` ("Record a sale, return or damaged stock"): PNL-JNK-585 went from 86 to 82 on hand | — |  |  |
| 7 | record-return | A customer brought back one BRK-DC-32A breaker, unused. Put it back in stock. | `record_stock_movement` | — |  |  |  |  |
| 8 | write-off | Two PNL-LNG-580 panels cracked in the warehouse. Write them off. | `record_stock_movement` | — |  |  |  |  |
| 9 | stock-count | I counted the shelf: we have 37 of PNL-JNK-585, not what the system says. Fix it. | `record_stock_count` | — | pass: `record_stock_count` (managers only); it asked me to confirm 82 → 37 first, and nothing changed until then. I did not confirm, so the stock stayed at 82 (checked with `get_product`) | — |  |  |
| 10 | reorder-level | Reorder BAT-PYL-US5000 batteries when we get down to 4. | `set_reorder_level` | — |  |  |  |  |
| 11 | suppliers | Who are our suppliers and how long does each take to deliver? | `list_suppliers` | — |  |  |  |  |
| 12 | add-supplier | Add a supplier called Karachi Cable House in Karachi, phone 021-3456789, lead time 5 days. | `save_supplier` | — |  |  |  |  |
| 13 | reorder-form | What should we reorder this week? | `open_reorder_form` | reorder-form | fail: answered from stock and purchase-order data (two late POs, three items flagged), but no reorder-form widget was shown, and the tool name is hidden behind "Used learn-mcp-step-21" | — |  |  |
| 14 | raise-po | Raise a purchase order to Sunrise Solar Distributors for 20 PNL-JNK-585 panels. | `create_purchase_order` | po-card | fail (reasonable): called `list_suppliers` and `get_product`, then asked how many to order, because the playbook says panels go by the full pallet (31 or 36) and any of those is over the approval threshold. No `create_purchase_order` call, no PO card | — |  |  |
| 15 | on-order | What's on order at the moment? | `list_purchase_orders` | — |  |  |  |  |
| 16 | awaiting-approval | Which purchase orders are waiting for my approval? | `list_purchase_orders` | — |  |  |  |  |
| 17 | po-status | Where is PO-1003? Has it arrived? | `get_purchase_order` | po-card |  |  |  |  |
| 18 | approve-po | Approve PO-1005. | `decide_purchase_order` | — | fail (reasonable): called `get_purchase_order` and showed PO-1005's card instead of `decide_purchase_order`. PO-1005 was already approved and sent on 11 December (checked with `list_purchase_orders`), so there was nothing to approve | — |  |  |
| 19 | delivery-arrived | The delivery for PO-1003 just arrived, all boxes there. | `confirm_delivery` | — |  |  |  |  |
| 20 | cancel-po | Cancel PO-1006, the supplier can't deliver this month. | `cancel_purchase_order` | — |  |  |  |  |
| 21 | dashboard | How is the stockroom doing this month? | `show_inventory_dashboard` | dashboard | pass: `show_inventory_dashboard`, dashboard widget shown (stock value, 43 products, 6 low, 0 out) | — |  |  |
| 22 | money-in-stock | How much money do we have tied up in stock? | `show_inventory_dashboard` | dashboard |  |  |  |  |
| 23 | late-deliveries | Which supplier deliveries are late? | `list_purchase_orders` | — |  |  |  |  |
| 24 | low-alerts | Let me know whenever anything runs low. | `subscribe_to_events` | — |  |  |  |  |
| 25 | reorder-rules | What are our reorder rules and who approves orders? | `get_company_playbook` | — | pass: the playbook's reorder rules (two weeks of panels in summer, full pallets, lithium batteries a week early) and approvers; tool name hidden behind "Used learn-mcp-step-21" | — |  |  |

## Summary (Claude, 14 December 2026)

5 of 8 passed. #13 chose the right data but no widget; #14 and #18 were reasonable refusals to act (a playbook rule needed a quantity, and the PO was already approved), so they don't count as passes for tool choice. Not yet run: the other 17 prompts in Claude, and all 25 in ChatGPT.
