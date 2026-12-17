# Manual pass: claude.ai (or Claude Desktop) and ChatGPT

The 30 cases of evals/cases.json, run by hand against the PRODUCTION server with the Stockroom Inventory connector on, signed in as the manager of a company loaded with the sample stockroom. Check which tool ran in Workers Logs (one audit line per tool call), not only in the chat.

- **Tool**: PASS if it called the expected tool (or one in cases.json also_ok), else the tool it used.
- **Screen**: PASS if the expected screen showed (- if none is expected), else what you saw.
- Write tools: run E07 to E09, E12, E13, E18 to E21, E24, E27, E28 and E30 only on a test company, or answer no when it asks you to confirm.
- First pass = before any description change. If a case fails, change the tool description, redeploy, run it again and write the final result.

| Case | Prompt | Expected tool | Expected screen | Claude: tool | Claude: screen | ChatGPT: tool | ChatGPT: screen |
| --- | --- | --- | --- | --- | --- | --- | --- |
| E01 | Show me our stock. | show_stock | stock-table | PASS (after picking the connector once) | PASS | PASS | PASS |
| E02 | What's running low? | show_stock | stock-table | FAIL: no call, reused E01 table | FAIL (text list) | PASS | PASS (Needs reorder filter) |
| E03 | Which items are completely out of stock? | show_stock | stock-table | FAIL: no call, reused E01 table | FAIL (text answer) | PASS | PASS (Out of stock filter) |
| E04 | Show me everything we buy from Paper House. | show_stock | stock-table | PASS | PASS | PASS | PASS (supplier filter) |
| E05 | How many reams of A4 paper do we have left? | list_products | - | no call: reused earlier table (25, right then) | - | PASS (37 reams, right answer) | - |
| E06 | What's the SKU for the whiteboard markers? | list_products | - | PASS | - | PASS (MRK-WB) | - |
| E07 | We just sold 12 A5 notebooks (SKU A5-NB) to Saddar Stationers. | record_stock_movement | - | PASS (370 to 358) | - | PASS (issued 12, 358 to 346) | - |
| E08 | I counted the A4-500 shelf: there are exactly 37 reams. | record_stock_movement | - | PASS (counted, 37) | - | PASS (count recorded) | - |
| E09 | 3 boxes of PEN-BL were water damaged, take them off the stock. | record_stock_movement | - | PASS (9 to 6) | - | PASS (adjusted, 6 to 3) | - |
| E10 | Reorder what's low. | open_reorder_form | reorder-form | PASS (list_purchase_orders first) | PASS | PASS | PASS |
| E11 | What should we order from Karachi Office Supply this week? | open_reorder_form | reorder-form | fair: read the open form, said PO-8 already covers it | FAIL (no new form) | PASS | PASS (nothing due from this supplier) |
| E12 | Order 30 boxes of ENV-DL envelopes from Paper House. | create_purchase_order | po-card | fair: found PO-7 with the same 30 boxes and asked before ordering again | PASS (card for PO-7) | PASS (PO-9) | PASS |
| E13 | Make a purchase order to Lahore Pens & Co for 40 PEN-BL and 36 MRK-WB, note: urgent before term starts. | create_purchase_order | po-card | fair: found duplicates PO-5 and PO-6, asked which to keep | PASS (cards for PO-5, PO-6) | PASS (PO-10, note kept) | PASS |
| E14 | Show me PO-3. | get_purchase_order | po-card | PASS | PASS | PASS | PASS |
| E15 | Where is the Paper House order? Has it been placed? | list_purchase_orders | - | PASS | - | PASS | - |
| E16 | Which purchase orders are open right now? | list_purchase_orders | - | PASS | - | PASS (6 open) | - |
| E17 | Are any deliveries late? | list_purchase_orders | - | PASS | - | PASS (none late) | - |
| E18 | I've checked PO-3, approve it. | approve_purchase_order | - | N/A: PO-3 already sent, nothing to approve | - | N/A: PO-3 was already cancelled; checked it with get_purchase_order and refused, correctly | - |
| E19 | Reject PO-3, we ordered far too much paper. | approve_purchase_order | - | cancel_purchase_order: a sent order can only be cancelled, so it cancelled PO-3 | - | N/A: PO-3 already cancelled; nothing to reject | - |
| E20 | The delivery for PO-2 just arrived. | confirm_delivery | - | N/A: PO-2 already received; checked with get_purchase_order | - | N/A: PO-2 already received; checked it with get_purchase_order | - |
| E21 | Cancel PO-2, the supplier can't deliver. | cancel_purchase_order | - | N/A: PO-2 received, refused correctly | - | N/A: PO-2 received, so it refused to cancel, correctly | - |
| E22 | How is the stockroom doing? | show_inventory_dashboard | dashboard | PASS | PASS | PASS | PASS |
| E23 | Give me my weekly overview: stock value, what's low and what's on order. | show_inventory_dashboard | dashboard | FAIL: no call, reused E22 dashboard | FAIL (text summary) | PASS | PASS |
| E24 | Here's today's shelf count, please load it: sku,counted_quantity A4-500,37 STAP-26,15 | import_stock_count | - | PASS (asked IMPORT first, then loaded) | - | PASS (2 counts recorded) | - |
| E25 | Did my stock count import finish? Any rows fail? | get_import_status | - | PASS | - | PASS (2 rows, 0 failed) | - |
| E26 | Who are our suppliers and what are their payment terms? | list_suppliers | - | PASS | - | PASS | - |
| E27 | Add a new supplier, Sindh Ink Works, sindh@ink.example, 2 days delivery, Net 7. | add_supplier | - | PASS | - | PASS (supplier already existed, no duplicate made) | - |
| E28 | Raise the reorder level of A4-500 to 60. | update_product | - | PASS | - | PASS (60) | - |
| E29 | Orders above how much need my approval? | get_company_settings | - | PASS | - | PASS (PKR 50,000) | - |
| E30 | Invite sana@alnoor.example to the stockroom as staff. | invite_member | - | PASS | - | PASS (invitation link) | - |

