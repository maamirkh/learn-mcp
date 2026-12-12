// The company tools' logic (README Prompt 5): list my companies, read and
// change company settings, invite and remove members.
//
// Bound to one verified tenant context when it is built (src/worker.ts). No
// method takes a company or a user: the company is always ctx.orgId and the
// acting person is always ctx.userId, both from the verified token.
//
// Every write first re-reads the caller's CURRENT role from D1 (the role in
// the context was read at the start of this request; this read is right
// before the change). Owners and admins may change settings and members;
// members may only read.
//
// Member changes go through Better Auth's organization API
// (createInvitation, removeMember), which needs a Better Auth session for the
// acting person. An MCP request carries an OAuth access token, not a session,
// so actingSession() creates a server-side session for the verified person.
// That session expires 60 seconds after it is made, is never refreshed or
// extended, is never sent anywhere, and is deleted as soon as the call
// returns. Better Auth then applies its own checks too: the person's
// membership and role in that organization, that an admin cannot invite an
// owner. No owner is ever removed, by this tool or by any other route (the
// beforeRemoveMember hook in src/auth/options.ts).
import { APIError } from "better-auth/api";
import { makeSignature } from "better-auth/crypto";
import type { Auth } from "../auth/auth";
import type { McpTenantContext } from "../auth/mcp-auth";
import { currentRole, hasOwnerRole, listMemberships, type Role } from "../auth/membership";
import { type SettingsPatch, type SettingsStore, type CompanySettings } from "../data/settings";
import type { CompanyPlaybook, PlaybookPatch, PlaybookStore } from "../data/playbook";
import { invitationPath, signInvitation } from "../auth/invite-link";
import { checkConfirmation, issueConfirmation } from "./confirm";

export const MANAGER_ROLES: readonly Role[] = ["owner", "admin"];
/** Roles invite_member may give. Owners are made by an owner in the account pages, never by a tool. */
export const INVITABLE_ROLES = ["member", "admin"] as const;
export type InvitableRole = (typeof INVITABLE_ROLES)[number];

export type CompanyErrorCode = "forbidden" | "not_found" | "conflict" | "invalid_confirmation" | "not_set_up" | "unavailable";

/** A refusal or failure with a message that is safe to show the caller. */
export class CompanyError extends Error {
  constructor(
    readonly code: CompanyErrorCode,
    message: string,
    readonly detail: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "CompanyError";
  }
}

export type Pending = { status: "confirmation_required"; confirmation: string; expiresAt: string; summary: string };

export interface CompanyService {
  listMyCompanies(): Promise<{ companyId: string; name: string; role: string; current: boolean }[]>;
  getSettings(): Promise<CompanySettings | null>;
  updateSettings(patch: SettingsPatch): Promise<CompanySettings>;
  /** The company's sales playbook (Step 10), or null when it has none. Any member can read it. */
  getPlaybook(): Promise<CompanyPlaybook | null>;
  /** Owners and admins only, re-checked in D1 now. */
  updatePlaybook(patch: PlaybookPatch): Promise<CompanyPlaybook>;
  inviteMember(input: { email: string; role: InvitableRole; confirmation?: string }): Promise<
    Pending | { status: "invited"; email: string; role: string; expiresAt: string; acceptUrl: string }
  >;
  removeMember(input: { email: string; confirmation?: string }): Promise<Pending | { status: "removed"; email: string; role: string }>;
}

export type CompanyServiceDeps = {
  ctx: McpTenantContext;
  db: D1Database;
  auth: Auth;
  settings: SettingsStore;
  /** The company's playbook store (Step 10). Without one, the company has no playbook and it can't be changed. */
  playbook?: PlaybookStore;
  secret: string;
  baseURL: string;
};

/** How long a temporary session may be used. */
export const ACTING_SESSION_TTL_MS = 60_000;
/** Marks the temporary sessions in the session table (for tests and audits; nothing deletes by it). */
export const ACTING_SESSION_USER_AGENT = "stockroom-mcp-company-tool";

/**
 * Runs fn with request headers that carry a Better Auth session for userId.
 *
 * - The session row expires ACTING_SESSION_TTL_MS after it is made.
 *   createSession() only honours an expiresAt override when overrideAll is
 *   true; otherwise it stores its own default (one day, or the configured
 *   session length).
 * - The headers also carry Better Auth's signed "dont_remember" cookie, which
 *   makes getSession() skip its session refresh. Without it, the first
 *   session lookup inside the organization routes would extend the row to the
 *   full session length (seven days).
 * - The session is deleted, by its own token, when fn finishes, whether fn
 *   succeeded or not. A failed delete is logged with safe fields only and does
 *   not change fn's result: a change that was made is reported as made. The
 *   row left behind is unusable after its 60 seconds (getSession refuses and
 *   deletes an expired session) and its token never left this function.
 */
