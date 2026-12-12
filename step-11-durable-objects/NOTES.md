Live `/mcp` URL: https://learn-mcp-step-11.step01.workers.dev/mcp

# Step 11 notes: Durable Objects

**Done when** a rep can build an order over several messages and submit it once, nobody can make more than 20 changes in any 60 seconds, and no draft or limit crosses from one person or company to another.

## What I built

The Step 10 server, plus `UserState`: one Durable Object per signed-in person per company. It holds their draft order and the times of their recent write calls.

| Tool | What it does | Who |
| --- | --- | --- |
| `add_to_draft` | Sets the draft's customer and its lines (SKU and new total quantity; 0 removes the line) | Any member |
| `view_draft` | Shows the draft | Any member |
| `clear_draft` | Throws the draft away | Any member |
| `submit_draft` | Saves the draft as an order in Neon, then clears it | Owner or admin |

- **Every write tool checks the limit first:** 20 calls per person per company in any 60 seconds. Tools that only read aren't counted.
- **An alarm** clears a draft left untouched for 24 hours.

## Choices I made

- **The object's name comes only from the verified token:** `org:<orgId>:user:<userId>`. No tool takes a company, user or draft ID, so nobody can ask for someone else's draft.
- **An exact sliding window.** The object stores the time of each call, not a count per calendar minute, which would let a double burst through around the turn of the minute. A refused call takes no place.
- **If the limit can't be checked, the write is refused,** so a fault never becomes a way around it.
- **One draft makes one order.** The order number is recorded in the object before anything is written to Neon. A retry looks for that order first, so a lost connection can't create a second one.
- **Quantities are set, not added,** so a repeated call changes nothing more.
- **`/mcp` stays stateless.** The order itself is saved in Neon. The object holds only short-lived state.

`TENANCY.md`, section 10, has the isolation rules.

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

- **Production Worker:** `learn-mcp-step-11`, deployed 2026-12-12.
- **Durable Object namespace:** `learn-mcp-step-11_UserState`, with SQLite storage (`npx cf durable-objects namespaces list`).
- **Neon:** one branch for the shared database and one for the dedicated one (`enterprise_1`). Migrations 0001 to 0012 are applied to both. This step adds none.
- **D1:** `learn-mcp-step-11-auth`, with the three sign-in migrations applied.
- **KV:** `learn-mcp-step-11-settings`.
- **Hyperdrive:** `learn-mcp-step-11-shared` and `learn-mcp-step-11-enterprise-1`, both connecting as `stockroom_app` with query caching disabled.

## Test results

- **Automated:** typecheck passes, and all 545 tests in 56 files pass. `.github/workflows/step-11.yml` runs the same two commands on every push that touches this step.
- **The limit is exact under real parallel calls:** of 25 simultaneous write calls, 20 pass and 5 are refused (`test/user-state.test.ts`, `test/draft-tools.test.ts`).
- **Tenant isolation, automated:** one person in two companies has two drafts and two limits, two people in one company never share, and no tool accepts a company, user or draft ID (`test/user-state.test.ts`, `test/draft-tools.test.ts`, `tests/tenancy/isolation.test.ts`).

### Live tests, 2026-12-12

| Test | Claude | ChatGPT |
| --- | --- | --- |
| Draft built over several messages | 6 TEST-MUG and 2 TEST-BAG | 6 TEST-MUG and 2 TEST-BAG |
| Submitted, and the draft then cleared | SO-1101, 115.00 | SO-1102, 115.00 |
| Rate limit: calls sent | 40 over 120 seconds | 40 over 85 seconds |
| Allowed / refused | 39 / 1 | 32 / 8 |
| Most allowed in any 60 seconds | 20 | 20 |

- **How I know the limit held.** Claude said it didn't, because 39 of its 40 calls went through. The Worker's logs show why: Claude sent the calls one at a time, about 3 seconds apart, which is almost exactly 20 a minute. Counted from the logs, neither client ever got more than 20 changes through in any 60 seconds.
- **Two companies, two objects, live.** ChatGPT was first connected to a different company from the one used in Claude. The logs show it using a different Durable Object there. Its draft named the first company's customer, and `submit_draft` was refused, so no order was saved. After I reconnected ChatGPT to the first company, it used the same object as Claude, and the order was saved.

## Screenshots

| File | What it shows |
| --- | --- |
| `claude.png` | Claude: creating the test customer and the two products |
| `claude-11-02.png` | Claude: the draft changed to 6 mugs and 2 bags, then submitted as SO-1101 for 115.00, with no draft left |
| `claude-11-03.png` | Claude: the rate-limit test (39 allowed, 1 refused) with the exact error, then the draft cleared. Claude's "the limit didn't hold" is explained under Live tests |
| `chatgpt.png` | ChatGPT: the draft started, then changed to 6 mugs and 2 bags |
| `chatgpt-11-02.png` | ChatGPT: the draft submitted as SO-1102 for 115.00, with no draft left |
| `chatgpt-11-03.png` | ChatGPT: the rate-limit test (32 allowed, 8 refused) with the error, then the draft cleared |

## Problems and how they were fixed

- **No room for the new Hyperdrive configs.** The account already had 10, the free plan's limit. I deleted two of Step 07's (`step-07-enterprise-dev` and `learn-mcp-step-07-enterprise`). Step 07's shared companies don't use them, but its enterprise tier no longer works live.
- **The copied config still pointed at Step 10's databases.** Its comments already named the Step 11 configs, but the two Hyperdrive IDs were Step 10's. They were replaced before the first deploy.
- **The migration check refused to run,** because `.env.neon-owner` held the `stockroom_app` connection string instead of the owner's.

## Gaps and not done yet

- **Not tested live:** a member's connection, the 24-hour alarm clearing a draft, and the enterprise tier. The automated tests cover them.
- **Policy and product search find nothing in this step** until `npm run embed` is run for a company.

## Practice questions (not graded)

Not answered yet.

## Reflection

- **What I learned:** A Durable Object gives each person in each company their own small store, and calls to it are decided one at a time. That is why it can hold a draft across messages and count to exactly 20, while the `/mcp` handler itself remembers nothing. The name of the object decides whose data it is, so it must come from the verified token and never from what the model sends.
- **What was hard and how I got past it:** The rate-limit test looked like a failure: Claude got 39 of 40 calls through and said the limit didn't hold. The times in the server logs showed that the calls came one by one over two minutes, and never more than 20 in any 60 seconds. I learned to check the logs before believing a client's conclusion. Setting up was slow too: I had to free two Hyperdrive places, and I first used the Worker's connection string where the owner's was needed.
- **What I will learn next on my own:** I want to understand Queues before Step 12, above all how to write a consumer that is safe when the same message arrives twice. I will compare that with how `submit_draft` avoids creating a second order.