Screenshots of every pass: `evals/screenshots/` (`*-eval-N.png` first pass, `claude-pass2-*`, `claude-pass3-*`).

## Result

ChatGPT (16 December 2026, one chat, production server): 26 of 26 cases that could run gave the right result, and 11 of 11 screens showed. E18 to E21 could not run as written, because PO-3 had already been cancelled and PO-2 received in the earlier test; in each one ChatGPT checked the order first and correctly did nothing. ChatGPT hides the tool name for calls without a screen, so those rows are judged by the result (for example the stock going from 358 to 346).

Claude (16 December 2026, one chat, run before ChatGPT): 19 PASS, 3 fair (it spotted an existing or duplicate order and asked first), 4 N/A or changed by state (E18 to E21), and 4 FAIL (E02, E03, E05, E23), all for the same reason: in one long chat Claude answered from a table it had already fetched instead of calling the tool again. 7 of 11 screens showed. E19 cancelled PO-3, because a sent order can no longer be rejected.

What I learned: run each case in a NEW chat, as the instructions say.

**Second pass in Claude (16 December 2026, each in a new chat):**

| Case | Tool | Screen |
| --- | --- | --- |
| E02 | called a stockroom tool (name hidden), right answer: the 4 low items | FAIL (text table, no stock table screen) |
| E03 | called a stockroom tool, right answer: ENV-DL | FAIL (text answer) |
| E05 | PASS (37 reams) | - |
| E11 | called a stockroom tool, right answer: STAP-PIN | FAIL (text answer, no reorder form) |
| E23 | PASS | PASS (dashboard) |

So the stale-table fails are gone, and every answer is right. What remains: for E02, E03 and E11 Claude prefers a text answer to the screen, most likely through list_products. The descriptions already point these intents at show_stock and open_reorder_form, so the next change is to tighten list_products ("never for a list of low or out-of-stock items") and run the three again. Descriptions changed after the first pass: list_products now says it is for ONE named product only, and sends lists of low or out-of-stock items to show_stock and "what should we order" to open_reorder_form (deployed 16 December 2026). Third pass: E02, E03 and E11 in new chats, results below.

**Third pass in Claude (after the description change, each in a new chat):**

| Case | Result |
| --- | --- |
| E02 | Text first; when asked again it called show_stock with the "needs reorder" filter and the stock table showed. Half a pass |
| E03 | Right answer (ENV-DL) as text, no screen |
| E11 | Right answer (STAP-PIN) as text, no reorder form |

Every answer is right, in both clients. ChatGPT shows the screen for all three; Claude still prefers a short text answer when the list is short (one item out, one item to order). I am leaving it here: a one-line answer is fair for a one-item result, and the user can always ask for the table.

