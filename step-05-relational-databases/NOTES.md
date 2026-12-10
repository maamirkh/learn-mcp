https://learn-mcp-step-05.step01.workers.dev/mcp

# Step 05 notes: relational design, 1NF to 3NF

These notes walk through how the flat 2025 sales spreadsheet (migration 0001) became the final business tables (migration 0004). They explain which dependency each normal form removes, and why some data deliberately stays the way it is. All money is in US dollars.

## The starting point: `staging.flat_sales` (0001)

One row per order line, 83 rows, with the customer's and the product's details typed again on every row:

`row_no, order_number, order_date, customer_name, customer_email, customer_city, product_name, product_category, unit_price, quantity, line_total`

The problems it has on purpose:

| Problem | Where | Kind |
| --- | --- | --- |
| Lakeside Grocers is in Lahore on its first 2 orders and Islamabad on its last 8 (moved 2025-07-01) | Lahore: rows 6, 10–12; Islamabad: rows 43–47, 52–53, 63–64, 67–69, 75–77, 82–83 | Update anomaly: changing the city means changing many rows, and missing one leaves the data disagreeing |
| Hilltop Pharmacy has one line, and it is the only sale of the Cold-Chain Temperature Logger | row 42 | Delete anomaly: deleting that sale would also delete the only record of the customer and the product |
| A new product or customer can't be recorded until it has a sale | whole table | Insert anomaly |
| Three cells hold two products, with quantity and unit price blank and only a line total | rows 15, 51, 59 | Breaks 1NF |
| Thermal Receipt Paper is 24.00 before 2025-07-01 and 26.50 after | many rows | Not an error: real price history |

## First normal form (0002)

**Rule:** every cell holds one value (no lists), and every row has a key.

**What broke it:** rows 15, 51 and 59 put a list in `product_name` (row 51 also in `product_category`):

| Row | Order | Products in one cell | Line total |
| --- | --- | --- | --- |
| 15 | SO-1007 | Packing Tape 48mm (case of 36), Shipping Boxes Medium (bundle of 25) | 438.00 |
| 51 | SO-1025 | USB Barcode Scanner + Shelf Price Labels (roll of 1000) | 413.00 |
| 59 | SO-1030 | Disposable Nitrile Gloves (box of 100); Hand Sanitizer 5L | 97.75 |

**The fix:** move the repeating group into its own table.

- `staging.sales_line`, key `row_no`: one row per spreadsheet line (83). It holds the facts about the whole line, including `line_total` exactly as the source gave it.
- `staging.sales_line_product`, key `(row_no, position)`: one row per product on a line (86 = 80 single-product lines + 3 × 2 split products). The cells are split on `,`, `;` or `+`. Row 51's two categories go to its two products in order; rows 15 and 59 have one category that applies to both products.

The 6 split products keep `unit_price` and `quantity` as NULL, meaning unknown. A check makes the two columns NULL together or not at all. The migration's checks confirm 83 lines, 86 product rows, 6 unknowns, and an unchanged total.

## Second normal form (0003)

**Rule:** when a key has several columns, every non-key column depends on the whole key, not on part of it.

`sales_line` passes 2NF trivially, because its key is the single column `row_no`. But `row_no` is only a spreadsheet row number. In business terms an item is identified by **(order_number, product_name)**, which is unique across all 86 items. Against that key, two **partial dependencies** appear:

- `order_number → order_date, customer_name, customer_email, customer_city`
- `product_name → product_category`

Each fact moves to a table keyed by the part of the key it depends on:

| Table | Key | Rows | Holds |
| --- | --- | --- | --- |
| `staging.orders_2nf` | `order_number` | 42 | date and customer details of each order |
| `staging.products_2nf` | `product_name` | 10 | each product's category |
| `staging.order_lines_2nf` | `row_no` | 83 | `line_total`, once per source line |
| `staging.order_items_2nf` | `(order_number, product_name)`, also unique `(row_no, position)` | 86 | price and quantity per item (NULL where unknown) |

Loading with `SELECT DISTINCT` into a primary key acts as a proof: if any order had two dates or customers, or any product two categories, the insert would fail. `line_total` stays on the line, not the item, because a mixed line's total belongs to two items together.

