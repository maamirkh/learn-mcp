Live `/mcp` URL: https://learn-mcp-step-09.step01.workers.dev/mcp

# Step 09 notes: generative UI with MCP Apps

**Done when** Stockroom's users can see their orders as a table, their sales as a chart, and enter a new order in a form, all inside the chat in Claude and ChatGPT; each widget uses only the standard MCP Apps APIs, shows only the signed-in company's data, and leaves a complete text answer for clients without screens.

## What I built

The Step 08 sales server, plus three React widgets served as `ui://` resources.

| Widget | Opened by | What the user can do |
| --- | --- | --- |
| Orders table (`ui://stockroom/orders-table.html`) | `list_orders` | Read orders newest first, and load more |
| Sales chart (`ui://stockroom/sales-chart.html`) | `sales_summary` | See totals, orders by status and top products, change the dates, switch to a table |
| Order form (`ui://stockroom/order-form.html`) | `open_order_form` (new) | Pick a customer, products and quantities, and submit; the form calls `create_order` |

- **Linking a tool to its widget:** `registerAppTool` adds the `_meta` that names the widget, and `registerAppResource` serves its HTML (`src/mcp/server.ts`, `src/mcp/widgets/resources.ts`). The HTML holds no data; the data arrives in the tool result.
- **Build:** Vite, React and `vite-plugin-singlefile` turn each widget into one self-contained HTML file, and `scripts/build-widgets.mjs` writes them into a generated module the Worker imports.
- **Size budgets**, checked by a test: 512 KB raw and 160 KB gzipped per widget.

  | Widget | Raw | Gzipped (about) |
  | --- | --- | --- |
  | Order form | 468,433 bytes | 132 KB |
  | Orders table | 460,921 bytes | 130 KB |
  | Sales chart | 466,106 bytes | 132 KB |

- **One shared hook** (`widgets/src/shared/useWidgetApp.ts`) connects to the host, keeps the latest tool result, and applies the host's theme, style variables and safe-area insets. Nothing in it is specific to Claude or ChatGPT.
- **A local test host** (`npm run widgets:host`) shows each widget in a sandboxed iframe with sample data, in light and dark, with successful and failing calls.
- **Tool descriptions** rewritten so the model can tell the tools apart: individual orders (`list_orders`), totals (`sales_summary`), one order's lines (`get_order`), and a form the user fills in (`open_order_form`) instead of `create_order` when details are missing.

## Choices I made

- **Kept the name `sales_summary`.** It is the tool the server already had, so the widget was added to it rather than to a second tool that does the same job.
- **`open_order_form` is a normal tool the model can see.** The model has to be able to choose the form when a user wants to enter an order. It only reads; `create_order` still does the writing and keeps its own owner or admin check.
- **Load more asks for a bigger page.** `list_orders` has no cursor, so the widget repeats the call with a higher limit, up to the tool's cap of 50, and replaces the rows.
- **Buttons are `type="button"` with click handlers.** A sandboxed iframe without `allow-forms` never fires a form's submit event.
- **No chart library.** The bars are plain SVG drawn by React, which keeps the bundles small.
- **The text answer stays complete.** `open_order_form` also lists customer IDs, SKUs and prices as text, so a client without screens can still create an order.
- **Test timeout raised to 30 seconds.** Some OAuth and PGlite tests pass 5 seconds when the whole suite runs in parallel on a laptop.

## How to run it

```bash
npm install
npm run dev            # builds the widgets, then starts the local Worker
npm run widgets:host   # the widgets alone, with sample data, on http://127.0.0.1:5180
npm run typecheck
npm test
npm run deploy         # builds the widgets, then deploys with wrangler.production.jsonc
```

Local secrets go in `.dev.vars` (see `.dev.vars.example`). The owner connection strings for migrations go in `.env.neon-owner` (see `neon/owner.env.example`). Both are git-ignored.

## Deployment and database status

- **Production Worker:** `learn-mcp-step-09`, deployed 2026-12-11.
- **Neon:** a new project, `learn-mcp-step-09`. Its `production` branch is the shared database and `step-09-enterprise` is the dedicated one (`enterprise_1`). Migrations 0001 to 0011 are applied to both; Step 09 adds none. I used a new project because the Free plan allows 10 branches per project, and I didn't want to delete an earlier step's branch while its server is live.
- **D1:** `learn-mcp-step-09-auth`, with the three sign-in migrations applied.
- **KV:** `learn-mcp-step-09-settings`.
- **Hyperdrive:** `learn-mcp-step-09-shared` and `learn-mcp-step-09-enterprise-1`, both connecting as `stockroom_app` with query caching disabled.
- **Companies in production**, both on the shared tier: S.A Trading International (the Harbor Supply demo data) and Devsphere Solutions (the Ridgeline Retail demo data).

## Test results

- **Automated:** typecheck passes, and all 480 tests in 50 files pass. `.github/workflows/step-09.yml` runs the same two commands on every push that touches this step.
- **Tenant isolation, automated** (`tests/tenancy/isolation.test.ts`), with one company on the shared tier and one on the enterprise tier:
  - each widget's tool returns only the caller's own orders, totals, customers and products, including on Load more and after a date change;
  - an order that uses another company's customer ID or SKU is refused, and nothing is saved;
  - the widget HTML is identical for both companies and contains no company data.

### Live tests, 2026-12-11 and 2026-12-12

