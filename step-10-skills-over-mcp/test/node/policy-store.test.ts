// Migration 0010 (search by meaning) on an offline Postgres with pgvector:
// what the database itself must allow, refuse or hide for policy passages,
// whatever the Worker's code does. The Worker's side runs as stockroom_app
// through withTenant(), exactly as in production.
import { beforeAll, describe, expect, it } from "vitest";
import { withTenant } from "../../src/data/tenant-db";
import { asRole, freshPool, ORG_A, ORG_B, PGLITE_SETUP_TIMEOUT_MS, type TestDb } from "./helpers/pglite-db";

const MODEL = "test-model";

/** A 1,024-number vector pointing mostly along one axis, so tests can say which is nearest. */
function vec(axis: number, length = 1024): number[] {
  const v = new Array<number>(length).fill(0.001);
  v[axis % length] = 1;
  return v;
}

const literal = (v: number[]) => `[${v.join(",")}]`;

type Passage = { line: number; content: string; embedding: number[] };
const rules = (axes: number[]): Passage[] => axes.map((axis, i) => ({ line: i + 1, content: `Rule ${i + 1} (axis ${axis}).`, embedding: vec(axis) }));

/** Calls the replace function as the Worker would: stockroom_app, company set. */
function replace(db: TestDb, orgId: string, slug: string, passages: Passage[] | unknown, title = "Discounts") {
  return withTenant(asRole(db, "stockroom_app"), orgId, async (q) => {
    const { rows } = await q<{ v: number }>("SELECT sales.replace_policy_document($1, $2, $3, $4::jsonb) AS v", [slug, title, MODEL, JSON.stringify(passages)]);
    return rows[0]!.v;
  });
}

/** The three nearest passages for one company, as search will ask for them. */
function nearest(db: TestDb, orgId: string, query: number[]) {
  return withTenant(
    asRole(db, "stockroom_app"),
    orgId,
    async (q) =>
      (
        await q<{ org_id: string; slug: string; line: number; similarity: number }>(
          `SELECT p.org_id, d.slug, p.line, 1 - (p.embedding <=> $2::vector) AS similarity
             FROM sales.policy_passages p
             JOIN sales.policy_documents d ON d.org_id = p.org_id AND d.id = p.document_id
            WHERE p.org_id = $1 AND p.embedding_model = $3
            ORDER BY p.embedding <=> $2::vector
            LIMIT 3`,
          [orgId, literal(query), MODEL],
        )
      ).rows,
    { readOnly: true },
  );
}

async function pgError(p: Promise<unknown>): Promise<{ code?: string; message: string }> {
  try {
    await p;
  } catch (e) {
    return e as { code?: string; message: string };
  }
  throw new Error("expected the database to refuse this");
}

let pool: { take(): TestDb };
beforeAll(async () => {
  pool = await freshPool(7);
}, PGLITE_SETUP_TIMEOUT_MS);