export async function actingSession<T>(auth: Auth, userId: string, fn: (headers: Headers) => Promise<T>): Promise<T> {
  const ctx = await auth.$context;
  const now = Date.now();
  const session = await ctx.internalAdapter.createSession(
    userId,
    true,
    { expiresAt: new Date(now + ACTING_SESSION_TTL_MS), userAgent: ACTING_SESSION_USER_AGENT, ipAddress: "" },
    true,
  );
  if (!session) throw new CompanyError("unavailable", "The change could not be made right now. Try again shortly.");
  try {
    if (!(session.expiresAt instanceof Date) || session.expiresAt.getTime() > now + ACTING_SESSION_TTL_MS) {
      throw new Error("The temporary session was created with a longer lifetime than allowed.");
    }
    const cookie = (name: string, value: string) => makeSignature(value, ctx.secret).then((sig) => `${name}=${encodeURIComponent(`${value}.${sig}`)}`);
    // The same signed cookies Better Auth sets in a browser for a session that
    // should not be remembered.
    const cookies = await Promise.all([cookie(ctx.authCookies.sessionToken.name, session.token), cookie(ctx.authCookies.dontRememberToken.name, "true")]);
    return await fn(new Headers({ cookie: cookies.join("; ") }));
  } finally {
    try {
      await ctx.internalAdapter.deleteSession(session.token);
    } catch (err) {
      // Never the token, the cookie or the error message (which could quote them).
      console.error(JSON.stringify({ event: "acting_session_cleanup_failed", sessionId: session.id, expiresAt: session.expiresAt.toISOString(), error: err instanceof Error ? err.name : "unknown" }));
    }
  }
}

const normalEmail = (email: string) => email.trim().toLowerCase();

