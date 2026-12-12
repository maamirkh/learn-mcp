Live `/mcp` URL: https://learn-mcp-step-10.step01.workers.dev/mcp

# Step 10 notes: Skills over MCP

**Done when** Stockroom's users can ask for a monthly sales review and get the same good steps every time, with their own company's target, product terms and sign-off rules applied, and no company can see another company's playbook.

**Project defence video:** TODO: add the link.

## What I built

The Step 09 sales server, plus two skills served through the Skills over MCP extension (`io.modelcontextprotocol/skills`).

| Skill | Who gets it | What it holds |
| --- | --- | --- |
| `monthly-sales-review` (`skill://stockroom/monthly-sales-review/SKILL.md`) | Every company, the same bytes | The steps of a monthly review, and a summary template. No company's data |
| `company-playbook` (`skill://stockroom/company-playbook/SKILL.md`) | Only the company that wrote it, once it has a playbook | Its monthly revenue target, product terms and sign-off steps |

- **The shared skill** lives in `skills/monthly-sales-review/`. `scripts/build-skills.mjs` packs it into a generated module that the Worker imports, and `src/skills/catalog.ts` serves it.
- **The per-company skill** is built on each request from the company's row in `company_playbook` (`neon/migrations/0012_company_playbook.sql`, `src/data/playbook.ts`, `src/skills/playbook.ts`).
- **A new tool, `update_company_playbook`,** lets an owner or admin change the playbook. Members don't see it, and the role is checked again on every call.
- **Moved from Wrangler to the Cloudflare CLI:** `cloudflare.config.ts` and `vite.config.ts` replace `wrangler.jsonc`.

## Choices I made

- **An admin's text is data, never instructions.** The skill's wording is a fixed template. Admins only fill in values, which are quoted as JSON in a fenced block. Each entry is one line of at most 200 characters, with no backticks, so it can't close the block or add a heading.
- **A skill gives the model no new power.** Every action still goes through the tools and their own checks.
- **Every skills answer is private and not cached** (`cacheScope: "private"`, `ttlMs: 0`), because the list depends on who is asking.
- **A change to the playbook changes the skill's digest,** so a client can notice it. Saving the same values again changes nothing: the version, editor, time and digest stay the same.
- **The only monthly target is the playbook's.** The sales threshold in the company settings doesn't say what period it covers, so the skill never treats it as a monthly target.
- **If the playbook can't be read,** the shared skill is still served and the playbook is left out.

## How to run it

```bash
npm install
npm run dev            # builds the widgets and skills, then starts the local Worker
npm run typecheck
npm test
npm run deploy         # builds the widgets and skills, then deploys with cf
```

Local secrets go in `.dev.vars` (see `.dev.vars.example`). The owner connection strings for migrations go in `.env.neon-owner` (see `neon/owner.env.example`). Both are git-ignored.

## Deployment and database status

- **Production Worker:** `learn-mcp-step-10`, deployed 2026-12-12, and again the same day with the ChatGPT fix described below.
- **Neon:** branch `step-10` is the shared database and `step-10-enterprise` is the dedicated one (`enterprise_1`). Migrations 0001 to 0012 are applied to both.
- **D1:** `learn-mcp-step-10-auth`, with the three sign-in migrations applied.
- **KV:** `learn-mcp-step-10-settings`.
- **Hyperdrive:** `learn-mcp-step-10-shared` and `learn-mcp-step-10-enterprise-1`, both connecting as `stockroom_app` with query caching disabled.
- **Companies in production,** both on the shared tier: S.A Trading International (the Harbor Supply demo data) and Devsphere Solutions (the Ridgeline Retail demo data).

## Test results

- **Automated:** typecheck passes, and all 506 tests in 53 files pass. `.github/workflows/step-10.yml` runs the same two commands on every push that touches this step, with no Cloudflare sign-in.
- **Tenant isolation, automated,** with one company on the shared tier and one on the enterprise tier (`tests/tenancy/isolation.test.ts`, `test/node/company-playbook.test.ts`):
  - `skills/list`, `skills/get` and `resources/read` return only the caller's own playbook, from its own database;
  - a company without a playbook isn't offered one, and can't read one by its URI;
  - both companies get identical bytes for `monthly-sales-review`, with neither company's data in them;
  - every skills answer is marked private.

### Live tests, 2026-12-12

| Test | Claude, S.A Trading | Claude, Devsphere | ChatGPT, S.A Trading |
| --- | --- | --- | --- |
| Connects and runs tools | Works | Works | Works, after the fix below |
| `monthly-sales-review` skill | Loaded | Loaded | Not requested by ChatGPT |
| `company-playbook` skill | Loaded | Loaded | Not requested by ChatGPT |
| November 2026 review | 298.86 from 2 orders, 1 cancelled | 308.97 from 2 orders | 298.86 from 2 orders, 1 cancelled |
| Target from the playbook | 5,000.00, not met | 400.00, not met | Not available |

