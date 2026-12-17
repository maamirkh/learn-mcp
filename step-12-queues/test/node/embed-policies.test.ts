// npm run embed's work (scripts/lib/embed-policies.ts) on an offline Postgres
// with the test embedder: which database it writes to, what a dry run does,
// and that each company's passages stay its own.
import { beforeAll, describe, expect, it } from "vitest";
import { type Embedder, testEmbedder } from "../../src/ai/embedder";
import { withTenant } from "../../src/data/tenant-db";
import { catalogTarget, embedCompany, loadPolicyFiles, readWorkersAiEnv, workersAiRest } from "../../scripts/lib/embed-policies";
import { asRole, freshPool, ORG_A, ORG_B, PGLITE_SETUP_TIMEOUT_MS, pgliteSession, type TestDb } from "./helpers/pglite-db";
import { join } from "node:path";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

const STEP_DIR = join(import.meta.dirname, "..", "..");

/** Counts embedding calls, so a dry run can prove it made none. */
function counting(): Embedder & { calls: number } {
  const inner = testEmbedder();
  const e = { model: inner.model, calls: 0, embed: (t: readonly string[]) => (e.calls++, inner.embed(t)) };
  return e;
}

let shared: { take(): TestDb };
let enterprise: { take(): TestDb };
beforeAll(async () => {
  shared = await freshPool(4, { target: "shared" });
  enterprise = await freshPool(1, { target: "enterprise_1" });
}, PGLITE_SETUP_TIMEOUT_MS);

describe("loadPolicyFiles", () => {
  it("loads the three documents of each sample company, five rules each", async () => {
    for (const dataset of ["harbor", "ridgeline"] as const) {
      const docs = await loadPolicyFiles(STEP_DIR, dataset);
      expect(docs.map((d) => d.slug)).toEqual(["credit-terms", "discounts", "returns"]);
      for (const d of docs) expect(d.passages.map((p) => p.line)).toEqual([1, 2, 3, 4, 5]);
    }
    const [harbor, ridgeline] = await Promise.all([loadPolicyFiles(STEP_DIR, "harbor"), loadPolicyFiles(STEP_DIR, "ridgeline")]);
    // The companies' discount limits differ on purpose.
    expect(harbor.find((d) => d.slug === "discounts")!.passages[0]!.content).toMatch(/15 percent/);
    expect(ridgeline.find((d) => d.slug === "discounts")!.passages[0]!.content).toMatch(/10 percent/);
  });
});

describe("catalogTarget", () => {
  it("reads the company's database from the catalog: shared, or its dedicated key", async () => {
    const db = shared.take();
    expect(await catalogTarget(pgliteSession(db), ORG_A)).toBe("shared");
    expect(await catalogTarget(pgliteSession(db), ORG_B)).toBe("enterprise_1");
    await expect(catalogTarget(pgliteSession(db), "not-registered")).rejects.toThrow(/not in the tenants catalog/);
  });
});