export function createCompanyService(deps: CompanyServiceDeps): CompanyService {
  const { ctx, db, auth, settings, playbook, secret, baseURL } = deps;

  /** The caller's role, read from D1 now. Refuses members and anyone no longer in the company. */
  async function requireManager(action: string): Promise<Role> {
    const role = await currentRole(db, ctx.orgId, ctx.userId);
    if (!role) throw new CompanyError("forbidden", "You are no longer a member of this company. Reconnect and choose a company you belong to.");
    if (!MANAGER_ROLES.includes(role)) {
      throw new CompanyError("forbidden", `Only an owner or admin of this company can ${action}. Your role here is ${role}.`, { required: MANAGER_ROLES, role });
    }
    return role;
  }

  /** A member of THIS company by email, or null. The same answer for an unknown email and another company's member. */
  async function findMember(email: string) {
    return db
      .prepare(
        'select m."id" as memberId, m."userId" as userId, m."role" as role from "member" m join "user" u on u."id" = m."userId" where m."organizationId" = ? and lower(u."email") = ?',
      )
      .bind(ctx.orgId, normalEmail(email))
      .first<{ memberId: string; userId: string; role: string }>();
  }

  function fromAuthError(err: unknown, fallback: string): never {
    if (err instanceof CompanyError) throw err;
    const code = err instanceof APIError ? String((err.body as { code?: unknown } | undefined)?.code ?? "") : "";
    switch (code) {
      case "USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION":
        throw new CompanyError("conflict", "That person is already a member of this company.");
      case "USER_IS_ALREADY_INVITED_TO_THIS_ORGANIZATION":
        throw new CompanyError("conflict", "That email already has a pending invitation to this company.");
      case "INVITATION_LIMIT_REACHED":
        throw new CompanyError("conflict", "This company has too many pending invitations.");
      case "YOU_ARE_NOT_ALLOWED_TO_INVITE_USERS_TO_THIS_ORGANIZATION":
      case "YOU_ARE_NOT_ALLOWED_TO_INVITE_USER_WITH_THIS_ROLE":
      case "YOU_ARE_NOT_ALLOWED_TO_DELETE_THIS_MEMBER":
        throw new CompanyError("forbidden", "Your role in this company does not allow that change.");
      case "YOU_CANNOT_LEAVE_THE_ORGANIZATION_AS_THE_ONLY_OWNER":
        throw new CompanyError("forbidden", "The company's only owner cannot be removed.");
      case "OWNER_CANNOT_BE_REMOVED":
        throw new CompanyError("forbidden", "Owners cannot be removed with this tool.");
      case "MEMBER_NOT_FOUND":
        throw new CompanyError("not_found", "No member with that email was found in this company.");
      default:
        console.error(JSON.stringify({ event: "company_admin_failed", orgId: ctx.orgId, requestId: ctx.requestId, error: code || (err instanceof Error ? err.name : "unknown") }));
        throw new CompanyError("unavailable", fallback);
    }
  }

  return {
    async listMyCompanies() {
      const rows = await listMemberships(db, ctx.userId);
      return rows.map((r) => ({ companyId: r.orgId, name: r.name, role: r.role, current: r.orgId === ctx.orgId }));
    },

    getSettings: () => settings.get(),

    async updateSettings(patch) {
      await requireManager("change company settings");
      return settings.update(patch, ctx.userId);
    },

    getPlaybook: async () => (playbook ? playbook.get() : null),

    async updatePlaybook(patch) {
      await requireManager("change the company playbook");
      if (!playbook) throw new CompanyError("unavailable", "The company playbook can't be changed right now. Try again shortly.");
      return playbook.update(patch, ctx.userId);
    },

    async inviteMember({ email, role, confirmation }) {
      await requireManager("invite members");
      const target = normalEmail(email);
      if (await findMember(target)) throw new CompanyError("conflict", "That person is already a member of this company.");
      const scope = ["invite_member", ctx.orgId, ctx.userId, target, role] as const;
      if (!confirmation) {
        const { code, expiresAt } = await issueConfirmation(secret, scope);
        return {
          status: "confirmation_required",
          confirmation: code,
          expiresAt,
          summary: `Invite ${target} to this company as ${role}. They will be able to connect to this company's data once they accept.`,
        };
      }
      if (!(await checkConfirmation(secret, scope, confirmation))) {
        throw new CompanyError("invalid_confirmation", "That confirmation code is wrong or has expired, or the request changed. Call again without a confirmation to get a new one.");
      }
      try {
        const inv = await actingSession(auth, ctx.userId, (headers) =>
          auth.api.createInvitation({ headers, body: { email: target, role, organizationId: ctx.orgId } }),
        );
        return {
          status: "invited",
          email: inv.email,
          role: String(inv.role),
          expiresAt: new Date(inv.expiresAt).toISOString(),
          // A link signed with the Worker's secret (src/auth/invite-link.ts):
          // it names no company and no email. Accepting also needs signing in
          // as the invited email; sign-in and sign-up lead back to it.
          acceptUrl: new URL(invitationPath(await signInvitation(secret, inv.id)), baseURL).toString(),
        };
      } catch (err) {
        fromAuthError(err, "The invitation could not be created right now. Try again shortly.");
      }
    },

    async removeMember({ email, confirmation }) {
      await requireManager("remove members");
      const target = normalEmail(email);
      const member = await findMember(target);
      if (!member) throw new CompanyError("not_found", "No member with that email was found in this company.");
      if (member.userId === ctx.userId) throw new CompanyError("forbidden", "You cannot remove yourself with this tool.");
      // Owners are never removed (an early, clear refusal; the same rule is
      // enforced for every route in src/auth/options.ts beforeRemoveMember).
      if (hasOwnerRole(member.role)) throw new CompanyError("forbidden", "Owners cannot be removed with this tool.", { targetRole: member.role });
      // The target's CURRENT role is part of what the user confirms: if it
      // changes between the summary and the confirmation, the code no longer
      // matches and nothing is removed.
      const scope = ["remove_member", ctx.orgId, ctx.userId, member.memberId, target, member.role] as const;
      if (!confirmation) {
        const { code, expiresAt } = await issueConfirmation(secret, scope);
        return {
          status: "confirmation_required",
          confirmation: code,
          expiresAt,
          summary: `Remove ${target} (${member.role}) from this company. They lose access on their next request, and their saved app connections to this company are revoked.`,
        };
      }
      if (!(await checkConfirmation(secret, scope, confirmation))) {
        throw new CompanyError(
          "invalid_confirmation",
          "That confirmation code is wrong or has expired, or the request or the member's role changed since it was issued. Nothing was removed. Call again without a confirmation to get a new summary.",
        );
      }
      try {
        await actingSession(auth, ctx.userId, (headers) =>
          auth.api.removeMember({ headers, body: { memberIdOrEmail: member.memberId, organizationId: ctx.orgId } }),
        );
        return { status: "removed", email: target, role: member.role };
      } catch (err) {
        fromAuthError(err, "The member could not be removed right now. Try again shortly.");
      }
    },
  };
}