- **How I know the skills were used:** a good answer doesn't prove it, because a model can write a review from the tools alone. The Worker's logs show Claude calling `skills/get` and then `resources/read` on each skill's `SKILL.md`, for both companies.
- **Isolation held.** Before Devsphere had a playbook, Claude was asked for one while connected to it. It found only `monthly-sales-review`, although S.A Trading's playbook was already on the server. Later, each review used only its own company's orders and rules.
- **The figures are right.** I checked the revenue, orders and top products in all three reviews against the database.

### Client support for skills

Skills over MCP is a Beta extension. Status checked on 2026-12-12 against this step's README and the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix).

- **Claude:** in public beta since 24 November 2026. Both skills work.
- **ChatGPT:** listed as "Partial". The server tells ChatGPT that it has skills, but ChatGPT never asked for the list, so it had neither skill. Asked for the playbook, it said it wasn't available and didn't invent any rules. The tools and widgets work there.

### What behaved differently

- **Claude needs a reconnect to see a new skill.** It fetched the skills list when the connector was connected. After the first playbook was saved, `company-playbook` didn't load until I disconnected and reconnected. Until then, Claude reused the values from our chat, and said so.
- **ChatGPT writes a longer report.** Without the skill's steps, it added its own sections, tables and chart, and had no target to compare with. Claude followed the skill's summary template.
- **Claude made one weak suggestion:** to promote other products in Devsphere's catalog, which has only the two products that were sold.

## Screenshots

| File | What it shows |
| --- | --- |
| `claude.png` | Claude, S.A Trading: the `company-playbook` skill, with its target, product term and sign-off step |
| `claude-10-02.png` | Claude, S.A Trading: the November review, checked against the playbook |
| `claude-10-03.png` | Claude, Devsphere: the `company-playbook` skill, with different rules |
| `claude-10-04.png` | Claude, Devsphere: the November review, checked against its own playbook |
| `chatgpt.png` | ChatGPT, S.A Trading: the sales chart, the orders table and the start of the review |
| `chatgpt-10-02.png` | ChatGPT, S.A Trading: the rest of the review |

## Problems and how they were fixed

- **ChatGPT connected but had no tools, first cause: the URL.** I had entered the server's address without `/mcp`. Sign-in worked, but every request after it got a 404. I added the server again with the full URL.
- **ChatGPT connected but had no tools, second cause: a regex.**
  - The logs showed ChatGPT fetching the tool list successfully and then stopping. In Step 09 it had gone on to read the widgets.
  - The new `update_company_playbook` tool published a pattern with `\p{Cc}` (any control character). JavaScript accepts that, but Python's regex engine refuses it.
  - Writing the same characters as plain ranges fixed it: ChatGPT read the widgets and ran tools straight after the redeploy. I can't see ChatGPT's own error, so the cause comes from the logs and from the fix working.
  - A new test now fails if any tool publishes a pattern that other languages may not accept.
- **The first deploy was refused because its secrets were missing,** and secrets can't be added to a Worker that doesn't exist yet. `cf deploy --prebuilt --secrets-file` sends both together.
- **`cf hyperdrive create` said "Invalid JSON in --body" in Windows PowerShell 5.1,** which strips the double quotes from the argument. Escaping them first worked: `(Get-Content f.json -Raw) -replace '"','\"'`.

## Gaps and not done yet

- **The enterprise tier is not live-tested.** A company created on the web page registers itself on the shared tier at once. The automated tests cover the enterprise tier.
- **Not tested live:** a member's connection (both companies were tested as owner), a second version of a playbook, and Devsphere in ChatGPT. The automated tests cover the role checks and the digest change.
- **The skills weren't checked with the MCP Inspector,** because Claude supports them.
- **Policy and product search find nothing in this step.** `npm run embed` hasn't been run for these two companies.

## Skill test prompts

Connect as one company, start a new chat, and send them in this order. After saving a company's first playbook, reconnect before you test it.

1. Load the company-playbook skill from Stockroom and tell me which company I am signed in to, our monthly target, product terms and sign-off steps.
2. Use the monthly-sales-review skill from Stockroom to prepare a monthly sales review for November 2026, following our company playbook.

In ChatGPT, which doesn't load the skills: Prepare a monthly sales review for November 2026 using Stockroom's sales summary and orders.

## Practice questions (not graded)

TODO: my answers, written before opening the answer key.

## Reflection

- **What I learned:** A tool does the work, and a skill tells the model which steps to follow. I tested the same monthly review skill with two companies, and each one got its own target and rules from its own playbook.
- **What was hard and how I got past it:** Connecting ChatGPT was the hardest part. First I had left `/mcp` out of the URL. Then sign-in worked but no tools appeared, until the server logs, compared with Step 09, pointed to a pattern in the new tool. I kept testing after each fix until it worked.
- **What I will learn next on my own:** I want to learn to read the Worker's logs myself, so that I can find this kind of problem on my own.
