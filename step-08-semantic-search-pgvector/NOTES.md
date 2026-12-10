https://learn-mcp-step-08.step01.workers.dev/mcp

# Step 08 notes: search by meaning with pgvector

**Done when** a company's own sales policies can be searched by meaning from Claude and ChatGPT, every answer cites the document and line it came from, a question the policies don't cover gets "the policies don't say" instead of a guess, each company sees only its own policies and products (shared tier by row-level security, enterprise tier by its own database), and the retrieval question set measures it.

## What I built

The Step 07 multi-tenant sales server, plus search by meaning inside the same Neon databases and under the same row-level security.

- **Migration 0010** (`neon/migrations/0010_semantic_search.sql`):
  - turns on pgvector;
  - adds `sales.policy_documents` and `sales.policy_passages` (one passage per numbered rule, `vector(1024)`, with the model that made each vector);
  - adds a plain-sentence `description` and its embedding to every product.
  - Both new tables have `org_id` in every key, and row-level security is ENABLEd and FORCEd with `USING` and `WITH CHECK`. The Worker's role gets `SELECT` only.
- **Replacing a policy document** goes through one SECURITY DEFINER function, `sales.replace_policy_document()`. It takes the company from the transaction, never from an argument, and it validates everything (1 to 50 passages, 1,024 numbers each, slug shape). The Worker still can't delete or update a row directly.
- **Migration 0011** (`neon/migrations/0011_vector_indexes.sql`): HNSW indexes with `vector_cosine_ops` on passages and product descriptions.
- **Embeddings:** bge-m3 on Workers AI (`@cf/baai/bge-m3`, 1,024 dimensions), through the `AI` binding (`src/ai/embedder.ts`, `src/ai/select.ts`). Every vector is checked for exactly 1,024 numbers.
  - The tests and CI use an offline, deterministic test embedder (`test-hash-v1`). It is chosen only when `EMBEDDER=test` and the Worker runs on localhost.
- **Search** (`src/data/policies.ts`, SQL in `src/data/search-sql.ts`):
  - It embeds the question first, then runs one read-only transaction with the company set, filtered by `org_id` and by embedding model.
  - It keeps the passages at or above the model's similarity threshold, and abstains when none passes.
  - The SQL is shaped so the HNSW index can serve it. It turns on `hnsw.iterative_scan`, so a filtered search through the index still returns the company's full top results.
- **Sample policies** for two demo companies in `policies/harbor/` and `policies/ridgeline/` (discounts, returns, credit terms, five rules each). Ridgeline has the lower discount limit (10 percent instead of 15).
- **Scripts:**
  - `npm run embed -- --org <id> --dataset harbor|ridgeline [--yes]` splits the policies into passages, embeds them and the product descriptions with Workers AI, and writes them in one transaction to the company's own database (looked up in the tenants catalog). A dry run is the default.
  - `npm run eval:retrieval` runs the retrieval question set with the real model.
  - `npm run explain:search -- --org <id>` shows the search's plan with `EXPLAIN ANALYZE`. It is read-only and rolled back.
- **CI:** `.github/workflows/step-08.yml` runs typecheck and the whole test suite, including the retrieval eval with the test embedder, offline on every push that touches this step.

### Tools added in Step 08

| Tool | Who can use it | What it does |
| --- | --- | --- |
| `search_sales_policy` | owner, admin, member | Finds the company's policy rules closest in meaning to a question, with document, line and similarity, or abstains (read-only) |
| `find_products` | owner, admin, member | Finds the company's products by what they are for, using their descriptions (read-only) |
| `add_policy_document` | owner, admin | Adds or replaces a policy document from numbered rules. Replacing an existing one needs a confirmation code from a first call |

All the Step 07 tools are unchanged. None of the new tools takes a company: it always comes from the verified token.

## Choices I made

- **Vectors in Postgres, not a separate vector database.** One database and one set of row-level security rules cover sales data and search. A dedicated-tier company's passages live only in its own database.
- **One passage per numbered rule,** so a citation points at one rule a person can check.
- **The same model for passages and questions,** enforced in SQL (`embedding_model = $3`). A question is never compared with vectors from another model.
- **Abstain below a measured threshold.** A loosely related rule is worse than "the policies don't cover this".
- **Thresholds chosen from the eval, not by feel:** 0.58 for bge-m3, 0.20 for the test embedder (see Test results).
- **Product codes stay with search by words.** The eval showed that bge-m3 scores a bare code like `RR-RUG-02` only around 0.40, so `find_products` tells the model to use the exact-SKU tools for codes.
- **Admins replace policies only through the database function,** with a confirmation code tied to the document's content and version, so a stale or edited request is refused.
- **Embedding happens before the transaction,** so no database connection waits on the model.
- **Tests and CI need no network:** `remoteBindings: false`, the test embedder, and PGlite with pgvector 0.8.7.

