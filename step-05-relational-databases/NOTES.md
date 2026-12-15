# Step 05 notes: Relational Databases and Normal Forms with Neon

Live `/mcp` URL: https://learn-mcp-step-05.f7671825.workers.dev/mcp

> **Server status (15 December 2026):** this server is live again at the URL above. I had deleted its first sign-in database or Hyperdrive connection to stay under Cloudflare's free limit of 10 while building later steps, so I redeployed the same code on a second free Cloudflare account, with its D1 sign-in database, connected to the same step-05 Neon branch. The old `hafsasyeda019.workers.dev` address no longer works. Accounts made before 15 December are not on this server, so sign up again to test it.


## Setup

- We use Neon for sales data, with separate databases for production, this step, and development.
- Sign-in data is stored in D1, while sales data is stored in Neon.
- We run migrations from 001 to 004 in order. The system tracks completed migrations, and if one fails, it doesn't leave incomplete changes.

## The flat spreadsheet (001) and its problems

`staging.flat_sales` is the client's sales history as it arrived: 485 rows, one per order line,
repeating the customer's name, email and city and the product's name, category and price on every row.
Queries are in `db/queries/anomalies.sql`.

| Problem | What I saw |
|---|---|
| Update | Al-Noor Traders moved, but only some rows were changed: 50 rows say Hyderabad, 18 say Karachi. |
| Insert | A new product (Desk Organizer) can't be recorded until someone buys it, because every row is an order line. |
| Delete | Bright Books has one order. Deleting it would lose the shop completely: 8 shops would become 7. |
| 1NF | Some cells hold lists, like `Stapler, Paper Clips (100), Sticky Notes` with quantity `1, 5, 3`, which can't be added up. |

## 1NF: one value per cell (002)

- **Rule:** every cell holds one value; no lists or repeating groups.
- **What broke it:** `product_name`, `category`, `unit_price` and `quantity` in orders SO-0242 to SO-0244.
- **Fix:** `staging.sales_1nf` splits each list into one row per product (485 → 489 rows),
  makes price and quantity real numbers, and fixes the spelling `paper` → `Paper`.
- **Key:** `(org_id, order_ref, product_name)`, a composite key.

## 2NF: every fact depends on the whole key (003)

- **Rule:** with a composite key, every other column must depend on all of it, not part of it.
- **What broke it:** order date and customer details depend on the order alone; category depends on the product alone.
  Only quantity and price paid need both.
- **Fix:** `staging.orders_2nf` (245 orders), `staging.products_2nf` (9 products) and
  `staging.order_lines_2nf` (489 lines), linked by foreign keys.
- **Still wrong:** Al-Noor's orders still show two cities, because the city is stored on every order.

## 3NF: nothing depends on a non-key column (004)

- **Rule:** every column is a fact about the key and nothing else.
- **What broke it:** the city depends on the shop, and the shop depends on the order
  (order → shop → city, a transitive dependency). The category name repeated on every product too.
- **Fix:** the five real tables: `categories` (3), `customers` (8), `products` (9), `orders` (245) and
  `order_items` (489). Al-Noor now has one row with one city (Karachi, from its latest order), so a move
  means updating one row.
- **Check:** total sales are 5427.15 in the 1NF sheet and in the new tables, so nothing was lost.

## The copy kept on purpose

`order_items.unit_price` is the price paid at the time of sale. It repeats the product's price, which
3NF would normally remove, but the A5 Notebook went up 10% in July, and January's sales must keep
January's price. `products.list_price` is today's catalog price.

## Companies (org_id) and constraints

- Every row has `org_id`, the company from step 4's sign-in. It is part of every primary key and every
  foreign key, so a row can never point at another company's row. The demo data belongs to `stockroom-demo`;
  `npm run db:seed -- <company id>` copies it into my own company.
- Constraints let the database enforce the rules: `NOT NULL`, `CHECK` (quantity > 0, price ≥ 0, email has @),
  `UNIQUE` (one email per shop, one name per product) and foreign keys.

## ER diagram

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    customers  ||--o{ orders : "places"
    orders     ||--|{ order_items : "has"
    products   ||--o{ order_items : "sold as"

    categories {
        text org_id PK
        int category_id PK
        text name "UNIQUE per company"
    }
    customers {
        text org_id PK
        int customer_id PK
        text name
        text email "UNIQUE per company"
        text city
    }
    products {
        text org_id PK
        int product_id PK
        text name "UNIQUE per company"
        int category_id FK
        numeric list_price
    }
    orders {
        text org_id PK
        int order_id PK
        text order_ref "UNIQUE per company"
        date order_date
        int customer_id FK
    }
    order_items {
        text org_id PK
        int order_id PK "FK"
        int product_id PK "FK"
        int quantity
        numeric unit_price "copy on purpose"
    }
```

## Practice questions

Practice: 1 C, 2 A, 3 D, 4 B, 5 A, 6 C, 7 B, 8 D, 9 A, 10 C. Score: 10/10.

## Reflection

- **What I learned:** I learned new concepts: first, second and third normal form (1NF, 2NF and 3NF).
- **What was hard and how I got past it:** I found step 5 really challenging, but I got past it by following the steps one at a time.
- **What I will learn next on my own:** I will study the code of this step on my own, to understand everything.