describe("migration 0010: grants", () => {
  it("installs pgvector and gives the Worker's role SELECT only on the policy tables", async () => {
    const db = pool.take();
    const ext = await db.query<{ extname: string }>("SELECT extname FROM pg_extension WHERE extname = 'vector'");
    expect(ext.rows).toHaveLength(1);
    for (const table of ["policy_documents", "policy_passages"]) {
      const { rows } = await db.query<{ privilege_type: string }>(
        "SELECT privilege_type FROM information_schema.role_table_grants WHERE grantee = 'stockroom_app' AND table_schema = 'sales' AND table_name = $1",
        [table],
      );
      expect(rows.map((r) => r.privilege_type), table).toEqual(["SELECT"]);
    }
    const f = await db.query<{ app: boolean; acl: string; config: string[] }>(
      `SELECT has_function_privilege('stockroom_app', p.oid, 'EXECUTE') AS app, p.proacl::text AS acl, p.proconfig AS config
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'sales' AND p.proname = 'replace_policy_document'`,
    );
    expect(f.rows[0]!.app).toBe(true);
    expect(f.rows[0]!.config).toEqual(["search_path=pg_catalog, pg_temp"]);
    // PUBLIC has no EXECUTE grant.
    expect(String(f.rows[0]!.acl)).not.toMatch(/(^|[{,])=X/);
  });

  it("refuses direct writes and deletes from the Worker's role, even for its own company", async () => {
    const db = pool.take();
    await replace(db, ORG_A, "discounts", rules([1, 2]));
    const app = asRole(db, "stockroom_app");
    const del = await pgError(withTenant(app, ORG_A, (q) => q("DELETE FROM sales.policy_passages WHERE org_id = $1", [ORG_A])));
    expect(del.code).toBe("42501");
    const ins = await pgError(withTenant(app, ORG_A, (q) => q("INSERT INTO sales.policy_documents (org_id, slug, title) VALUES ($1, 'x', 'X')", [ORG_A])));
    expect(ins.code).toBe("42501");
    const upd = await pgError(withTenant(app, ORG_A, (q) => q("UPDATE sales.products SET description_embedding = NULL WHERE org_id = $1", [ORG_A])));
    expect(upd.code).toBe("42501");
  });
});

describe("migration 0010: row-level security on passages", () => {
  it("keeps each company's documents and passages to itself, and shows nothing without a company", async () => {
    const db = pool.take();
    await replace(db, ORG_A, "discounts", rules([1, 2, 3]));
    await replace(db, ORG_B, "discounts", rules([1, 2]));
    const app = asRole(db, "stockroom_app");
    const seen = (org: string) => withTenant(app, org, async (q) => (await q<{ org_id: string }>("SELECT org_id FROM sales.policy_passages")).rows);
    expect((await seen(ORG_A)).every((r) => r.org_id === ORG_A)).toBe(true);
    expect(await seen(ORG_A)).toHaveLength(3);
    expect(await seen(ORG_B)).toHaveLength(2);
    // No company set: the policies compare org_id with NULL, which is never true.
    const none = await app.transaction(async (q) => (await q("SELECT * FROM sales.policy_passages")).rows);
    expect(none).toEqual([]);
    // Asking for the other company by name still returns nothing.
    const asked = await withTenant(app, ORG_A, async (q) => (await q("SELECT * FROM sales.policy_documents WHERE org_id = $1", [ORG_B])).rows);
    expect(asked).toEqual([]);
  });

  it("never returns another company's passage as a nearest match, even one closer to the question", async () => {
    const db = pool.take();
    // Company B's passage points exactly where the question points; A's do not.
    await replace(db, ORG_A, "returns", rules([10, 20, 30]));
    await replace(db, ORG_B, "returns", rules([5]));
    const hits = await nearest(db, ORG_A, vec(5));
    expect(hits).toHaveLength(3);
    expect(hits.every((h) => h.org_id === ORG_A)).toBe(true);
    // And B's search finds B's own passage first, nearly identical.
    const own = await nearest(db, ORG_B, vec(5));
    expect(own[0]).toMatchObject({ org_id: ORG_B, slug: "returns", line: 1 });
    expect(own[0]!.similarity).toBeGreaterThan(0.99);
  });
});

describe("replace_policy_document", () => {
  it("replaces the old passages in one step and counts versions per company", async () => {
    const db = pool.take();
    expect(await replace(db, ORG_A, "credit-terms", rules([1, 2, 3, 4]))).toBe(1);
    expect(await replace(db, ORG_B, "credit-terms", rules([1]))).toBe(1);
    expect(await replace(db, ORG_A, "credit-terms", rules([7, 8]), "Credit terms v2")).toBe(2);
    const rows = await withTenant(asRole(db, "stockroom_app"), ORG_A, async (q) =>
      (await q<{ line: number; title: string; version: number }>(
        `SELECT p.line, d.title, d.version FROM sales.policy_passages p
           JOIN sales.policy_documents d ON d.org_id = p.org_id AND d.id = p.document_id
          WHERE d.slug = 'credit-terms' ORDER BY p.line`,
      )).rows,
    );
    expect(rows).toEqual([
      { line: 1, title: "Credit terms v2", version: 2 },
      { line: 2, title: "Credit terms v2", version: 2 },
    ]);
    // Company B's document with the same slug is untouched.
    const other = await withTenant(asRole(db, "stockroom_app"), ORG_B, async (q) => (await q("SELECT line FROM sales.policy_passages")).rows);
    expect(other).toHaveLength(1);
  });

  it("refuses a vector of the wrong length, too many passages, a bad slug and no company, and changes nothing", async () => {
    const db = pool.take();
    await replace(db, ORG_A, "discounts", rules([1, 2]));
    const short = [{ line: 1, content: "Short vector.", embedding: vec(1, 1023) }];
    expect((await pgError(replace(db, ORG_A, "discounts", short))).message).toMatch(/1024/);
    expect((await pgError(replace(db, ORG_A, "discounts", rules(Array.from({ length: 51 }, (_, i) => i))))).message).toMatch(/1 to 50/);
    expect((await pgError(replace(db, ORG_A, "discounts", []))).message).toMatch(/1 to 50/);
    expect((await pgError(replace(db, ORG_A, "Not A Slug!", rules([1])))).message).toMatch(/check constraint/);
    const noCompany = await pgError(
      asRole(db, "stockroom_app").transaction((q) => q("SELECT sales.replace_policy_document('discounts', 'D', 'm', '[]'::jsonb)")),
    );
    expect(noCompany.code).toBe("42501");
    // The failed calls rolled back: the original two passages, version 1, remain.
    const left = await withTenant(asRole(db, "stockroom_app"), ORG_A, async (q) =>
      (await q<{ n: number; version: number }>(
        "SELECT count(p.line)::int AS n, max(d.version) AS version FROM sales.policy_documents d JOIN sales.policy_passages p ON p.org_id = d.org_id AND p.document_id = d.id",
      )).rows[0],
    );
    expect(left).toEqual({ n: 2, version: 1 });
  });
});

describe("product descriptions", () => {
  it("gives every demo product a description, and no embedding until npm run embed adds one", async () => {
    const db = pool.take();
    const { rows } = await db.query<{ sku: string; description: string | null; has_embedding: boolean }>(
      "SELECT sku, description, description_embedding IS NOT NULL AS has_embedding FROM sales.products ORDER BY sku",
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(r.description, r.sku).toMatch(/\w{3,}/);
      expect(r.has_embedding, r.sku).toBe(false);
    }
    // An embedding must say which model made it.
    const bad = await pgError(db.query(`UPDATE sales.products SET description_embedding = $1::vector WHERE sku = 'HS-ROPE-10'`, [literal(vec(1))]));
    expect(bad.message).toMatch(/products_embedding_has_model/);
  });
});
