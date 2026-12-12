// The work behind `npm run embed` (scripts/embed.mjs): load one company's
// sample policies and product descriptions into its database, with an
// embedding for every passage and description.
//
// The rules are the Worker's rules, applied from an owner connection:
// - One company per run, set for the transaction with set_config(..., true)
//   while acting as stockroom_owner, so forced row-level security keeps
//   every read and write inside that company.
// - The company's database comes from the tenants catalog (in the shared
//   database), never from an argument: a shared-tier company is written to
//   the shared database, an enterprise company only to its own database.
// - The target database must say which target it is (the migration runner's
//   database_identity row), so a swapped connection string is refused.
// - A dry run (the default) embeds nothing and writes nothing.
//
// Erasable TypeScript, so Node runs it directly.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { type Embedder, MAX_BATCH, vectorLiteral } from "../../src/ai/embedder.ts";
import { passageText, type PolicyPassage, SLUG_SHAPE, splitPolicy } from "../../src/ai/passages.ts";
import { IDENTITY_TABLE, MigrationError, type MigrationSession } from "./neon-migrator.ts";

export const POLICY_DATASETS = ["harbor", "ridgeline"] as const;
export type PolicyDataset = (typeof POLICY_DATASETS)[number];

export type PolicyFile = { slug: string; title: string; passages: PolicyPassage[] };

export function checkDataset(name: string | undefined): PolicyDataset {
  if (!name || !(POLICY_DATASETS as readonly string[]).includes(name)) throw new MigrationError("Give the policies to load with --dataset harbor or --dataset ridgeline.");
  return name as PolicyDataset;
}

/** Reads policies/<dataset>/*.md: the file name is the slug. */
export async function loadPolicyFiles(stepDir: string, dataset: PolicyDataset): Promise<PolicyFile[]> {
  const dir = join(stepDir, "policies", dataset);
  const names = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort();
  if (names.length === 0) throw new MigrationError(`No policy files in policies/${dataset}.`);
  return Promise.all(
    names.map(async (name) => {
      const slug = name.slice(0, -3);
      if (!SLUG_SHAPE.test(slug)) throw new MigrationError(`policies/${dataset}/${name}: the file name must be a lowercase slug such as credit-terms.md.`);
      const parsed = splitPolicy(await readFile(join(dir, name), "utf8"));
      return { slug, ...parsed };
    }),
  );
}

/**
 * Which database holds this company: "shared" or its dedicated key. Read from
 * the tenants catalog in the SHARED database, with the company set.
 */
export async function catalogTarget(shared: MigrationSession, orgId: string): Promise<string> {
  await shared.query("BEGIN READ ONLY");
  try {
    await shared.query("SET LOCAL ROLE stockroom_owner");
    await shared.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const { rows } = await shared.query("SELECT tier, status, database_key FROM stockroom.tenants WHERE org_id = $1", [orgId]);
    const row = rows[0];
    if (!row) throw new MigrationError("This organization is not in the tenants catalog. Register it first (npm run neon:tenant).");
    if (row.status !== "active") throw new MigrationError("This organization is not active in the tenants catalog.");
    return row.tier === "enterprise" ? String(row.database_key) : "shared";
  } finally {
    await shared.query("ROLLBACK").catch(() => {});
  }
}

export type EmbedPlan = { documents: { slug: string; title: string; rules: number }[]; products: number };
export type EmbedOutcome = { outcome: "would_embed" | "embedded"; target: string; model?: string; plan: EmbedPlan; versions?: Record<string, number> };

/** Embeds texts in batches the embedder accepts. */
async function embedAll(embedder: Embedder, texts: string[]): Promise<number[][]> {
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += MAX_BATCH) out.push(...(await embedder.embed(texts.slice(i, i + MAX_BATCH))));
  return out;
}

/**
 * Loads one company's policies and product embeddings into `db`, which must
 * be the database `target` names. With write false (a dry run) it only
 * reports what it would do: no embedding calls, no writes.
 */
