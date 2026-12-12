// Adding or replacing a sales policy document, for owners and admins of the
// company (add_policy_document, Step 08).
//
// - Who: the caller's CURRENT role is read from D1 right before the write
//   (authorize), never the role captured when they connected, so a demoted
//   admin is refused on their next call.
// - What: the text is split into one passage per numbered rule
//   (src/ai/passages.ts) and each rule is embedded through the Worker's AI
//   binding, before any database work.
// - Where: one read-write transaction with the company set (withTenant), and
//   one call to sales.replace_policy_document() (migration 0010). The
//   Worker's role can't insert or delete policy rows any other way.
// - Replacing is consequential (the old rules are gone), so replacing an
//   existing document takes two calls: the first changes nothing and returns
//   a summary and a short-lived confirmation code bound to the company, the
//   person, the document, the exact new text and the version being replaced
//   (src/company/confirm.ts). A brand-new document is saved in one call.
import { type Embedder } from "../ai/embedder";
import { passageText, PolicyFormatError, SLUG_SHAPE, splitPolicy } from "../ai/passages";
import { currentRole } from "../auth/membership";
import type { McpTenantContext } from "../auth/mcp-auth";
import { checkConfirmation, issueConfirmation } from "../company/confirm";
import { type TransactionalDatabase, withTenant } from "./tenant-db";

export const POLICY_ADMIN_ROLES: readonly string[] = ["owner", "admin"];

export class PolicyAdminError extends Error {
  constructor(
    readonly code: "forbidden" | "invalid" | "invalid_confirmation" | "conflict",
    message: string,
  ) {
    super(message);
    this.name = "PolicyAdminError";
  }
}

export type PolicyPending = { status: "confirmation_required"; confirmation: string; expiresAt: string; summary: string };
export type PolicySaved = { status: "saved"; document: string; title: string; version: number; rules: number; replaced: boolean };

export interface PolicyAdmin {
  addDocument(input: { document: string; title?: string; text: string; confirmation?: string }): Promise<PolicyPending | PolicySaved>;
}

/** Refuses anyone who is no longer a member, and anyone who is not an owner or admin. */
export function requirePolicyAdmin(db: D1Database, ctx: Pick<McpTenantContext, "orgId" | "userId">): () => Promise<void> {
  return async () => {
    const role = await currentRole(db, ctx.orgId, ctx.userId);
    if (!role) throw new PolicyAdminError("forbidden", "You are no longer a member of this company. Reconnect and choose a company you belong to.");
    if (!POLICY_ADMIN_ROLES.includes(role)) {
      throw new PolicyAdminError("forbidden", `Only an owner or admin of this company can add or replace policy documents. Your role here is ${role}.`);
    }
  };
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function createPolicyAdmin(deps: {
  db: TransactionalDatabase;
  orgId: string;
  userId: string;
  embedder: Embedder;
  authorize: () => Promise<void>;
  secret: string;
}): PolicyAdmin {
  const { db, orgId, userId, embedder, authorize, secret } = deps;

  const currentVersion = (slug: string) =>
    withTenant(
      db,
      orgId,
      async (q) => {
        const { rows } = await q<{ version: number; rules: number }>(
          `SELECT d.version, (SELECT count(*)::int FROM sales.policy_passages p WHERE p.org_id = d.org_id AND p.document_id = d.id) AS rules
             FROM sales.policy_documents d WHERE d.org_id = $1 AND d.slug = $2`,
          [orgId, slug],
        );
        return rows[0] ? { version: Number(rows[0].version), rules: Number(rows[0].rules) } : null;
      },
      { readOnly: true },
    );

  return {
    async addDocument({ document, title, text, confirmation }) {
      await authorize();
      if (!SLUG_SHAPE.test(document)) throw new PolicyAdminError("invalid", "The document name must be a short lowercase slug, such as discounts or credit-terms.");
      let parsed;
      try {
        parsed = splitPolicy(text, title);
      } catch (err) {
        if (err instanceof PolicyFormatError) throw new PolicyAdminError("invalid", err.message);
        throw err;
      }
      // A title given as an argument wins over the "# Title" line.
      const finalTitle = title?.trim() || parsed.title;

      const existing = await currentVersion(document);
      if (existing) {
        const scope = ["replace_policy_document", orgId, userId, document, await sha256(JSON.stringify([finalTitle, parsed.passages])), String(existing.version)] as const;
        if (!confirmation) {
          const { code, expiresAt } = await issueConfirmation(secret, scope);
          return {
            status: "confirmation_required",
            confirmation: code,
            expiresAt,
            summary: `Replace this company's "${document}" policy (version ${existing.version}, ${existing.rules} rule(s)) with "${finalTitle}", ${parsed.passages.length} rule(s). The old rules will no longer be found by search.`,
          };
        }
        if (!(await checkConfirmation(secret, scope, confirmation))) {
          throw new PolicyAdminError(
            "invalid_confirmation",
            "That confirmation code is wrong or has expired, or the document or its text changed since it was issued. Nothing was changed. Call again without a confirmation to get a new summary.",
          );
        }
      }

      // Embed before opening the transaction, so no connection waits on the model.
      const vectors = await embedder.embed(parsed.passages.map((p) => passageText(finalTitle, p.content)));
      const passages = parsed.passages.map((p, i) => ({ line: p.line, content: p.content, embedding: vectors[i] }));

      const version = await withTenant(db, orgId, async (q) => {
        // Someone else may have replaced it since the summary: refuse rather than overwrite unseen.
        const now = (await q<{ version: number }>("SELECT version FROM sales.policy_documents WHERE org_id = $1 AND slug = $2", [orgId, document])).rows[0];
        if ((now ? Number(now.version) : null) !== (existing ? existing.version : null)) {
          throw new PolicyAdminError("conflict", "This document was changed by someone else a moment ago. Nothing was changed. Call again without a confirmation to see the new summary.");
        }
        const { rows } = await q<{ version: number }>("SELECT sales.replace_policy_document($1, $2, $3, $4::jsonb) AS version", [
          document,
          finalTitle,
          embedder.model,
          JSON.stringify(passages),
        ]);
        return Number(rows[0]!.version);
      });
      return { status: "saved", document, title: finalTitle, version, rules: passages.length, replaced: existing !== null };
    },
  };
}