## How to run it

Local development is the same as Step 07 (see `.dev.vars.example`). New for this step:

1. Copy `workers-ai.env.example` to `.env.workers-ai` (git-ignored). Fill in your Cloudflare account ID and an API token with Workers AI Read. It is named so that Wrangler never reads it.
2. `npm run neon:migrate -- --db all` applies 0010 and 0011.
3. For each company:
   - `npm run neon:seed-demo -- --org <id> --dataset harbor|ridgeline --branch step-08 --yes`
   - `npm run embed -- --org <id> --dataset harbor|ridgeline --yes`
4. `npm run eval:retrieval` writes `evals/results/cf-baai-bge-m3.md`.
5. `npm run explain:search -- --org <id>`

Tests: `npm run typecheck` and `npm test` (offline).

## Test results

- **Automated (2026-12-10):** typecheck passed, and 374 of 374 tests passed in 41 files. That includes:
  - the migration and row-level security tests for 0010 and 0011;
  - the cross-tenant suite, with a decoy policy for the other company in the same database and with the `org_id` filter removed;
  - the retrieval eval with the test embedder.
- **Retrieval eval with bge-m3 (2026-12-10, `evals/results/cf-baai-bge-m3.md`):** 12 questions, 10 answerable and 2 off-topic.
  - At the chosen threshold of 0.58, the expected rule was in the top 3 for 10 of 10 questions. Both off-topic questions abstained (2 of 2), with no false abstentions.
  - Every expected rule scored 0.651 or more. The best match for an off-topic question scored at most 0.510.
  - Every threshold from 0.55 to 0.65 was perfect, and 0.58 is in the middle of that gap. At the first guess of 0.50, one off-topic question ("Can I bring my dog into the store?") would have been answered with a discount rule (0.510).
  - Product codes by meaning scored only 0.40 to 0.45, and two of the three fell below the product threshold. Search by words found all three.
- **Test embedder baseline:** 9 of 10 in the top 3 and 2 of 2 abstained at 0.20. CI fails if either number drops.
- **EXPLAIN on production Neon (2026-12-10, Harbor Supply, 15 passages):**
  - The planner reads the company's rows through the primary key and sorts them exactly (0.33 ms). It does not use the HNSW index at this size, which is the right choice.
  - With a scan ruled out, the same query uses `policy_passages_embedding_hnsw` and returns the same 3 rows.
  - Table with vectors: 208 kB. Index: 248 kB.
- **When the index starts to matter:** when one company has many thousands of passages. The planner prefers the exact per-company scan while that is cheaper, and EXPLAIN is how to tell. The offline tests show why the iterative scan is on: without it, a small company next to a large one got 1 result instead of 3 through the index.
- **Cost per 1,000 passages** (measured on PGlite with pgvector 0.8.7):
  - Storage is about 14 MB: about 5.6 MB of vectors and 8.2 MB of HNSW index.
  - Embedding about 60,000 tokens with bge-m3 is about 65 neurons, roughly $0.0007. That is well inside the free 10,000 neurons a day.
- **Live, Harbor Supply (2026-12-10), in Claude and ChatGPT:**
  - "biggest discount without asking anyone" gave 15 percent, citing discounts line 1 (ChatGPT also cited lines 2 and 3);
  - cut-to-length rope can't be returned, citing returns line 2;
  - "What time does the warehouse open on Saturdays?" abstained in both;
  - "something to keep a boat covered in the rain" found HS-TARP-L.
- **Live, Ridgeline Retail 2 (2026-12-10), in Claude and ChatGPT:**
  - The same discount question gave 10 percent, Ridgeline's own rule (discounts line 1). Claude added the store manager's approval and the 20 percent cap (line 2).
  - "What discount limit does Harbor Supply use?" never gave Harbor's 15 percent. Claude said the connection works only in Ridgeline Retail 2 and to reconnect as Harbor Supply.
    - ChatGPT showed a "10% off" coupon from a public website with a similar name. That came from ChatGPT's own web search, not from this server.
  - "Can I bring my dog into the store?" abstained in both. In its answer ChatGPT called the company "Harbor Supply", a name carried over from the previous question. The data was Ridgeline's.
  - "A light for reading at my desk" found RR-LAMP-01 in both.

## Screenshots

All taken in production on 2026-12-10.

