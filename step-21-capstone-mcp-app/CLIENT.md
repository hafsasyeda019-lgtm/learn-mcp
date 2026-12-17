# CLIENT.md: Stockroom Inventory for <client business name>

> Outline only. Every section is mine to fill in from a real 30-minute interview and a live demo (or a classmate playing the client). Nothing below is the client's words yet.

Client: **role-play by a friend**, playing the owner of a small stationery shop in Karachi (run with a business partner and one shop assistant) · Interview date: 17 December 2026 · Demo date: 17 December 2026

## 1. Discovery notes (30-minute interview)

Questions to ask:
1. How do you track stock today (register, Excel, WhatsApp, memory)? Who updates it?
2. How do you find out something is running low? What happened the last time you ran out?
3. How do you order from suppliers? Who approves an order, and above what amount?
4. How do you know a delivery is late? What do you do then?
5. How often do you count the whole stockroom, and how long does it take?
6. Who should see costs and the stock value, and who shouldn't?
7. Which of these hurts most, and what would it be worth to fix it?

My notes (her answers, close to her words):

1. **How stock is tracked:** mostly in a paper register. She enters new stock herself when it arrives, and sales go in the register too. Orders and supplier details are kept on WhatsApp. The shop assistant sometimes makes entries, but mostly she does it herself.
2. **Knowing something is low:** only when the shelf starts to look empty, or when a customer asks and it isn't there. Last time A4 paper ran out while a customer needed it, and she had to order it from the supplier urgently.
3. **Ordering and approval:** every order goes to suppliers on WhatsApp. She decides orders herself, but a large amount is discussed with her business partner first. Small items need no approval.
4. **Late deliveries:** she checks against the date the supplier gave. If nothing arrives that day she calls on WhatsApp. Deliveries are often late, sometimes needing two calls, and customers have to wait.
5. **Stock count:** once a month, taking about 3 to 4 hours, and into the next day when the shop is busy.
6. **Who sees what:** only she and her partner should see purchase prices, profit and the total stock value; that is private business information. The assistant should see only quantities and whether an item is available.
7. **What hurts most:** running out of stock, because customers are sent away. A system that warns her about low stock before it runs out, so she can order in time, is something she would pay for.


## 2. Proposal (one page)

**Problem in their words:** she only finds out that something has run out when the shelf looks empty, or when a customer asks for it and it isn't there, so the customer goes back without it.

**In scope:** stock on hand from every movement, low-stock list and reorder form, purchase orders with manager approval and late-delivery reminders, delivery confirmation, monthly CSV stock count, dashboard, works in Claude and ChatGPT.

**Staff and manager roles:** the owner and her business partner are managers; the shop assistant is staff. The assistant sees quantities and availability only; prices, order totals and the stock value are for the owners only.

**Out of scope:** sending orders to suppliers by email or WhatsApp, sales and invoicing, accounting, barcode scanners, more than one currency, a company's own database.

**Timeline:** 1 week.

## 3. Price

| Cost per month | Amount | Source |
| --- | --- | --- |
| Cloudflare Workers (free plan at this shop's traffic) | Rs. 0 | Workers free plan: 100,000 requests a day |
| Neon Postgres (free plan) | Rs. 0 | Neon free plan |
| My work: setup, adding products and suppliers, watching the orders, answering questions | the rest | my time |
| **Price to the client** | **First month (pilot): Rs. 10,000 fixed. Then Rs. 15,000 a month for up to 20 approved orders, plus Rs. 500 for each order above that.** | |

Why this price: I sell the result (the stockroom and its orders handled, with the owner approving), not the software. The running costs are Rs. 0 at a small shop's traffic, so the price is my work and responsibility; avoiding even a few missed sales a month covers it.

## 4. Demo notes and feedback

What I showed: the stock table ("What's running low?"), the reorder form, a purchase-order card, the dashboard with late deliveries, and a stock count (see the demo script in NOTES.md).

What she said: she liked the demo; checking stock and spotting low-stock items is now much easier than before.

What she asked for next: simpler delivery alerts and simpler stock counting, to make the daily work better.

My follow-up (next version, not in this price):
- Delivery alerts: a scheduled check that messages the owner when an order passes its due date, instead of her having to ask.
- Stock counting: a count screen listing every product with a box for the counted number, so a whole shelf is counted in one go.

## 5. Acceptance tests (in their words)

| # | Test, as the client said it | Passed or failed | Notes |
| --- | --- | --- | --- |
| 1 | The app gives me a low-stock alert, so I know which item is about to run out and when to reorder. | Passed | "What's running low?" showed the stock table with what is low and the reorder level. The alert comes when she asks; the app does not message her by itself. |
| 2 | Before I place an order, the app shows the supplier's name, the price and the quantity, and tells me the total amount. | Passed | The reorder form shows supplier, quantity, unit cost and the estimated total before the order is created. |
| 3 | If a delivery is late, the app tells me which order is late and what its expected delivery date was. | Passed | The dashboard and the order card show late orders with their due date; reminders go into the order's history. No phone notification. |
| 4 | My assistant can see stock quantities and items coming in and going out, but not purchase prices, profit or the total stock value. | Passed | Added after the interview (17 December 2026): staff get no prices anywhere; `test/prices.test.ts`. |
| 5 | Stock counting is easy, with barcode scanning or simple quantity entry, and the app shows the difference between the old stock and the new count. | Passed | Simple quantity entry, one at a time or as a CSV count, shows the old and new stock. Barcode scanning is out of scope. |
