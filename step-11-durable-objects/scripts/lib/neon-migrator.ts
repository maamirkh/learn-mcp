// The Neon migration runner's logic, kept free of process, file-system and
// driver details so it can be tested offline. scripts/neon-migrate.mjs is
// the command-line wrapper.
//
// Rules it enforces:
// - Only neon/migrations/NNNN_name.sql files, in numeric order. The demo seed
//   (neon/seed) is never read.
// - Each applied file is recorded with a SHA-256 checksum (of the file with
//   line endings normalized to LF, so a Windows checkout with CRLF matches).
//   If an applied file has changed, gone missing, or a new file sorts before
//   the last applied one, nothing is applied.
// - One run at a time: a session-level advisory lock, held on the single
//   direct connection for the whole run. A second runner is refused at once.
// - Each migration runs in its own transaction together with its ledger
//   row: both commit or neither does.
// - Errors carry only the file name and safe fields (SQLSTATE, severity, the
//   server's message and the line in the file). Never the connection string,
//   DETAIL (it can contain row values) or a stack.
//
// - Every database (the shared one and each dedicated one) has its own
//   ledger, so the same numbered files are applied and tracked
//   independently. Each database also records which target it is (shared,
//   enterprise_1, ...) the first time migrations are applied to it; a run
//   for another target is refused, so a swapped or mistyped connection
//   string cannot apply one database's run to another.
//
// Erasable TypeScript only (no enums or parameter properties), so Node runs
// this file directly.
import { createHash } from "node:crypto";
import { SHARED_TARGET } from "../../src/data/database-map.ts";

