// Tenant-scoped helpers built from the verified tenant context.
//
// The context itself is resolved once per /mcp request in
// src/auth/mcp-auth.ts (verified token, then the CURRENT membership and role
// from D1) and handed to every handler; nothing here reads a company from
// input. These helpers turn that context into names for other stores:
//
// - tenantKey(ctx, ...parts)  Workers KV keys:      org:<orgId>:<part>[:<part>...]
// - tenantObjectName(ctx)     Durable Object names: org:<orgId>:user:<userId>
// - TenantEnvelope            { orgId, userId, requestId } carried by queue
//                             messages, Workflow params, tasks and events, and
//                             re-checked against D1 when handled.
//
// Every value is checked strictly, so a name can never leave its company's
// prefix: IDs and key parts may not contain ":" (the separator), and nothing
// is built by plain string concatenation anywhere else.
import { currentRole, type Role } from "./auth/membership";

/** The parts of a tenant context these helpers need. */
export type TenantRef = Readonly<{ orgId: string; userId: string }>;

/**
 * Better Auth organization and user IDs: short random strings of letters,
 * digits, "_" and "-". The same shape withTenant() accepts for orgId
 * (src/data/tenant-db.ts); test/node/tenant.test.ts checks the two agree.
 */
const ID_SHAPE = /^[A-Za-z0-9_-]{1,128}$/;
/** One KV key part: no ":" (it would start a new segment), no spaces, no slashes. */
const KEY_PART_SHAPE = /^[A-Za-z0-9_.-]{1,64}$/;
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** Workers KV's maximum key length, in bytes (all characters here are ASCII). */
const KV_KEY_MAX = 512;

export class TenantScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TenantScopeError";
  }
}

export const isTenantId = (v: unknown): v is string => typeof v === "string" && ID_SHAPE.test(v);

function checkRef(ctx: TenantRef): void {
  if (!ctx || !isTenantId(ctx.orgId)) throw new TenantScopeError("The tenant context has no valid company.");
  if (!isTenantId(ctx.userId)) throw new TenantScopeError("The tenant context has no valid user.");
}

/**
 * A Workers KV key inside the company's own prefix, such as
 * tenantKey(ctx, "settings") = "org:<orgId>:settings". Only the context's
 * company can appear in it, and no part can add or escape a segment.
 */
export function tenantKey(ctx: TenantRef, ...parts: string[]): string {
  checkRef(ctx);
  if (parts.length === 0) throw new TenantScopeError("A tenant key needs at least one part after the company.");
  for (const part of parts) {
    if (typeof part !== "string" || !KEY_PART_SHAPE.test(part) || part === "." || part === "..") {
      throw new TenantScopeError("A tenant key part may only use letters, digits, '_', '-' and '.', up to 64 characters.");
    }
  }
  const key = ["org", ctx.orgId, ...parts].join(":");
  if (key.length > KV_KEY_MAX) throw new TenantScopeError("The tenant key is too long.");
  return key;
}

/** The Durable Object name for this person in this company: org:<orgId>:user:<userId>. */
export function tenantObjectName(ctx: TenantRef): string {
  checkRef(ctx);
  return `org:${ctx.orgId}:user:${ctx.userId}`;
}

/** Carried with every background message, Workflow run, task and event. */
export type TenantEnvelope = Readonly<{ orgId: string; userId: string; requestId: string }>;

/** The envelope for work started by this request. */
export function tenantEnvelope(ctx: TenantRef & Readonly<{ requestId: string }>): TenantEnvelope {
  checkRef(ctx);
  if (typeof ctx.requestId !== "string" || !UUID_SHAPE.test(ctx.requestId)) {
    throw new TenantScopeError("The tenant context has no valid request ID.");
  }
  return Object.freeze({ orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId });
}

const ENVELOPE_KEYS = ["orgId", "requestId", "userId"];

/**
 * Reads an envelope from a message body or run parameters, strictly: a plain
 * object with exactly orgId, userId and requestId, each well formed. Anything
 * extra (a second company, a role, a "tenant" field) is refused, not ignored.
 */
export function parseTenantEnvelope(raw: unknown): TenantEnvelope {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw) || Object.getPrototypeOf(raw) !== Object.prototype) {
    throw new TenantScopeError("A tenant envelope must be a plain object.");
  }
  const keys = Object.keys(raw).sort();
  if (keys.length !== ENVELOPE_KEYS.length || keys.some((k, i) => k !== ENVELOPE_KEYS[i])) {
    throw new TenantScopeError("A tenant envelope must have exactly orgId, userId and requestId.");
  }
  const { orgId, userId, requestId } = raw as Record<string, unknown>;
  if (!isTenantId(orgId) || !isTenantId(userId) || typeof requestId !== "string" || !UUID_SHAPE.test(requestId)) {
    throw new TenantScopeError("A tenant envelope has a malformed field.");
  }
  return Object.freeze({ orgId, userId, requestId });
}

/** What a handler of an envelope works with: the envelope plus the CURRENT role. */
export type EnvelopeContext = Readonly<{ orgId: string; userId: string; role: Role; requestId: string }>;

/**
 * Opens an envelope when the background work is handled: parses it strictly,
 * then re-checks in D1 that the person is STILL a member of that company and
 * reads their role now. A forged company, a removed member or a malformed
 * envelope is refused. Only D1 decides the role, so a demotion since the
 * work was queued takes effect here.
 */
export async function openTenantEnvelope(db: D1Database, raw: unknown): Promise<EnvelopeContext> {
  const envelope = parseTenantEnvelope(raw);
  const role = await currentRole(db, envelope.orgId, envelope.userId);
  if (!role) throw new TenantScopeError("The person in this envelope is no longer a member of its company.");
  return Object.freeze({ ...envelope, role });
}
