// A company's sales playbook (neon/migrations/0012): its monthly revenue
// target, product terms and sign-off steps. src/skills/playbook.ts turns it
// into the company's own company-playbook skill.
//
// Like the settings (src/data/settings.ts), it is stored in the company's
// database (the one the tenant router picked), read and written only inside
// withTenant(), so row-level security limits every statement to the verified
// company's row. The store is bound to one company when it is built
// (src/worker.ts): no method takes a company.
//
// Everything here is data an admin typed. checkPatch() enforces the same
// limits as the table, so a value that reaches the skill is always short,
// single-line and free of backticks.
import { type TransactionalDatabase, withTenant } from "./tenant-db";

export type CompanyPlaybook = Readonly<{
  /** Monthly revenue target in minor units (cents) of the company's currency, or null when none is set. */
  monthlyRevenueTargetCents: number | null;
  productTerms: readonly string[];
  signOffSteps: readonly string[];
  /** Goes up by one on every real change; saving the same values again keeps it. */
  version: number;
  updatedAt: string;
}>;

/** Only the fields to change. A list given replaces the whole list. */
export type PlaybookPatch = Partial<Pick<CompanyPlaybook, "monthlyRevenueTargetCents" | "productTerms" | "signOffSteps">>;

export interface PlaybookStore {
  /** The company's playbook, or null when it has none yet. */
  get(): Promise<CompanyPlaybook | null>;
  /**
   * Changes the given fields, bumps the version and records who changed them.
   * If every given field already has that value, nothing is written and the
   * row comes back as it is, so the skill's digest stays the same and clients
   * don't ask users to approve it again.
   */
  update(patch: PlaybookPatch, userId: string): Promise<CompanyPlaybook>;
}

export const MAX_PRODUCT_TERMS = 10;
export const MAX_SIGN_OFF_STEPS = 8;
export const PLAYBOOK_ITEM_MAX = 200;
export const MAX_TARGET_CENTS = 99_999_999_999_999;
/**
 * One playbook entry: 1 to 200 characters, one line, no backtick, no control
 * character. The backtick rule keeps an entry from closing the fenced block
 * it is quoted in.
 *
 * The control characters are written out as ranges (the same set as \p{Cc}),
 * because this pattern is published in update_company_playbook's input schema
 * and not every client reads it with JavaScript: Python's `re`, for one,
 * refuses \p, and a client may then drop the whole tool list.
 */
export const PLAYBOOK_ITEM_SHAPE = /^[^`\x00-\x1f\x7f-\x9f]{1,200}$/u;

function checkItems(items: readonly string[], max: number, what: string): void {
  if (items.length > max) throw new RangeError(what);
  for (const item of items) if (!PLAYBOOK_ITEM_SHAPE.test(item) || [...item].length > PLAYBOOK_ITEM_MAX) throw new RangeError(what);
}

function checkPatch(p: PlaybookPatch): void {
  const t = p.monthlyRevenueTargetCents;
  if (t !== undefined && t !== null && !(Number.isSafeInteger(t) && t >= 0 && t <= MAX_TARGET_CENTS)) throw new RangeError("monthlyRevenueTargetCents");
  if (p.productTerms !== undefined) checkItems(p.productTerms, MAX_PRODUCT_TERMS, "productTerms");
  if (p.signOffSteps !== undefined) checkItems(p.signOffSteps, MAX_SIGN_OFF_STEPS, "signOffSteps");
}

type Row = { monthly_revenue_target_cents: unknown; product_terms: unknown; sign_off_steps: unknown; version: unknown; updated_at: unknown };

const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);

function fromRow(row: Row): CompanyPlaybook {
  const playbook = {
    monthlyRevenueTargetCents: row.monthly_revenue_target_cents === null ? null : Number(row.monthly_revenue_target_cents),
    productTerms: Object.freeze(list(row.product_terms)),
    signOffSteps: Object.freeze(list(row.sign_off_steps)),
    version: Number(row.version),
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : new Date(String(row.updated_at)).toISOString(),
  };
  // A row that breaks the rules is never turned into a skill.
  checkPatch(playbook);
  if (!(Number.isSafeInteger(playbook.version) && playbook.version >= 1)) throw new RangeError("version");
  return Object.freeze(playbook);
}

const COLUMNS = "monthly_revenue_target_cents, product_terms, sign_off_steps, version, updated_at";

export function createPlaybookStore(opts: { db: TransactionalDatabase; orgId: string }): PlaybookStore {
  const { db, orgId } = opts;
  return {
    async get() {
      const row = await withTenant(
        db,
        orgId,
        async (q) => (await q<Row>(`SELECT ${COLUMNS} FROM stockroom.company_playbook WHERE org_id = $1`, [orgId])).rows[0],
        { readOnly: true },
      );
      return row ? fromRow(row) : null;
    },

    async update(patch, userId) {
      checkPatch(patch);
      const target = patch.monthlyRevenueTargetCents;
      return withTenant(db, orgId, async (q) => {
        // One statement: a new row starts at version 1, an existing one goes
        // up by one. A field left out keeps its value ($2 is a flag for the
        // target, because null is a real value there: "no target"). The WHERE
        // skips the update when no given field differs.
        const { rows } = await q<Row>(
          `INSERT INTO stockroom.company_playbook (org_id, monthly_revenue_target_cents, product_terms, sign_off_steps, updated_by)
           VALUES ($1, CASE WHEN $2::boolean THEN $3::bigint END, COALESCE($4::text[], '{}'), COALESCE($5::text[], '{}'), $6)
           ON CONFLICT (org_id) DO UPDATE SET
             monthly_revenue_target_cents = CASE WHEN $2::boolean THEN $3::bigint ELSE stockroom.company_playbook.monthly_revenue_target_cents END,
             product_terms  = COALESCE($4::text[], stockroom.company_playbook.product_terms),
             sign_off_steps = COALESCE($5::text[], stockroom.company_playbook.sign_off_steps),
             version        = stockroom.company_playbook.version + 1,
             updated_by     = $6,
             updated_at     = now()
           WHERE ($2::boolean AND stockroom.company_playbook.monthly_revenue_target_cents IS DISTINCT FROM $3::bigint)
              OR ($4::text[] IS NOT NULL AND stockroom.company_playbook.product_terms IS DISTINCT FROM $4::text[])
              OR ($5::text[] IS NOT NULL AND stockroom.company_playbook.sign_off_steps IS DISTINCT FROM $5::text[])
           RETURNING ${COLUMNS}`,
          [orgId, target !== undefined, target ?? null, patch.productTerms ? [...patch.productTerms] : null, patch.signOffSteps ? [...patch.signOffSteps] : null, userId],
        );
        if (rows[0]) return fromRow(rows[0]);
        // No row back means nothing changed: return the stored row. The upsert
        // still locked it, so no one else can change it before this read.
        const stored = await q<Row>(`SELECT ${COLUMNS} FROM stockroom.company_playbook WHERE org_id = $1`, [orgId]);
        return fromRow(stored.rows[0]!);
      });
    },
  };
}