export async function embedCompany(
  db: MigrationSession,
  options: { orgId: string; target: string; documents: PolicyFile[]; embedder: Embedder; write: boolean },
): Promise<EmbedOutcome> {
  const { orgId, target, documents, embedder, write } = options;
  await db.query("BEGIN");
  try {
    const identity = await db.query(`SELECT target FROM ${IDENTITY_TABLE}`);
    const recorded = identity.rows[0]?.target;
    if (recorded !== target) {
      throw new MigrationError(`This connection reaches the ${recorded ?? "unrecorded"} database, but this company lives in the ${target} database. Check .env.neon-owner.`);
    }
    await db.query("SET LOCAL ROLE stockroom_owner");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

    const products = (
      await db.query("SELECT id::text AS id, sku, description FROM sales.products WHERE org_id = $1 AND description IS NOT NULL ORDER BY sku", [orgId])
    ).rows as { id: string; sku: string; description: string }[];
    const plan: EmbedPlan = { documents: documents.map((d) => ({ slug: d.slug, title: d.title, rules: d.passages.length })), products: products.length };

    if (!write) {
      await db.query("ROLLBACK");
      return { outcome: "would_embed", target, plan };
    }

    const versions: Record<string, number> = {};
    for (const doc of documents) {
      const vectors = await embedAll(embedder, doc.passages.map((p) => passageText(doc.title, p.content)));
      const passages = doc.passages.map((p, i) => ({ line: p.line, content: p.content, embedding: vectors[i] }));
      const { rows } = await db.query("SELECT sales.replace_policy_document($1, $2, $3, $4::jsonb) AS version", [doc.slug, doc.title, embedder.model, JSON.stringify(passages)]);
      versions[doc.slug] = Number(rows[0]?.version);
    }
    if (products.length > 0) {
      const vectors = await embedAll(embedder, products.map((p) => p.description));
      for (const [i, p] of products.entries()) {
        await db.query("UPDATE sales.products SET description_embedding = $3::vector, description_model = $4 WHERE org_id = $1 AND id = $2::uuid", [
          orgId,
          p.id,
          vectorLiteral(vectors[i]!),
          embedder.model,
        ]);
      }
    }
    await db.query("COMMIT");
    return { outcome: "embedded", target, model: embedder.model, plan, versions };
  } catch (err) {
    await db.query("ROLLBACK").catch(() => {});
    throw err;
  }
}

export const WORKERS_AI_ENV_FILE = ".env.workers-ai";

/**
 * The account ID and API token for Workers AI's REST API, from environment
 * variables or the git-ignored .env.workers-ai file. The token is named
 * WORKERS_AI_API_TOKEN, not CLOUDFLARE_API_TOKEN, because the Cloudflare CLI
 * (cf) would use a CLOUDFLARE_API_TOKEN for its own commands too. Never printed.
 */
export async function readWorkersAiEnv(stepDir: string): Promise<{ accountId: string; token: string }> {
  const values: Record<string, string> = {};
  try {
    for (const raw of (await readFile(join(stepDir, WORKERS_AI_ENV_FILE), "utf8")).split(/\r?\n/)) {
      const line = raw.trim();
      const eq = line.indexOf("=");
      if (!line || line.startsWith("#") || eq < 0) continue;
      values[line.slice(0, eq).trim()] = line.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, "$2");
    }
  } catch {}
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID ?? values.CLOUDFLARE_ACCOUNT_ID ?? "";
  const token = process.env.WORKERS_AI_API_TOKEN ?? values.WORKERS_AI_API_TOKEN ?? "";
  if (!/^[0-9a-f]{32}$/.test(accountId)) throw new MigrationError(`Set CLOUDFLARE_ACCOUNT_ID (32 hex characters) in ${WORKERS_AI_ENV_FILE}.`);
  if (!token || token.startsWith("replace-")) throw new MigrationError(`Set WORKERS_AI_API_TOKEN in ${WORKERS_AI_ENV_FILE} (a token with Workers AI Read permission).`);
  return { accountId, token };
}

/** The REST call behind workersAiEmbedder() on your machine. Same model, same input, same output. */
export function workersAiRest(accountId: string, token: string, fetchFn: typeof fetch = fetch) {
  return async (input: { text: string[] }): Promise<{ data?: unknown }> => {
    const res = await fetchFn(`https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/@cf/baai/bge-m3`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    const body = (await res.json().catch(() => null)) as { success?: boolean; result?: { data?: unknown }; errors?: { message?: string }[] } | null;
    if (!res.ok || !body?.success) {
      const why = body?.errors?.map((e) => e.message).filter(Boolean).join("; ") || `HTTP ${res.status}`;
      throw new MigrationError(`Workers AI refused the embedding request: ${why.slice(0, 200)}`);
    }
    return body.result ?? {};
  };
}