describe("embedCompany", () => {
  it("does nothing on a dry run: no embedding calls, no rows", async () => {
    const db = shared.take();
    const embedder = counting();
    const documents = await loadPolicyFiles(STEP_DIR, "harbor");
    const result = await embedCompany(pgliteSession(db), { orgId: ORG_A, target: "shared", documents, embedder, write: false });
    expect(result.outcome).toBe("would_embed");
    expect(result.plan.products).toBe(3);
    expect(embedder.calls).toBe(0);
    expect((await db.query("SELECT count(*)::int AS n FROM sales.policy_passages")).rows).toEqual([{ n: 0 }]);
  });

  it("refuses a database that is not the company's", async () => {
    const db = shared.take();
    const documents = await loadPolicyFiles(STEP_DIR, "ridgeline");
    await expect(embedCompany(pgliteSession(db), { orgId: ORG_B, target: "enterprise_1", documents, embedder: testEmbedder(), write: true })).rejects.toThrow(
      /reaches the shared database, but this company lives in the enterprise_1 database/,
    );
  });

  it("writes the company's passages and product embeddings, and nothing of any other company", async () => {
    const db = shared.take();
    const documents = await loadPolicyFiles(STEP_DIR, "harbor");
    const result = await embedCompany(pgliteSession(db), { orgId: ORG_A, target: "shared", documents, embedder: testEmbedder(), write: true });
    expect(result.versions).toEqual({ "credit-terms": 1, discounts: 1, returns: 1 });
    const byOrg = await db.query<{ org_id: string; n: number }>("SELECT org_id, count(*)::int AS n FROM sales.policy_passages GROUP BY org_id");
    expect(byOrg.rows).toEqual([{ org_id: ORG_A, n: 15 }]);
    const products = await db.query<{ org_id: string; embedded: boolean }>(
      "SELECT org_id, bool_and(description_embedding IS NOT NULL AND description_model = 'test-hash-v1') AS embedded FROM sales.products GROUP BY org_id ORDER BY org_id",
    );
    // Company A's products are embedded; company B's are untouched.
    expect(products.rows).toEqual([
      { org_id: ORG_A, embedded: true },
      { org_id: ORG_B, embedded: false },
    ]);
    // Running it again replaces the documents (version 2) instead of adding rows.
    const again = await embedCompany(pgliteSession(db), { orgId: ORG_A, target: "shared", documents, embedder: testEmbedder(), write: true });
    expect(again.versions?.discounts).toBe(2);
    expect((await db.query("SELECT count(*)::int AS n FROM sales.policy_passages")).rows).toEqual([{ n: 15 }]);
    // The Worker's role can read them back for that company only.
    const seen = await withTenant(asRole(db, "stockroom_app"), ORG_B, async (q) => (await q("SELECT * FROM sales.policy_passages")).rows);
    expect(seen).toEqual([]);
  });

  it("writes an enterprise company into its own dedicated database", async () => {
    const db = enterprise.take();
    const documents = await loadPolicyFiles(STEP_DIR, "ridgeline");
    const result = await embedCompany(pgliteSession(db), { orgId: ORG_B, target: "enterprise_1", documents, embedder: testEmbedder(), write: true });
    expect(result.outcome).toBe("embedded");
    expect((await db.query("SELECT DISTINCT org_id FROM sales.policy_passages")).rows).toEqual([{ org_id: ORG_B }]);
  });
});

describe("Workers AI credentials and REST call", () => {
  it("refuses missing or placeholder credentials", async () => {
    const dir = await mkdtemp(join(tmpdir(), "embed-env-"));
    const saved = { a: process.env.CLOUDFLARE_ACCOUNT_ID, t: process.env.WORKERS_AI_API_TOKEN };
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    delete process.env.WORKERS_AI_API_TOKEN;
    try {
      await expect(readWorkersAiEnv(dir)).rejects.toThrow(/CLOUDFLARE_ACCOUNT_ID/);
      await writeFile(join(dir, ".env.workers-ai"), "CLOUDFLARE_ACCOUNT_ID=0123456789abcdef0123456789abcdef\nWORKERS_AI_API_TOKEN=replace-with-your-workers-ai-token\n");
      await expect(readWorkersAiEnv(dir)).rejects.toThrow(/WORKERS_AI_API_TOKEN/);
      await writeFile(join(dir, ".env.workers-ai"), "CLOUDFLARE_ACCOUNT_ID=0123456789abcdef0123456789abcdef\nWORKERS_AI_API_TOKEN=abc\n");
      expect(await readWorkersAiEnv(dir)).toEqual({ accountId: "0123456789abcdef0123456789abcdef", token: "abc" });
    } finally {
      if (saved.a !== undefined) process.env.CLOUDFLARE_ACCOUNT_ID = saved.a;
      if (saved.t !== undefined) process.env.WORKERS_AI_API_TOKEN = saved.t;
    }
  });

  it("calls bge-m3 with a bearer token and reports Cloudflare's error without the token", async () => {
    let url = "";
    let auth = "";
    const ok = workersAiRest("acct", "secret-token", (async (u: string, init: RequestInit) => {
      url = u;
      auth = String((init.headers as Record<string, string>).authorization);
      return new Response(JSON.stringify({ success: true, result: { data: [[1]] } }));
    }) as unknown as typeof fetch);
    expect(await ok({ text: ["x"] })).toEqual({ data: [[1]] });
    expect(url).toBe("https://api.cloudflare.com/client/v4/accounts/acct/ai/run/@cf/baai/bge-m3");
    expect(auth).toBe("Bearer secret-token");

    const denied = workersAiRest("acct", "secret-token", (async () =>
      new Response(JSON.stringify({ success: false, errors: [{ message: "Authentication error" }] }), { status: 403 })) as unknown as typeof fetch);
    const err = await denied({ text: ["x"] }).catch((e: Error) => e);
    expect(String(err)).toMatch(/Authentication error/);
    expect(String(err)).not.toMatch(/secret-token/);
  });
});