| Test | Claude, Devsphere | Claude, S.A Trading | ChatGPT, S.A Trading |
| --- | --- | --- | --- |
| Orders table | Works | Works | Works |
| Sales chart | Works | Works | Works |
| Order created from the form | Works (SO-20261212-023549, 79.98) | Works (SO-20261212-131806, 109.00) | No screenshot |

- **Isolation held.** Devsphere's connection showed only Ridgeline data, and S.A Trading's showed only Harbor data. Asked for orders with the company name, Claude said the connection sees one company at a time and that I must reconnect to see the other.
- **The same order appeared in both clients.** The order I created from the form in Claude was at the top of ChatGPT's orders table.
- **The date filter works in the chat.** Changing the dates in Claude to 1 November to 12 December updated the chart to 4 orders and 657.93, which includes the order from the form.

### What behaved differently

- **ChatGPT adds its own version.** Under the widget it drew its own table and charts from the same data, and put a dollar sign on the amounts, although the server doesn't send a currency. Claude showed the widget and a short text.
- **Both models made an arithmetic mistake while the widget was right.**
  - Claude said 309.97 of Devsphere's revenue was from paid or shipped orders. The correct figure is 308.97 (189.00 + 119.97).
  - ChatGPT gave 442.29 as the combined value of S.A Trading's five orders. Their totals add up to 541.29.
- **Claude once showed the raw tool result instead of the widget**, for S.A Trading's form and chart on 2026-12-11. The data was correct, and the text alone had everything needed to create an order. The widgets appeared in the next day's test with no change to the server. I didn't find the cause.

## Screenshots

| File | What it shows |
| --- | --- |
| `claude.png` | Claude, Devsphere: the sales chart after changing the dates to 2026-11-01 to 2026-12-12 (4 orders, 657.93) |
| `claude-09-02.png` | Claude, Devsphere: the order form after creating SO-20261212-023549 |
| `claude-09-03.png` | Claude, Devsphere: the orders table with the new order at the top |
| `claude-09-04.png` | Claude, S.A Trading: the sales chart for all time (3 orders, 407.30, 1 cancelled) |
| `claude-09-05.png` | Claude, S.A Trading: the order form after creating SO-20261212-131806, then the orders table and the company name |
| `chatgpt.png` | ChatGPT, S.A Trading: the sales chart (4 orders, 516.30, 1 cancelled), then ChatGPT's own charts |
| `chatgpt-09-01.png` | ChatGPT, S.A Trading: the orders table (5 orders), then ChatGPT's own table and summary |

In `claude.png`, the text under the chart gives the older figures (577.95 from three orders) because Claude wrote it before I created the order and changed the dates.

## Problems and how they were fixed

- **Error 1101 right after the first deploy.** The secrets had been piped to `wrangler secret put` from PowerShell, which added an invisible byte order mark and a line break. `BETTER_AUTH_URL` was no longer a valid URL, so the sign-in and discovery pages failed. Setting both secrets again from Bash with `printf '%s'` fixed it, with no code change.
- **`psql` on Windows rejected Neon's certificate** with `sslrootcert=system`. `sslmode=require channel_binding=require` connected.
- **Neon refused `\password`** for `stockroom_app`, because it accepts only plaintext passwords and `\password` sends a hash. `ALTER ROLE ... WITH LOGIN PASSWORD` worked, run in `psql` on each branch.

## Gaps and not done yet

- **The enterprise tier is not live-tested.** A company created on the web page registers itself on the shared tier at once, and `neon:tenant` refuses to change a tier. The automated tests cover it.
- **The order form and the Devsphere company have no ChatGPT screenshot.**
- **The suggested order number uses the browser's local time, while order dates are in UTC.** So SO-20261212-023549 is dated 2026-12-11.
- **Step 08's two Hyperdrive configs had query caching on** when I checked them on 2026-12-11. Step 09's are off. Step 08's still need to be turned off.

## Widget test prompts

Try each prompt in a new chat with the connector on, and note which tool ran and whether its screen appeared.

**Orders table** (`list_orders`)

1. Show me our most recent orders.
2. Which orders are still pending?
3. List the last 10 paid orders with their customers.

`list_orders` has no date filter: it returns the newest orders, optionally of one status. A prompt like "last week's pending orders" may also show the table, but with the newest pending orders, not only last week's.

**Sales chart** (`sales_summary`)

1. How are sales doing this month?
2. What was our revenue between 1 and 30 November, and which products sold best?
3. Give me a breakdown of orders by status.

**Order form** (`open_order_form`)

1. I want to enter a new order.
2. Open the order form so I can create an order for a customer.
3. Let me fill in an order myself.

**Plain text is enough, no screen needed**

1. What is the status of order SO-1001? (`get_order`)
2. What is our discount policy for orders over 100 units? (`search_sales_policy`)

**Every detail given, so `create_order` directly is fine**

1. Create order SO-2001 for Bayside Hardware (demo), paid, with 2 HS-ROPE-10 and 5 HS-CLEAT-S.

## Practice questions (not graded)

TODO: my answers, written before opening the answer key.

## Reflection

- **What I learned:** In Step 09 I learned how a connector creates an interactive UI inside the chat.
- **What was hard and how I got past it:** Using `psql` was hard for me, but I learned a lot from working through it.
- **What I will learn next on my own:** I want to learn the complete workflow architecture: how the database, auth and the apps work together securely.