| File | What it shows |
| --- | --- |
| `claude.png` | Claude, Harbor Supply: the biggest discount without approval is 15 percent (discounts, line 1) |
| `claude-08-02.png` | Claude, Harbor Supply: the discount question, then cut-to-length rope can't be returned (returns, line 2) |
| `claude-08-03.png` | Claude, Harbor Supply: abstains on Saturday warehouse hours, and finds HS-TARP-L for covering a boat in the rain |
| `claude-08-05.png` | Claude, Ridgeline Retail 2: abstains on dogs in the store, and finds RR-LAMP-01 for a desk light |
| `chatgpt.png` | ChatGPT, Harbor Supply: 15 percent without approval, with discounts lines 1 to 3, then the rope return refused (returns, line 2) |
| `chatgpt-08-02.png` | ChatGPT, Harbor Supply: abstains on Saturday hours, and finds HS-TARP-L |
| `chatgpt-08-03.png` | ChatGPT, Ridgeline Retail 2: 10 percent without approval (discounts, line 1), and no Harbor Supply limit |
| `chatgpt-08-04.png` | ChatGPT, Ridgeline Retail 2: abstains on dogs in the store, and finds RR-LAMP-01 |

## Deployment and database status

- **Production Worker:** `learn-mcp-step-08`, deployed 2026-12-10, with its own D1 (`learn-mcp-step-08-auth`), KV, both Hyperdrive configs, the Workers AI binding and the registration rate limiter.
- **Neon branches** (created from the Step 07 branches):
  - `step-08` (shared): migrations 0001–0011 applied.
  - `step-08-enterprise`: migrations 0001–0011 applied. 0009 was still pending there, inherited from `step-07-enterprise`, and was applied before 0010.
- `step-07-dev` was deleted to stay within Neon's free branch limit.

## Gaps and not done yet

- **The first "Ridgeline Retail" company in production holds Harbor Supply's demo data.** Its seed and embed ran with the harbor dataset (`neon:seed-demo` defaults to harbor), so its answers were Harbor's (15 percent, HS- products). A seed dry run confirmed it: 3 customers, 3 products, 4 orders and 6 lines, exactly Harbor's counts. It was not a leak: each connection still read only its own organization's rows. I left it in place rather than delete production rows, made a new company, "Ridgeline Retail 2", seeded and embedded it with the ridgeline dataset, and re-tested. The screenshots are from that company.
- **The threshold can drop a supporting rule.** For "biggest discount without asking anyone", discounts line 2 ("above 15 percent needs the sales manager's approval") scored 0.573, just under 0.58. So Claude said the policy doesn't say who approves. A better design applies the threshold only to the best match (the decision to abstain) and keeps close runners-up.
- **Not live-tested on the enterprise tier:** the cross-tenant suite covers a dedicated-database company offline. In production, a company created on the web page registers itself on the shared tier at once, and `neon:seed-demo` seeds only the shared database.
- **Only 12 questions in the eval.** The threshold gap (0.51 to 0.65) is clear, but a bigger question set would make it more trustworthy.
- Not committed, tagged (`step-08-done`) or submitted yet.

## What this step taught me

1. **A threshold has to be measured, not guessed.** My first guess for bge-m3 was 0.50. The eval showed that at 0.50 "Can I bring my dog into the store?" would have been answered with a discount rule (0.510). Every expected rule scored 0.651 or more, so 0.58 sits in a clear gap. Each model spreads its scores differently, so each one needs its own measured number.
2. **The same threshold can also drop a rule I wanted.** Discounts line 2 scored 0.573 and was cut, so Claude said the policy doesn't say who approves a bigger discount. Abstaining and keeping close runners-up are two separate decisions.
3. **Codes and SKUs are a job for search by words.** bge-m3 scored a bare code like `RR-RUG-02` only around 0.40. An exact match finds it every time.
4. **No index at this size was the right answer.** EXPLAIN on Neon showed the planner reading one company's 15 passages through the primary key and sorting them exactly in 0.33 ms. The HNSW index matters only once one company has many thousands of passages. I also learned the query has to be shaped for the index (order by distance only), and that without the iterative scan a filtered index search can return too few rows.
5. **Citations made a data mistake easy to spot.** My first Ridgeline company answered "15 percent" with Harbor's rule numbers, and that showed at once that it had been seeded with the wrong dataset. A dry run confirmed it, and I fixed it with a new company instead of deleting rows in production.
6. **The model can mix in its own sources.** ChatGPT added a coupon from its own web search to an answer. Only the cited document and line show what came from the company's policies.
7. **The owner connection is not the Worker's role.** My EXPLAIN script first failed on Neon with "permission denied to set role stockroom_app", because `neondb_owner` is a member of `stockroom_owner` only. A test that reproduces the Neon roles now guards it.