/** One database session. Statements run in order on the same connection. */
export interface MigrationSession {
  query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

export type MigrationFile = { version: string; name: string; sql: string; checksum: string };

export type MigrationState =
  | { version: string; name: string; state: "applied"; appliedAt: string }
  | { version: string; name: string; state: "pending" }
  | { version: string; name: string; state: "changed" }
  | { version: string; name: string; state: "missing" }
  | { version: string; name: string; state: "out_of_order" };

export type StatusReport = { ok: boolean; migrations: MigrationState[]; problems: string[]; recordedTarget: string | null };

/** Fixed advisory-lock key for Stockroom's Neon migrations (two int4 keys). */
export const LOCK_KEY: readonly [number, number] = [7007, 1];

export const LEDGER_SCHEMA = "stockroom_migrations";
export const LEDGER_TABLE = `${LEDGER_SCHEMA}.applied`;
/** One row: which database target this is (shared, enterprise_1, ...). */
export const IDENTITY_TABLE = `${LEDGER_SCHEMA}.database_identity`;
const TARGET_SHAPE = /^[a-z][a-z0-9_]{0,31}$/;

const FILE_NAME = /^(\d{4})_([a-z0-9_]+)\.sql$/;

export class MigrationError extends Error {
  readonly file: string | undefined;
  readonly fields: Readonly<Record<string, string | number>>;
  constructor(message: string, file?: string, fields: Record<string, string | number> = {}) {
    super(message);
    this.name = "MigrationError";
    this.file = file;
    this.fields = Object.freeze({ ...fields });
  }
}

export function checksum(sql: string): string {
  return createHash("sha256").update(sql.replace(/\r\n/g, "\n"), "utf8").digest("hex");
}

/** Turns directory entries into ordered migrations; refuses bad names and duplicate numbers. */
export function planFiles(entries: { fileName: string; sql: string }[]): MigrationFile[] {
  const files: MigrationFile[] = [];
  const seen = new Map<string, string>();
  for (const { fileName, sql } of entries) {
    if (!fileName.endsWith(".sql")) continue;
    const m = FILE_NAME.exec(fileName);
    if (!m) throw new MigrationError("Migration file names must look like 0004_add_thing.sql.", fileName);
    const version = m[1]!;
    const other = seen.get(version);
    if (other) throw new MigrationError(`Two migration files share number ${version}.`, fileName, { other });
    seen.set(version, fileName);
    files.push({ version, name: fileName, sql, checksum: checksum(sql) });
  }
  return files.sort((a, b) => a.version.localeCompare(b.version));
}

/** Server error fields that are safe to show: never DETAIL, WHERE or the query text. */
export function safeFields(err: unknown, sql?: string): Record<string, string | number> {
  const e = (err ?? {}) as Record<string, unknown>;
  const out: Record<string, string | number> = {};
  if (typeof e.code === "string" && /^[0-9A-Z]{5}$/.test(e.code)) out.sqlstate = e.code;
  if (typeof e.severity === "string") out.severity = e.severity;
  if (typeof e.message === "string" && out.sqlstate) out.message = e.message.slice(0, 300);
  const position = Number(e.position);
  if (sql && Number.isInteger(position) && position > 0) out.line = sql.slice(0, position).split("\n").length;
  if (!out.sqlstate) {
    // Not a server error (network, TLS, driver). Its text may name the host.
    out.kind = typeof e.code === "string" && /^[A-Z_]{3,40}$/.test(e.code) ? e.code : "client_error";
  }
  return out;
}

async function ensureLedger(db: MigrationSession): Promise<void> {
  // Owned by the role running migrations. stockroom_app gets no access.
  await db.query(`CREATE SCHEMA IF NOT EXISTS ${LEDGER_SCHEMA}`);
  await db.query(`REVOKE ALL ON SCHEMA ${LEDGER_SCHEMA} FROM PUBLIC`);
  await db.query(
    `CREATE TABLE IF NOT EXISTS ${LEDGER_TABLE} (
       version     text PRIMARY KEY CHECK (version ~ '^[0-9]{4}$'),
       name        text NOT NULL,
       checksum    text NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
       applied_at  timestamptz NOT NULL DEFAULT now(),
       applied_by  text NOT NULL DEFAULT session_user
     )`,
  );
  await db.query(
    `CREATE TABLE IF NOT EXISTS ${IDENTITY_TABLE} (
       only_row     boolean PRIMARY KEY DEFAULT true CHECK (only_row),
       target       text NOT NULL CHECK (target ~ '^[a-z][a-z0-9_]{0,31}$'),
       recorded_at  timestamptz NOT NULL DEFAULT now()
     )`,
  );
}

async function recordedTarget(db: MigrationSession): Promise<string | null> {
  const { rows } = await db.query(`SELECT to_regclass($1) IS NOT NULL AS present`, [IDENTITY_TABLE]);
  if (rows[0]?.present !== true) return null;
  const r = await db.query(`SELECT target FROM ${IDENTITY_TABLE}`);
  return r.rows.length ? String(r.rows[0]!.target) : null;
}

async function ledgerExists(db: MigrationSession): Promise<boolean> {
  const { rows } = await db.query(`SELECT to_regclass($1) IS NOT NULL AS present`, [LEDGER_TABLE]);
  return rows[0]?.present === true;
}

async function appliedRows(db: MigrationSession) {
  if (!(await ledgerExists(db))) return [];
  const { rows } = await db.query(`SELECT version, name, checksum, applied_at FROM ${LEDGER_TABLE} ORDER BY version`);
  return rows.map((r) => ({
    version: String(r.version),
    name: String(r.name),
    checksum: String(r.checksum),
    appliedAt: r.applied_at instanceof Date ? r.applied_at.toISOString() : String(r.applied_at),
  }));
}

/**
 * Compares the ledger with the files. Read-only; works before the first run.
 * With a target, also checks this database is that target (see the header).
 */
export async function status(db: MigrationSession, files: MigrationFile[], target?: string): Promise<StatusReport> {
  if (target !== undefined && !TARGET_SHAPE.test(target)) throw new MigrationError("Unknown database target.");
  const applied = await appliedRows(db);
  const recorded = await recordedTarget(db);
  const byVersion = new Map(files.map((f) => [f.version, f]));
  const appliedVersions = new Set(applied.map((a) => a.version));
  const lastApplied = applied.at(-1)?.version;
  const migrations: MigrationState[] = [];
  const problems: string[] = [];

  for (const a of applied) {
    const f = byVersion.get(a.version);
    if (!f) {
      migrations.push({ version: a.version, name: a.name, state: "missing" });
      problems.push(`${a.name} was applied but is no longer in neon/migrations.`);
    } else if (f.checksum !== a.checksum || f.name !== a.name) {
      migrations.push({ version: a.version, name: f.name, state: "changed" });
      problems.push(`${f.name} has changed since it was applied. Add a new migration instead of editing an applied one.`);
    } else {
      migrations.push({ version: a.version, name: a.name, state: "applied", appliedAt: a.appliedAt });
    }
  }
  for (const f of files) {
    if (appliedVersions.has(f.version)) continue;
    if (lastApplied && f.version < lastApplied) {
      migrations.push({ version: f.version, name: f.name, state: "out_of_order" });
      problems.push(`${f.name} sorts before the last applied migration. Renumber it after ${lastApplied}.`);
    } else {
      migrations.push({ version: f.version, name: f.name, state: "pending" });
    }
  }
  if (target !== undefined) {
    if (recorded !== null && recorded !== target) {
      problems.unshift(`This database is recorded as the ${recorded} database, not ${target}. Check which connection string is set for ${target}.`);
    } else if (recorded === null && applied.length > 0 && target !== SHARED_TARGET) {
      // Databases migrated before targets were recorded were all the shared one.
      problems.unshift(`This database already has migrations but no recorded target, so it is the shared database, not ${target}.`);
    }
  }
  migrations.sort((a, b) => a.version.localeCompare(b.version));
  return { ok: problems.length === 0, migrations, problems, recordedTarget: recorded };
}

async function withLock<T>(db: MigrationSession, run: () => Promise<T>): Promise<T> {
  const { rows } = await db.query(`SELECT pg_try_advisory_lock($1, $2) AS locked`, [...LOCK_KEY]);
  if (rows[0]?.locked !== true) {
    throw new MigrationError("Another migration run is in progress (advisory lock is held). Nothing was applied.");
  }
  try {
    return await run();
  } finally {
    await db.query(`SELECT pg_advisory_unlock($1, $2)`, [...LOCK_KEY]).catch(() => {});
  }
}

export type ApplyResult = { applied: string[]; alreadyApplied: number };

/**
 * Applies pending migrations in order, each in its own transaction with its
 * ledger row. Stops at the first failure; earlier migrations stay applied.
 */
export async function apply(
  db: MigrationSession,
  files: MigrationFile[],
  log: (line: string) => void = () => {},
  target?: string,
): Promise<ApplyResult> {
  return withLock(db, async () => {
    await ensureLedger(db);
    const report = await status(db, files, target);
    if (!report.ok) throw new MigrationError(`Refusing to apply: ${report.problems.join(" ")}`);
    if (target !== undefined && report.recordedTarget === null) {
      // First run with a target (or a database migrated before targets were
      // recorded, which status() allowed only for the shared target).
      await db.query(`INSERT INTO ${IDENTITY_TABLE} (target) VALUES ($1)`, [target]);
      log(`recorded this database as the ${target} database`);
    }
    const pending = report.migrations.filter((m) => m.state === "pending");
    const byVersion = new Map(files.map((f) => [f.version, f]));
    const done: string[] = [];
    for (const m of pending) {
      const file = byVersion.get(m.version)!;
      await db.query("BEGIN");
      try {
        await db.query(file.sql);
        // A migration must not leave the session acting as another role
        // (the ledger row would then be written as that role).
        const who = await db.query("SELECT current_user = session_user AS same");
        if (who.rows[0]?.same !== true) {
          throw new MigrationError(`Migration ${file.name} left the session in another role and was rolled back. End it with RESET ROLE.`, file.name);
        }
        await db.query(`INSERT INTO ${LEDGER_TABLE} (version, name, checksum) VALUES ($1, $2, $3)`, [file.version, file.name, file.checksum]);
        await db.query("COMMIT");
      } catch (err) {
        await db.query("ROLLBACK").catch(() => {});
        // ROLLBACK undoes a SET ROLE made in the transaction; this is a backstop.
        await db.query("RESET ROLE").catch(() => {});
        if (err instanceof MigrationError) throw err;
        throw new MigrationError(`Migration ${file.name} failed and was rolled back.`, file.name, safeFields(err, file.sql));
      }
      done.push(file.name);
      log(`applied ${file.name}`);
    }
    return { applied: done, alreadyApplied: report.migrations.length - pending.length };
  });
}

export type Preflight = {
  serverVersion: number;
  sessionUser: string;
  superuser: boolean;
  createRole: boolean;
  bypassRls: boolean;
  canCreateSchema: boolean;
  ownerRoleExists: boolean;
  appRoleExists: boolean;
  canSetOwnerRole: boolean | null;
  notes: string[];
};

/**
 * Read-only facts about the connected role that migration 0001 relies on.
 * Neon documents that the project owner role is in neon_superuser (with
 * CREATEROLE), but this checks the real branch instead of assuming it.
 */
export async function preflight(db: MigrationSession): Promise<Preflight> {
  const { rows } = await db.query(
    `SELECT current_setting('server_version_num')::int AS version,
            session_user::text AS session_user,
            r.rolsuper, r.rolcreaterole, r.rolbypassrls,
            has_database_privilege(current_database(), 'CREATE') AS can_create_schema,
            EXISTS (SELECT FROM pg_roles WHERE rolname = 'stockroom_owner') AS owner_exists,
            EXISTS (SELECT FROM pg_roles WHERE rolname = 'stockroom_app') AS app_exists
       FROM pg_roles r WHERE r.rolname = session_user`,
  );
  const r = rows[0] ?? {};
  const facts: Preflight = {
    serverVersion: Number(r.version),
    sessionUser: String(r.session_user),
    superuser: r.rolsuper === true,
    createRole: r.rolcreaterole === true,
    bypassRls: r.rolbypassrls === true,
    canCreateSchema: r.can_create_schema === true,
    ownerRoleExists: r.owner_exists === true,
    appRoleExists: r.app_exists === true,
    canSetOwnerRole: null,
    notes: [],
  };
  if (facts.ownerRoleExists) {
    const mode = facts.serverVersion >= 160000 ? "SET" : "MEMBER";
    const m = await db.query(`SELECT pg_has_role(session_user, 'stockroom_owner', '${mode}') AS ok`);
    facts.canSetOwnerRole = m.rows[0]?.ok === true;
  }
  if (facts.sessionUser === "stockroom_app") facts.notes.push("Connected as the Worker's role. Migrations must run as the project owner role.");
  if (!facts.superuser && !facts.createRole && !(facts.ownerRoleExists && facts.appRoleExists)) {
    facts.notes.push("This role has no CREATEROLE, so migration 0001 cannot create stockroom_owner and stockroom_app.");
  }
  if (!facts.canCreateSchema) facts.notes.push("This role cannot create schemas in this database (CREATE on the database).");
  if (facts.ownerRoleExists && facts.canSetOwnerRole === false) {
    facts.notes.push("This role cannot SET ROLE stockroom_owner yet; migration 0001's GRANT must succeed first (it needs ADMIN OPTION on that role).");
  }
  return facts;
}

/**
 * Checks a connection string before connecting: a direct (not -pooler) Neon
 * host, TLS for anything that is not this machine, and not the Worker's role.
 * Messages never repeat the string.
 */
export function checkOwnerConnectionString(value: string | undefined): void {
  if (!value) throw new MigrationError("No owner connection string. Set NEON_OWNER_DATABASE_URL or create .env.neon-owner (see neon/owner.env.example).");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new MigrationError("The owner connection string is not a valid URL.");
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") throw new MigrationError("The owner connection string must start with postgresql://.");
  if (url.hostname.includes("-pooler")) {
    throw new MigrationError("The owner connection string uses Neon's pooler. Migrations need the direct connection string (without -pooler).");
  }
  // TLS settings. node-postgres (pg-connection-string) reads the LAST value
  // of a repeated parameter, so a repeat could quietly override the one
  // checked here: refuse repeats outright.
  for (const key of ["sslmode", "ssl", "uselibpqcompat"]) {
    if (url.searchParams.getAll(key).length > 1) throw new MigrationError(`The owner connection string sets ${key} more than once. Set it once.`);
  }
  // uselibpqcompat switches node-postgres to libpq's meanings, under which
  // require and verify-ca skip parts of certificate checking; ssl=... can
  // turn TLS off. Neither is needed with sslmode=verify-full.
  if (url.searchParams.has("uselibpqcompat") || url.searchParams.has("ssl")) {
    throw new MigrationError("Remove ssl= and uselibpqcompat= from the owner connection string; use sslmode=verify-full only.");
  }
  const local = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(url.hostname);
  const sslmode = url.searchParams.get("sslmode");
  // verify-full: TLS with the certificate chain AND the host name checked.
  // node-postgres currently treats require and verify-ca as verify-full but
  // warns that a future major version will give them libpq's weaker
  // meanings, so only verify-full is accepted for a remote host. Missing,
  // disable, allow, prefer and no-verify are refused as insecure.
  if (!local && sslmode !== "verify-full") {
    const hint = sslmode === "require" || sslmode === "verify-ca" ? ` (sslmode=${sslmode} will stop checking the certificate or host name in a future node-postgres version)` : "";
    throw new MigrationError(`The owner connection string must use sslmode=verify-full for a remote database${hint}.`);
  }
  if (local && sslmode !== null && !["disable", "verify-full"].includes(sslmode)) {
    throw new MigrationError("For a local database, leave sslmode out or use sslmode=verify-full.");
  }
  if (decodeURIComponent(url.username) === "stockroom_app") {
    throw new MigrationError("The owner connection string uses the Worker's role (stockroom_app). Use the project owner role.");
  }
}

/** Replaces any secret that still slipped into a message. */
export function redact(text: string, secrets: (string | undefined)[]): string {
  let out = text;
  for (const s of secrets) {
    if (!s || s.length < 4) continue;
    out = out.split(s).join("[redacted]");
  }
  return out;
}
