// A company's own settings (neon/migrations/0006): currency, the month its
// fiscal year starts and its sales threshold.
//
// Stored in the company's database (the one the tenant router picked), read
// and written only inside withTenant(), so row-level security limits every
// statement to the verified company's row. Reads are cached in Workers KV
// under tenantKey(ctx, "settings") = org:<orgId>:settings; an update clears
// that key after it commits.
//
// The store is bound to one company when it is built (src/worker.ts). No
// method takes a company, so a tool cannot point it at another one.
import { type TransactionalDatabase, withTenant } from "./tenant-db";

export type CompanySettings = Readonly<{
  currency: string;
  fiscalYearStartMonth: number;
  salesThresholdCents: number;
  updatedAt: string;
}>;

/** Only the fields to change. A company with no settings row yet needs all three. */
export type SettingsPatch = Partial<Pick<CompanySettings, "currency" | "fiscalYearStartMonth" | "salesThresholdCents">>;

export interface SettingsStore {
  /** The company's settings, or null when it has none yet. */
  get(): Promise<CompanySettings | null>;
  /** Changes the given fields, records who changed them and clears the cache. */
  update(patch: SettingsPatch, userId: string): Promise<CompanySettings>;
}

/** The company has no settings row yet, and the update did not give every field. */
export class SettingsNotSetUpError extends Error {
  constructor() {
    super("This company has no settings yet. Set currency, fiscal year start month and sales threshold together the first time.");
    this.name = "SettingsNotSetUpError";
  }
}

export const CURRENCY_SHAPE = /^[A-Z]{3}$/;
export const MAX_THRESHOLD_CENTS = 99_999_999_999_999;
/** Cache lifetime. Workers KV's minimum; short, because KV is eventually consistent across locations. */
export const SETTINGS_CACHE_TTL_SECONDS = 60;
const CACHE_VERSION = 1;

function checkPatch(p: SettingsPatch): void {
  if (p.currency !== undefined && !CURRENCY_SHAPE.test(p.currency)) throw new RangeError("currency");
  if (p.fiscalYearStartMonth !== undefined && !(Number.isInteger(p.fiscalYearStartMonth) && p.fiscalYearStartMonth >= 1 && p.fiscalYearStartMonth <= 12)) {
    throw new RangeError("fiscalYearStartMonth");
  }
  if (p.salesThresholdCents !== undefined && !(Number.isSafeInteger(p.salesThresholdCents) && p.salesThresholdCents >= 0 && p.salesThresholdCents <= MAX_THRESHOLD_CENTS)) {
    throw new RangeError("salesThresholdCents");
  }
}

type Row = { currency: unknown; fiscal_year_start_month: unknown; sales_threshold_cents: unknown; updated_at: unknown };

function fromRow(row: Row): CompanySettings {
  const settings = {
    currency: String(row.currency),
    fiscalYearStartMonth: Number(row.fiscal_year_start_month),
    salesThresholdCents: Number(row.sales_threshold_cents),
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : new Date(String(row.updated_at)).toISOString(),
  };
  checkPatch(settings);
  return Object.freeze(settings);
}

/** A cached entry, accepted only if it is well formed and names this company. */
function fromCache(raw: unknown, orgId: string): CompanySettings | null {
  if (typeof raw !== "object" || raw === null) return null;
  const c = raw as Record<string, unknown>;
  if (c.v !== CACHE_VERSION || c.orgId !== orgId || typeof c.updatedAt !== "string") return null;
  try {
    const s = { currency: c.currency, fiscalYearStartMonth: c.fiscalYearStartMonth, salesThresholdCents: c.salesThresholdCents } as SettingsPatch;
    if (s.currency === undefined || s.fiscalYearStartMonth === undefined || s.salesThresholdCents === undefined) return null;
    checkPatch(s);
    return Object.freeze({ ...(s as Required<SettingsPatch>), updatedAt: c.updatedAt });
  } catch {
    return null;
  }
}

const COLUMNS = "currency, fiscal_year_start_month, sales_threshold_cents, updated_at";

export function createSettingsStore(opts: { db: TransactionalDatabase; orgId: string; cache: KVNamespace; cacheKey: string }): SettingsStore {
  const { db, orgId, cache, cacheKey } = opts;
  // The key must be this company's own (built by tenantKey() in src/worker.ts).
  if (cacheKey !== `org:${orgId}:settings`) throw new RangeError("The settings cache key does not belong to this company.");

  return {
    async get() {
      const cached = fromCache(await cache.get(cacheKey, "json").catch(() => null), orgId);
      if (cached) return cached;
      const row = await withTenant(
        db,
        orgId,
        async (q) => (await q<Row>(`SELECT ${COLUMNS} FROM stockroom.tenant_settings WHERE org_id = $1`, [orgId])).rows[0],
        { readOnly: true },
      );
      if (!row) return null;
      const settings = fromRow(row);
      await cache.put(cacheKey, JSON.stringify({ v: CACHE_VERSION, orgId, ...settings }), { expirationTtl: SETTINGS_CACHE_TTL_SECONDS }).catch(() => {});
      return settings;
    },

    async update(patch, userId) {
      checkPatch(patch);
      const settings = await withTenant(db, orgId, async (q) => {
        const existing = (await q<Row>(`SELECT ${COLUMNS} FROM stockroom.tenant_settings WHERE org_id = $1 FOR UPDATE`, [orgId])).rows[0];
        if (!existing) {
          if (patch.currency === undefined || patch.fiscalYearStartMonth === undefined || patch.salesThresholdCents === undefined) throw new SettingsNotSetUpError();
          const { rows } = await q<Row>(
            `INSERT INTO stockroom.tenant_settings (org_id, currency, fiscal_year_start_month, sales_threshold_cents, updated_by)
             VALUES ($1, $2, $3, $4, $5) RETURNING ${COLUMNS}`,
            [orgId, patch.currency, patch.fiscalYearStartMonth, patch.salesThresholdCents, userId],
          );
          return fromRow(rows[0]!);
        }
        const { rows } = await q<Row>(
          `UPDATE stockroom.tenant_settings
              SET currency = COALESCE($2, currency),
                  fiscal_year_start_month = COALESCE($3::smallint, fiscal_year_start_month),
                  sales_threshold_cents = COALESCE($4::bigint, sales_threshold_cents),
                  updated_by = $5,
                  updated_at = now()
            WHERE org_id = $1
            RETURNING ${COLUMNS}`,
          [orgId, patch.currency ?? null, patch.fiscalYearStartMonth ?? null, patch.salesThresholdCents ?? null, userId],
        );
        return fromRow(rows[0]!);
      });
      // After the commit, so a reader cannot cache the old row again from this
      // update's point of view. A read that started before the commit can still
      // cache the old row for at most SETTINGS_CACHE_TTL_SECONDS.
      await cache.delete(cacheKey);
      return settings;
    },
  };
}