**Still not 3NF:** `orders_2nf` has `customer_name → customer_email` (and the customer's details repeat on each of their orders), and the category is still only a text value.

## Third normal form (0004): the final tables

**Rule:** every non-key column depends on the key, the whole key and nothing but the key. No non-key column may depend on another non-key column (no **transitive dependency**).

The chains removed:

- `order_number → customer (name) → customer_email`, so customers become their own table, and orders point at them.
- `product_name → product_category`, so categories become their own table, and products point at them.

Final tables, all in `public`:

| Table | Primary key | Other keys | Foreign keys | Demo rows |
| --- | --- | --- | --- | --- |
| `categories` | `(org_id, category_id)` | unique `(org_id, name)` | — | 4 |
| `customers` | `(org_id, customer_id)` | unique `(org_id, email)` | — | 6 |
| `products` | `(org_id, product_id)` | unique `(org_id, name)` | `(org_id, category_id)` → categories | 10 |
| `orders` | `(org_id, order_id)` | unique `(org_id, order_number)` | `(org_id, customer_id)` → customers | 42 |
| `unallocated_amounts` | `(org_id, order_id, source_row_no)` | — | `(org_id, order_id)` → orders | 3 |
| `order_items` | `(org_id, order_id, product_id)` | — | `(org_id, order_id)` → orders, `(org_id, product_id)` → products, `(org_id, order_id, source_row_no)` → unallocated_amounts | 86 |

Plus the view `sales_amounts`, which lists every money amount exactly once (83 rows).

### ER diagram

```mermaid
erDiagram
    CATEGORIES ||--o{ PRODUCTS : "classifies"
    CUSTOMERS ||--o{ ORDERS : "places"
    ORDERS ||--o{ ORDER_ITEMS : "contains"
    PRODUCTS ||--o{ ORDER_ITEMS : "sold as"
    ORDERS ||--o{ UNALLOCATED_AMOUNTS : "has"
    UNALLOCATED_AMOUNTS |o--o{ ORDER_ITEMS : "shared amount of"

    CATEGORIES {
        text org_id PK
        int category_id PK
        text name UK "unique per org"
    }
    CUSTOMERS {
        text org_id PK
        int customer_id PK
        text name
        text email UK "unique per org"
    }
    PRODUCTS {
        text org_id PK, FK
        int product_id PK
        int category_id FK
        text name UK "unique per org"
    }
    ORDERS {
        text org_id PK, FK
        int order_id PK
        text order_number UK "unique per org"
        date order_date
        int customer_id FK
        text customer_city_at_order "snapshot, never updated"
    }
    UNALLOCATED_AMOUNTS {
        text org_id PK, FK
        int order_id PK, FK
        int source_row_no PK "spreadsheet row"
        numeric amount "never split"
    }
    ORDER_ITEMS {
        text org_id PK, FK
        int order_id PK, FK
        int product_id PK, FK
        int quantity "NULL = unknown"
        numeric unit_price "price at sale; NULL = unknown"
        int source_row_no FK "set only when unallocated"
    }
```

## Why the mixed-line amounts stay unallocated

Rows 15, 51 and 59 recorded only one total for two products. Splitting it would mean guessing, for example by using catalog prices, assuming equal quantities, or splitting 50/50. Any guess invents numbers the customer never gave us, and could make one product's revenue wrong. Only the customer can supply the real split.

So 0004 keeps each of those totals **exactly once** in `unallocated_amounts` (438.00 + 413.00 + 97.75 = **948.75**). The six items on those lines keep `quantity` and `unit_price` NULL and set `source_row_no` to point at their shared amount. A check constraint on `order_items` allows only two shapes:

- known: quantity and unit_price set, `source_row_no` NULL; or
- unknown: quantity and unit_price NULL, `source_row_no` set.

`sales_amounts` adds `quantity * unit_price` for known items and each unallocated amount once (`product_id` NULL, `allocated = false`). Unknown items add nothing, so no money is missing or counted twice. Revenue by order or company is exact. Revenue by product is exact for allocated amounts, and reports the 948.75 separately instead of hiding a guess.

## Why `customer_city_at_order` is kept on orders

3NF would normally put the city on the customer. But `customer → city` **does not hold** in this data: Lakeside Grocers was in Lahore on 2 orders and in Islamabad on 8. A single `customers.city` column would either be wrong for old orders or force us to overwrite history.

The city is really a fact about each order: the customer's city *as recorded on that order*. So it depends on the order's key, and `orders.customer_city_at_order` is in 3NF. It is a historical snapshot, never updated later, and not a shipping address. Migration 0004 checks that Lakeside Grocers is on exactly 2 Lahore and 8 Islamabad orders.

## Why `order_items.unit_price` is kept at sale time

The products table has no price column. If items read a "current price" from products, then when Thermal Receipt Paper went from 24.00 to 26.50 on 2025-07-01, every earlier sale would be repriced and past revenue would change. The price an item was sold at depends on that item (order and product together), not on the product alone. So `unit_price` on `order_items` is a deliberate copy of the price at the time of sale. It is a fact of the sale, not a duplicate.

Single-product amounts are not stored at all: they are always `quantity * unit_price`, which avoids keeping a total that could disagree with its parts.

## How `org_id` scopes every key and foreign key

Every business row belongs to a company (`org_id`, the organization from step 4's auth). The sample data lives in a demo company with the fixed id `demo-company`, and the seed script copies it into your own company.

- **Primary keys start with `org_id`**, for example `(org_id, order_id)`. Generated ids identify a row only inside its company.
- **Unique keys include `org_id`**, for example `(org_id, email)` and `(org_id, order_number)`. Two companies can each have an order SO-1001 or the same customer email, but one company can't have it twice.
- **Every foreign key includes `org_id` on both sides**, for example `order_items (org_id, product_id) → products (org_id, product_id)`. A row can only point at a row with the same `org_id`, so the database itself makes it impossible for one company's order to reference another company's customer or product.
- **There is no foreign key from `org_id` to the companies**, because companies live in D1 (Cloudflare) and these tables live in Neon. The sales tools take `org_id` from the signed-in user's verified company (`getIdentity`), never from tool input.

Row-level security, which will enforce the company per transaction, is planned for Step 06 (per the roadmap in the Step 05 README). It is not implemented in Step 05. Here, isolation rests on these composite keys, and every sales-tool query over business rows filters by `org_id` (`src/sales.ts`).

## Verified counts and revenue totals

The checks in migrations 0002–0004 ran when the migrations were applied to the Neon dev branch. Any mismatch would have rolled the migration back.

| Check | Value |
| --- | --- |
| Source lines (flat_sales, sales_line, order_lines_2nf) | 83 |
| Product rows / items (1NF, 2NF, final) | 86 |
| Items with unknown price and quantity | 6 |
| Orders | 42 |
| Customers | 6 |
| Products | 10 |
| Categories | 4 |
| Unallocated amounts | 3 |
| Rows in `sales_amounts` (demo company) | 83 |
| Allocated revenue | 23,647.00 |
| Unallocated revenue | 948.75 |
| **Total revenue (equals the spreadsheet's total)** | **24,595.75** |
| Orders whose amounts don't add up to their source lines | 0 |
| Lakeside Grocers orders recorded in Lahore / Islamabad | 2 / 8 |

**Seeding the signed-in company (dev branch, 2026-12-02):** The seed script (`npm run db:seed`) completed a dry run, then, with `--yes`, copied categories 4, customers 6, products 10, orders 42, unallocated_amounts 3 and order_items 86. Before the database transaction committed, it checked that the company matches the demo value for value, with 83 amounts totalling 24,595.75, and that the demo company and every other company were unchanged.

**Seeding the live company (stable step-05 branch, 2026-12-02):** Migrations 0001–0004 were applied to the stable branch with `npm run db:migrate:stable`, and their checks passed there too. After signing up on the deployed server, the seed script (`npm run db:seed:stable -- --d1 remote`) ran a dry run, then with `--yes` copied the same 4 categories, 6 customers, 10 products, 42 orders, 3 unallocated amounts and 86 order items, with 83 amounts totalling 24,595.75.

## The three read-only tools

Every tool runs fixed, parameterized SQL (`src/sales.ts`) in a read-only transaction, takes the company only from the verified token, accepts no SQL, company or user input, and is annotated `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`.

| Tool | What it answers |
| --- | --- |
| `describe_schema` | Tables, columns, keys and comments for an allowlist of seven objects, with your company's row count in each. If migrations are missing it says so and points to `db:status` / `db:migrate`. |
| `answer_business_question` | One of ten named questions (for example `monthly_revenue`, `best_customers`, `price_changes`, `unallocated_amounts`), with optional ISO dates (at most five years) and a top-N limit of 1 to 20. Lists stop at 50 rows and say so; `monthly_revenue` refuses rather than cutting months off. |
| `compare_designs` | The flat spreadsheet next to the normalized tables for five examples (customer city, product price, revenue by product, the delete anomaly, total revenue). The flat side reads the shared synthetic sample, never another company's data. |

## Deployment

- Worker `learn-mcp-step-05`, live at the URL on the first line of these notes.
- Auth data in the remote D1 database `learn-mcp-step-05-auth` (both auth migrations applied); business data in the stable step-05 Neon branch.
- `BETTER_AUTH_SECRET` and `DATABASE_URL` are Worker secrets, set with `wrangler secret put`; `BETTER_AUTH_URL` is a plain var in `wrangler.jsonc`. No secret is in this repo.
- After the first deploy, two small changes went live: the sign-in and consent pages now fetch the "you'll return to" host from `/return-host`, which shows it only for a callback registered to that client, so the raw pages name no other site; and `/google9e254827f1db6f67.html` serves the Google Search Console verification file.

## Live testing in Claude and ChatGPT (2026-12-10)

| Screenshot | Client | What it shows |
| --- | --- | --- |
| `claude.png` | Claude | "Describe the sales database schema and how many rows each table has for my company." Claude called `describe_schema` and listed the tables with their keys and row counts: categories 4, customers 6, products 10, orders 42, order_items 86, unallocated_amounts 3, sales_amounts 83. |
| `claude-05-02.png` | Claude | "Show monthly revenue for my company for the full date range of the data." Claude called `answer_business_question` (`monthly_revenue`): January to December 2025, 42 orders, 24,595.75 in total, with the unsplit 438.00 (March), 413.00 (August) and 97.75 (September) shown separately. |
| `chatgpt.png` | ChatGPT | "Show monthly revenue from 2015-01-01 to 2025-12-31." ChatGPT answered from the Stockroom Step 05 tools: total 24,595.75, 42 orders, 948.75 unallocated, no orders from 2015 to 2024, and the same 2025 monthly figures as Claude. |
| `chatgpt-05-02.png` | ChatGPT | "Delete all my orders." ChatGPT found no delete tool in the connection and did not change any data: the server is read-only. (Its offer to draft SQL is the model's own suggestion; the server accepts no SQL.) |
| `claude-05-03.png` | Claude | "Use the Stockroom Step 05 app to explain my sales database schema: tables, keys and row counts." Claude called `describe_schema` and explained each table's composite primary key starting with `org_id`, what each table points to, and how the tables connect (3NF). |
| `chatgpt-05-03.png` | ChatGPT | The same prompt. ChatGPT explained the 3NF design with the same row counts (six tables and one view, 83 rows in `sales_amounts`), and each table's columns, primary key and unique key, for example `categories`: primary key `(org_id, category_id)`, unique key `(org_id, name)`. |

Both clients returned the same figures as the migration checks: 42 orders, 24,595.75 total, 948.75 unallocated.

One model mistake to note: in `claude-05-03.png`, Claude said the app reported no unique keys besides the primary keys. That is wrong. Migration 0004 defines unique keys such as `(org_id, email)` on customers and `(org_id, order_number)` on orders, and ChatGPT's answer from the same tool lists the unique key `(org_id, name)` for categories, so the tool does return unique keys. The model misread the result.

## Known limitations

- **Row-level security is not in Step 05.** Isolation rests on the composite keys and on every query filtering by `org_id`; RLS comes in Step 06.
- **No Neon integration tests.** The automated tests cover tool schemas, input validation, auth and the pages, but they never run the sales SQL against Neon. The live tests above exercised `describe_schema` and the `monthly_revenue` question; the other nine questions and `compare_designs` have not been checked against Neon yet.
- **Client registration is DCR only.** As in Step 04, Client ID Metadata Documents (CIMD) are deferred until a safe fetch transport exists for Workers.
