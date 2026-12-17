// The company tools (README Prompt 5) end to end in the Worker: real access
// tokens from the local OAuth flow, real Better Auth organizations, members
// and invitations in D1, and the real invitation page. The tenants catalog
// and the settings store are in memory here (no Postgres in the worker
// tests); the real settings table, its row-level security and the KV cache
// are tested on PGlite in test/node/company-settings.test.ts.
//
// Company A: owner, admin and member (the admin and member join through
// invite_member and the invitation page). Company B: a separate owner.
import { createMcpHandler } from "@modelcontextprotocol/server";
import { createExecutionContext, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { TransactionalDatabase } from "../src/data/tenant-db";
import { type CompanySettings, type SettingsStore, SettingsNotSetUpError } from "../src/data/settings";
import { createWorker } from "../src/worker";
import type { CompanyPlaybook, PlaybookPatch, PlaybookStore } from "../src/data/playbook";
import type { SalesReader } from "../src/data/sales";
import { createServer, DRAFT_TOOLS, IMPORT_TOOLS, type McpRequestServices, SALES_WRITE_TOOLS } from "../src/mcp/server";
import { createAuth } from "../src/auth/auth";
import { tenantObjectName } from "../src/tenant";
import { ACTING_SESSION_TTL_MS, ACTING_SESSION_USER_AGENT, actingSession, CompanyError, createCompanyService } from "../src/company/service";
import { stubCatalog } from "./helpers/tenant-catalog-stub";
import { BASE, Browser, getCode, issueTokens, pkce, REDIRECT_URI, RESOURCE, token } from "./helpers/oauth-flow";

// ---- An in-memory settings store, per company, recording who built it ----
const settingsByOrg = new Map<string, CompanySettings>();
const storesBuilt: { orgId: string; cacheKey: string }[] = [];
function memorySettings(opts: { orgId: string; cacheKey: string }): SettingsStore {
  storesBuilt.push({ orgId: opts.orgId, cacheKey: opts.cacheKey });
  return {
    get: async () => settingsByOrg.get(opts.orgId) ?? null,
    async update(patch) {
      const current = settingsByOrg.get(opts.orgId);
      const given = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
      if (!current && Object.keys(given).length < 3) throw new SettingsNotSetUpError();
      const next = Object.freeze({ ...current, ...given, updatedAt: new Date().toISOString() }) as CompanySettings;
      settingsByOrg.set(opts.orgId, next);
      return next;
    },
  };
}

// No sales queries run in these tests; any that did would see no rows.
const noDatabase = (): TransactionalDatabase => ({ transaction: (fn) => fn(async () => ({ rows: [] })) });
const worker = createWorker({ tenantCatalog: () => stubCatalog, openDatabase: noDatabase, settingsStore: memorySettings });

type ToolResult = { isError?: boolean; content: { type: string; text: string }[]; structuredContent?: Record<string, any> };

async function mcp(accessToken: string, body: unknown, path = "/mcp", headers: Record<string, string> = {}) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`${BASE}${path}`, {
      method: "POST",
      headers: { host: "localhost", "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${accessToken}`, ...headers },
      body: JSON.stringify(body),
    }),
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

async function tool(accessToken: string, name: string, args: Record<string, unknown> = {}, path?: string, headers?: Record<string, string>) {
  const res = await mcp(accessToken, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, path, headers);
  expect(res.status, name).toBe(200);
  const raw = await res.text();
  const json = res.headers.get("content-type")?.includes("text/event-stream")
    ? JSON.parse(raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join(""))
    : JSON.parse(raw);
  return json as { result?: ToolResult; error?: { code: number; message: string } };
}

/** Calls a tool and expects a normal (not error) result. */
async function ok(accessToken: string, name: string, args: Record<string, unknown> = {}) {
  const { result, error } = await tool(accessToken, name, args);
  expect(error, name).toBeUndefined();
  expect(result?.isError, `${name}: ${result?.content[0]?.text}`).toBeFalsy();
  return result!;
}

/** Calls a tool and expects a refusal with this error code. */
async function refused(accessToken: string, name: string, args: Record<string, unknown>, code: string) {
  const { result } = await tool(accessToken, name, args);
  expect(result?.isError, name).toBe(true);
  expect(result?.structuredContent?.error, `${name}: ${result?.content[0]?.text}`).toBe(code);
  return result!;
}

/** A tool that is not listed for this caller: the server answers that it does not exist. */
async function unlisted(accessToken: string, name: string, args: Record<string, unknown>) {
  const { result, error } = await tool(accessToken, name, args);
  expect(result, name).toBeUndefined();
  expect(error, name).toEqual({ code: -32602, message: `Tool ${name} not found` });
}

async function listedTools(accessToken: string) {
  const res = await mcp(accessToken, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
  expect(res.status).toBe(200);
  const raw = await res.text();
  const json = res.headers.get("content-type")?.includes("text/event-stream")
    ? JSON.parse(raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join(""))
    : JSON.parse(raw);
  return (json.result.tools as { name: string }[]).map((t) => t.name).sort();
}

/** The company service as the Worker builds it for this person in company A, bypassing the tool list. */
function serviceFor(person: Person, role: "owner" | "admin" | "member") {
  return createCompanyService({
    ctx: Object.freeze({ userId: person.userId, orgId: orgA, role, tier: "shared" as const, clientId, requestId: crypto.randomUUID() }),
    db: env.AUTH_DB,
    auth: createAuth(env),
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL,
    settings: memorySettings({ orgId: orgA, cacheKey: `org:${orgA}:settings` }),
  });
}

/** Both steps of a confirmed change. */
async function confirmed(accessToken: string, name: string, args: Record<string, unknown>) {
  const first = await ok(accessToken, name, args);
  expect(first.structuredContent!.status).toBe("confirmation_required");
  return ok(accessToken, name, { ...args, confirmation: first.structuredContent!.confirmation });
}

async function tokensFor(browser: Browser, clientId: string, orgId: string) {
  const { verifier, challenge } = await pkce();
  const code = await getCode(browser, clientId, challenge, orgId);
  const issued = await token({ grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, client_id: clientId, code_verifier: verifier, resource: RESOURCE });
  expect(issued.status).toBe(200);
  return { access: issued.body.access_token!, refresh: issued.body.refresh_token! };
}

const count = async (sql: string, ...params: unknown[]) => (await env.AUTH_DB.prepare(sql).bind(...params).first<{ n: number }>())!.n;

type Person = { email: string; userId: string; browser: Browser; access: string; refresh?: string };
let clientId: string;
let orgA: string;
let orgB: string;
let ownerA: Person;
let adminA: Person;
let memberA: Person;
let ownerB: Person;

/** The owner invites someone; they sign up, open the link, accept, then connect an app to company A. */
async function join(inviter: Person, email: string, role: "member" | "admin"): Promise<Person> {
  const done = await confirmed(inviter.access, "invite_member", { email, role });
  expect(done.structuredContent).toMatchObject({ status: "invited", email, role });
  const link = new URL(done.structuredContent!.acceptUrl as string);
  expect(link.origin + link.pathname).toBe(`${BASE}/accept-invitation`);

  const browser = new Browser(email);
  const userId = await browser.signUp();
  const page = await browser.fetch(link.pathname + link.search);
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).toContain("Join Company A");
  expect(html).toContain(`as <strong>${role}</strong>`);
  const accepted = await browser.fetch("/accept-invitation", { form: { invite: link.searchParams.get("invite")! } });
  expect([302, 303]).toContain(accepted.status);
  expect(accepted.headers.get("location")).toBe(`/account?joined=${encodeURIComponent(orgA)}`);
  const account = await browser.fetch("/account?joined=" + encodeURIComponent(orgA));
  expect(await account.text()).toContain(`You joined <strong>Company A</strong> as ${role}.`);
  return { email, userId, browser, ...(await tokensFor(browser, clientId, orgA)) };
}

const currentMemberRole = async (userId: string) =>
  (await env.AUTH_DB.prepare('select "role" from "member" where "organizationId" = ? and "userId" = ?').bind(orgA, userId).first<{ role: string }>())?.role ?? null;

beforeAll(async () => {
  const a = await issueTokens();
  clientId = a.clientId;
  orgA = a.orgId;
  await env.AUTH_DB.prepare('update "organization" set "name" = ? where "id" = ?').bind("Company A", orgA).run();
  ownerA = { email: a.browser.email, userId: a.userId, browser: a.browser, access: a.access };
  const b = await issueTokens();
  orgB = b.orgId;
  await env.AUTH_DB.prepare('update "organization" set "name" = ? where "id" = ?').bind("Company B", orgB).run();
  ownerB = { email: b.browser.email, userId: b.userId, browser: b.browser, access: b.access };
  adminA = await join(ownerA, `admin-${crypto.randomUUID().slice(0, 8)}@example.test`, "admin");
  memberA = await join(ownerA, `member-${crypto.randomUUID().slice(0, 8)}@example.test`, "member");
});

// The same few people make far more than 20 changes a minute across this file,
// so each test starts with a fresh write limit (Step 11). The limit stays on
// inside every test; it is tested itself in test/draft-tools.test.ts.
beforeEach(async () => {
  for (const [orgId, person] of [[orgA, ownerA], [orgA, adminA], [orgB, ownerB]] as const) {
    const object = env.USER_STATE.get(env.USER_STATE.idFromName(tenantObjectName({ orgId, userId: person.userId })));
    await runInDurableObject(object, (_o, state) => state.storage.deleteAll());
  }
});

describe("list_my_companies", () => {
  it("lists only the caller's own companies, marks this connection's company and says how to switch", async () => {
    // The member also owns a company of their own.
    const own = await memberA.browser.createCompany("Member's Own Co");
    const r = await ok(memberA.access, "list_my_companies");
    const companies = r.structuredContent!.companies as { companyId: string; name: string; role: string; current: boolean }[];
    expect(companies.map((c) => c.companyId).sort()).toEqual([orgA, own].sort());
    expect(companies.find((c) => c.current)).toMatchObject({ companyId: orgA, role: "member" });
    expect(companies.filter((c) => c.current)).toHaveLength(1);
    expect(r.content[0]!.text).toMatch(/reconnect/i);
    expect(JSON.stringify(r)).not.toContain(orgB);
  });
});

describe("company settings", () => {
  it("refuses a member, and lets an admin and an owner change them, in their own company only", async () => {
    // A member is not offered the tool, and a direct call is refused as unknown.
    expect(await listedTools(memberA.access)).not.toContain("update_company_settings");
    await unlisted(memberA.access, "update_company_settings", { currency: "EUR" });
    // The service refuses a member too, by the role in D1, with a clear reason.
    const r = await serviceFor(memberA, "member").updateSettings({ currency: "EUR" }).then(
      () => null,
      (e) => e,
    );
    expect(r).toMatchObject({ code: "forbidden", detail: { role: "member", required: ["owner", "admin"] } });
    expect(r.message).toMatch(/owner or admin/);
    expect(settingsByOrg.has(orgA)).toBe(false);

    // The first time, all three are needed (no shared defaults).
    await refused(adminA.access, "update_company_settings", { currency: "EUR" }, "not_set_up");
    const set = await ok(adminA.access, "update_company_settings", { currency: "pkr", fiscal_year_start_month: 7, sales_threshold: "25000.50" });
    expect(set.structuredContent!.settings).toMatchObject({ currency: "PKR", fiscalYearStartMonth: 7, salesThresholdCents: 2500050 });
    const changed = await ok(ownerA.access, "update_company_settings", { sales_threshold: "30000" });
    expect(changed.structuredContent!.settings).toMatchObject({ currency: "PKR", fiscalYearStartMonth: 7, salesThresholdCents: 3000000 });

    // Any member of A reads A's settings; B has none of its own yet.
    const read = await ok(memberA.access, "get_company_settings");
    expect(read.structuredContent!.settings).toMatchObject({ currency: "PKR", salesThresholdCents: 3000000 });
    const other = await ok(ownerB.access, "get_company_settings");
    expect(other.structuredContent!.settings).toBeNull();
    expect(other.content[0]!.text).toMatch(/no settings yet/);
    expect(settingsByOrg.has(orgB)).toBe(false);

    // Every store was built for the token's own company, with its own cache key.
    for (const s of storesBuilt) expect(s.cacheKey).toBe(`org:${s.orgId}:settings`);
    expect(new Set(storesBuilt.map((s) => s.orgId))).toEqual(new Set([orgA, orgB]));
  });

  it("refuses an argument that names a company, a user or another field", async () => {
    for (const args of [
      { currency: "USD", orgId: orgB },
      { currency: "USD", org_id: orgB },
      { currency: "USD", company: orgB },
      { currency: "USD", userId: ownerB.userId },
    ]) {
      const { result } = await tool(ownerA.access, "update_company_settings", args);
      expect(result?.isError, JSON.stringify(args)).toBe(true);
    }
    const { result } = await tool(ownerA.access, "get_company_settings", { organizationId: orgB });
    expect(result?.isError).toBe(true);
    expect(settingsByOrg.has(orgB)).toBe(false);
  });

  it("ignores company hints in headers and the query string", async () => {
    const { result } = await tool(memberA.access, "get_company_settings", {}, `/mcp?orgId=${orgB}&tenant=${orgB}`, { "x-org-id": orgB, "x-tenant": orgB });
    expect(result?.structuredContent?.settings).toMatchObject({ currency: "PKR" });
  });

  it("rejects malformed values", async () => {
    for (const args of [{ currency: "EURO" }, { fiscal_year_start_month: 13 }, { sales_threshold: "-1" }, { sales_threshold: "1.234" }, {}]) {
      const { result } = await tool(ownerA.access, "update_company_settings", args);
      expect(result?.isError, JSON.stringify(args)).toBe(true);
    }
  });
});

describe("company-changing tools by role", () => {
  const manage = ["invite_member", "remove_member", "update_company_playbook", "update_company_settings"];
  it("lists the tools that change the company to the owner and the admin, and not to the member", async () => {
    for (const person of [ownerA, adminA]) expect(await listedTools(person.access), person.email).toEqual(expect.arrayContaining(manage));
    const memberTools = await listedTools(memberA.access);
    for (const name of manage) expect(memberTools).not.toContain(name);
    // Everything else is the same list for all three, apart from the sales
    // create tools (sales-write-tools.test.ts) and Step 08's
    // add_policy_document (test/node/policy-admin.test.ts), which are also
    // for owners and admins only.
    // Step 12's import tools are for owners and admins only too.
    const managerOnly = [...manage, ...SALES_WRITE_TOOLS, ...IMPORT_TOOLS, "submit_draft", "add_policy_document"];
    for (const person of [ownerA, adminA]) expect(await listedTools(person.access), person.email).toEqual(expect.arrayContaining([...IMPORT_TOOLS]));
    for (const name of IMPORT_TOOLS) expect(memberTools).not.toContain(name);
    // Step 11: everyone can build a draft order; only owners and admins can submit one.
    expect(memberTools).toEqual(expect.arrayContaining([...DRAFT_TOOLS]));
    expect(memberTools).not.toContain("submit_draft");
    for (const person of [ownerA, adminA]) expect(await listedTools(person.access), person.email).toContain("submit_draft");
    for (const person of [ownerA, adminA]) expect(await listedTools(person.access), person.email).toContain("add_policy_document");
    expect(memberTools).not.toContain("add_policy_document");
    // The Step 08 search tools reach the Worker's real wiring, for everyone.
    expect(memberTools).toEqual(expect.arrayContaining(["search_sales_policy", "find_products"]));
    const others = (await listedTools(ownerA.access)).filter((t) => !managerOnly.includes(t));
    for (const name of SALES_WRITE_TOOLS) expect(memberTools).not.toContain(name);
    expect(memberTools).toEqual(others);
    expect((await listedTools(adminA.access)).filter((t) => !managerOnly.includes(t))).toEqual(others);
    // The read-only settings tool stays listed to everyone.
    expect(memberTools).toContain("get_company_settings");
  });

  it("follows a role change on the next tools/list, with the same token", async () => {
    const person = await join(ownerA, `rolechange-${crypto.randomUUID().slice(0, 8)}@example.test`, "member");
    const setRole = (role: string) => env.AUTH_DB.prepare('update "member" set "role" = ? where "userId" = ? and "organizationId" = ?').bind(role, person.userId, orgA).run();
    expect(await listedTools(person.access)).not.toContain("update_company_settings");
    await setRole("admin");
    expect(await listedTools(person.access)).toEqual(expect.arrayContaining(manage));
    await setRole("member");
    const back = await listedTools(person.access);
    for (const name of manage) expect(back).not.toContain(name);
  });

  it("lets the owner and the admin invite and remove, end to end", async () => {
    for (const manager of [ownerA, adminA]) {
      const person = await join(manager, `by-${manager === ownerA ? "owner" : "admin"}-${crypto.randomUUID().slice(0, 8)}@example.test`, "member");
      expect(await currentMemberRole(person.userId)).toBe("member");
      const removed = await confirmed(manager.access, "remove_member", { email: person.email });
      expect(removed.structuredContent).toMatchObject({ status: "removed", email: person.email });
      expect(await currentMemberRole(person.userId)).toBeNull();
    }
  });

  it("refuses a member's direct calls, even with a made-up confirmation, and changes nothing", async () => {
    const settingsBefore = JSON.stringify(settingsByOrg.get(orgA) ?? null);
    for (const args of [{ currency: "EUR" }, { currency: "EUR", fiscal_year_start_month: 1, sales_threshold: "1" }]) await unlisted(memberA.access, "update_company_settings", args);
    expect(JSON.stringify(settingsByOrg.get(orgA) ?? null)).toBe(settingsBefore);
    const invitations = await count('select count(*) as n from "invitation"');
    const members = await count('select count(*) as n from "member" where "organizationId" = ?', orgA);
    for (const args of [{ email: "direct@example.test" }, { email: "direct@example.test", role: "admin" }, { email: "direct@example.test", confirmation: "0000000000.code" }]) {
      await unlisted(memberA.access, "invite_member", args);
    }
    for (const args of [{ email: adminA.email }, { email: ownerA.email, confirmation: "0000000000.code" }]) await unlisted(memberA.access, "remove_member", args);
    expect(await count('select count(*) as n from "invitation"')).toBe(invitations);
    expect(await count('select count(*) as n from "member" where "organizationId" = ?', orgA)).toBe(members);
  });

  it("keeps the service's own role check: a member is refused even if the tool were reached", async () => {
    const svc = serviceFor(memberA, "member");
    await expect(svc.inviteMember({ email: "direct@example.test", role: "member" })).rejects.toMatchObject({ code: "forbidden" });
    await expect(svc.removeMember({ email: adminA.email })).rejects.toMatchObject({ code: "forbidden" });
    await expect(svc.updateSettings({ currency: "EUR" })).rejects.toMatchObject({ code: "forbidden" });
    // A context claiming "admin" is not trusted either: the role is read again from D1.
    await expect(serviceFor(memberA, "admin").inviteMember({ email: "direct@example.test", role: "member" })).rejects.toMatchObject({ code: "forbidden" });
    await expect(serviceFor(memberA, "admin").updateSettings({ currency: "EUR" })).rejects.toMatchObject({ code: "forbidden" });
  });
});

describe("invite_member", () => {
  it("refuses a member: the tool is not listed, and the service refuses too", async () => {
    const before = await count('select count(*) as n from "invitation"');
    await unlisted(memberA.access, "invite_member", { email: "someone@example.test" });
    await unlisted(memberA.access, "invite_member", { email: "someone@example.test", confirmation: "0000000000.code" });
    await expect(serviceFor(memberA, "member").inviteMember({ email: "someone@example.test", role: "member" })).rejects.toMatchObject({ code: "forbidden" });
    expect(await count('select count(*) as n from "invitation"')).toBe(before);
  });

  it("changes nothing until confirmed, and binds the code to the caller, the company and the request", async () => {
    const email = `invitee-${crypto.randomUUID().slice(0, 8)}@example.test`;
    const pendingInvites = () => count('select count(*) as n from "invitation" where lower("email") = ?', email);
    const first = await ok(adminA.access, "invite_member", { email, role: "member" });
    expect(first.structuredContent).toMatchObject({ status: "confirmation_required" });
    expect(first.content[0]!.text).toMatch(/Nothing has changed yet/);
    expect(await pendingInvites()).toBe(0);
    const code = first.structuredContent!.confirmation as string;

    // The same code for another role, another email, another person or another company: refused.
    await refused(adminA.access, "invite_member", { email, role: "admin", confirmation: code }, "invalid_confirmation");
    await refused(adminA.access, "invite_member", { email: `x${email}`, role: "member", confirmation: code }, "invalid_confirmation");
    await refused(ownerA.access, "invite_member", { email, role: "member", confirmation: code }, "invalid_confirmation");
    await refused(ownerB.access, "invite_member", { email, role: "member", confirmation: code }, "invalid_confirmation");
    await refused(adminA.access, "invite_member", { email, role: "member", confirmation: "1999999999.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }, "invalid_confirmation");
    expect(await pendingInvites()).toBe(0);

    const done = await ok(adminA.access, "invite_member", { email, role: "member", confirmation: code });
    expect(done.structuredContent).toMatchObject({ status: "invited", email, role: "member" });
    expect(await count('select count(*) as n from "invitation" where lower("email") = ? and "organizationId" = ?', email, orgA)).toBe(1);
    // The short-lived session used for Better Auth's API is gone.
    expect(await count('select count(*) as n from "session" where "userAgent" = ?', "stockroom-mcp-company-tool")).toBe(0);
  });

  it("invites into the token's company only, and refuses an argument that names another", async () => {
    const email = `b-invitee-${crypto.randomUUID().slice(0, 8)}@example.test`;
    await confirmed(ownerB.access, "invite_member", { email });
    expect(await count('select count(*) as n from "invitation" where lower("email") = ? and "organizationId" = ?', email, orgB)).toBe(1);
    expect(await count('select count(*) as n from "invitation" where lower("email") = ? and "organizationId" = ?', email, orgA)).toBe(0);
    for (const extra of [{ organizationId: orgA }, { orgId: orgA }, { company: orgA }]) {
      const { result } = await tool(ownerB.access, "invite_member", { email: `y${email}`, ...extra });
      expect(result?.isError, JSON.stringify(extra)).toBe(true);
    }
    // Owners are never invited by a tool.
    const { result } = await tool(ownerA.access, "invite_member", { email: `z${email}`, role: "owner" });
    expect(result?.isError).toBe(true);
  });

  it("says when the person is already a member", async () => {
    await refused(ownerA.access, "invite_member", { email: memberA.email }, "conflict");
  });

  it("only lets the invited email accept, and only with the link", async () => {
    const email = `only-${crypto.randomUUID().slice(0, 8)}@example.test`;
    const done = await confirmed(ownerA.access, "invite_member", { email });
    const link = new URL(done.structuredContent!.acceptUrl as string);
    const invite = link.searchParams.get("invite")!;
    // Signed out: no company name is shown.
    const anon = await new Browser("nobody@example.test").fetch(link.pathname + link.search);
    expect(await anon.text()).not.toContain("Company A");
    // Signed in as someone else: refused, and they do not join.
    const intruder = new Browser(`intruder-${crypto.randomUUID().slice(0, 8)}@example.test`);
    const intruderId = await intruder.signUp();
    expect((await intruder.fetch(link.pathname + link.search)).status).toBe(400);
    expect((await intruder.fetch("/accept-invitation", { form: { invite } })).status).toBe(400);
    expect(await count('select count(*) as n from "member" where "userId" = ?', intruderId)).toBe(0);
    // A form posted from another site is refused.
    const invited = new Browser(email);
    await invited.signUp();
    const crossSite = await invited.fetch("/accept-invitation", { form: { invite }, headers: { origin: "https://evil.example.test" } });
    expect(crossSite.status).toBe(403);
  });
});

describe("the invitation link: sign in or sign up, then accept", () => {
  const PASSWORD = "local-test-password-123";
  const fresh = (tag: string) => `${tag}-${crypto.randomUUID().slice(0, 8)}@example.test`;
  const companies = () => count('select count(*) as n from "organization"');
  /** The owner of company A invites `email`; returns the link's path and its signed value. */
  async function inviteLink(email: string) {
    const done = await confirmed(ownerA.access, "invite_member", { email, role: "member" });
    const link = new URL(done.structuredContent!.acceptUrl as string);
    // The link carries only the signed invitation: no company, no email.
    expect([...link.searchParams.keys()]).toEqual(["invite"]);
    expect(link.search).not.toContain(orgA);
    expect(decodeURIComponent(link.search)).not.toContain(email);
    return { path: link.pathname + link.search, invite: link.searchParams.get("invite")! };
  }
  const location = (res: Response) => res.headers.get("location");

  it("a new invitee signs up from the link, comes back to it, accepts, and connects to that company without creating one", async () => {
    const email = fresh("newcomer");
    const { path, invite } = await inviteLink(email);
    const before = await companies();
    const browser = new Browser(email);

    // Signed out, the link offers sign-in and sign-up that lead back to it, and no company creation.
    const landing = await browser.fetch(path);
    expect(landing.status).toBe(200);
    const landingHtml = await landing.text();
    expect(landingHtml).toContain(`href="/sign-up?invite=${encodeURIComponent(invite)}"`);
    expect(landingHtml).toContain(`href="/sign-in?invite=${encodeURIComponent(invite)}"`);
    expect(landingHtml).not.toContain("/create-company");

    const form = await browser.fetch(`/sign-up?invite=${encodeURIComponent(invite)}`);
    const formHtml = await form.text();
    expect(formHtml).toContain(`name="invite" value="${invite}"`);
    expect(formHtml).not.toContain("Next you will create your company");

    // Another email than the invited one is refused before any account is made.
    const other = fresh("someone-else");
    const wrong = await browser.fetch("/sign-up", { form: { name: "New", email: other, password: PASSWORD, invite, oauth_query: "" } });
    expect(wrong.status).toBe(400);
    expect(await wrong.text()).toContain("Use the email address this invitation was sent to.");
    expect(await count('select count(*) as n from "user" where "email" = ?', other)).toBe(0);

    // The invited email (in any letter case) signs up and goes straight back to the invitation.
    const signedUp = await browser.fetch("/sign-up", { form: { name: "New", email: email.toUpperCase(), password: PASSWORD, invite, oauth_query: "" } });
    expect(signedUp.status).toBe(303);
    expect(location(signedUp)).toBe(`/accept-invitation?invite=${encodeURIComponent(invite)}`);
    const offer = await browser.fetch(location(signedUp)!);
    expect(offer.status).toBe(200);
    expect(await offer.text()).toContain("Join Company A");

    const accepted = await browser.fetch("/accept-invitation", { form: { invite } });
    expect(accepted.status).toBe(303);
    expect(location(accepted)).toBe(`/account?joined=${encodeURIComponent(orgA)}`);

    // Joined company A as a member, owns nothing, and no company was created.
    const userId = (await env.AUTH_DB.prepare('select "id" from "user" where lower("email") = ?').bind(email).first<{ id: string }>())!.id;
    const rows = (await env.AUTH_DB.prepare('select "organizationId", "role" from "member" where "userId" = ?').bind(userId).all<{ organizationId: string; role: string }>()).results;
    expect(rows).toEqual([{ organizationId: orgA, role: "member" }]);
    expect(await companies()).toBe(before);

    // Connecting an app offers company A, and the token works there.
    const { access } = await tokensFor(browser, clientId, orgA);
    const mine = await ok(access, "list_my_companies");
    expect(JSON.stringify(mine.structuredContent)).toContain(orgA);
    expect(await companies()).toBe(before);
  });

  it("someone with an account signs in from the link, comes back to it, accepts, and connects without creating a company", async () => {
    const email = fresh("existing");
    const browser = new Browser(email);
    await browser.signUp();
    await browser.fetch("/sign-out", { form: {} });
    const { path, invite } = await inviteLink(email);
    const before = await companies();

    const landing = await browser.fetch(path);
    expect(await landing.text()).toContain(`href="/sign-in?invite=${encodeURIComponent(invite)}"`);
    const form = await browser.fetch(`/sign-in?invite=${encodeURIComponent(invite)}`);
    const formHtml = await form.text();
    expect(formHtml).toContain(`name="invite" value="${invite}"`);
    expect(formHtml).toContain(`href="/sign-up?invite=${encodeURIComponent(invite)}"`);

    const signedIn = await browser.fetch("/sign-in", { form: { email, password: PASSWORD, invite, oauth_query: "" } });
    expect(signedIn.status).toBe(303);
    expect(location(signedIn)).toBe(`/accept-invitation?invite=${encodeURIComponent(invite)}`);
    expect(await (await browser.fetch(location(signedIn)!)).text()).toContain("Join Company A");

    const accepted = await browser.fetch("/accept-invitation", { form: { invite } });
    expect(location(accepted)).toBe(`/account?joined=${encodeURIComponent(orgA)}`);
    const account = await (await browser.fetch(location(accepted)!)).text();
    expect(account).toContain("You joined <strong>Company A</strong> as member.");
    expect(await companies()).toBe(before);

    const { access } = await tokensFor(browser, clientId, orgA);
    expect(JSON.stringify((await ok(access, "list_my_companies")).structuredContent)).toContain(orgA);
    expect(await companies()).toBe(before);
  });

  it("refuses a link whose signature is missing, altered or moved to another invitation, and the old unsigned form", async () => {
    const email = fresh("tamper");
    const { invite } = await inviteLink(email);
    const second = await inviteLink(fresh("tamper-2"));
    const [id, sig] = invite.split(".");
    const [otherId] = second.invite.split(".");
    const browser = new Browser(email);
    await browser.signUp();
    // Change the first character: every bit of it is part of the signature.
    const flipped = (sig!.startsWith("A") ? "B" : "A") + sig!.slice(1);
    for (const bad of [id!, `${id}.${flipped}`, `${otherId}.${sig}`, `${id}.`]) {
      expect((await browser.fetch(`/accept-invitation?invite=${encodeURIComponent(bad)}`)).status, bad).toBe(400);
      expect((await browser.fetch("/accept-invitation", { form: { invite: bad } })).status, bad).toBe(400);
    }
    expect((await browser.fetch(`/accept-invitation?id=${encodeURIComponent(id!)}`)).status).toBe(400);
    expect(await count('select count(*) as n from "member" where "organizationId" = ? and "userId" = (select "id" from "user" where "email" = ?)', orgA, email)).toBe(0);

    // An altered value on sign-in is ignored: it leads to the account page, not to an invitation.
    await browser.fetch("/sign-out", { form: {} });
    const signedIn = await browser.fetch("/sign-in", { form: { email, password: PASSWORD, invite: `${otherId}.${sig}`, oauth_query: "" } });
    expect(location(signedIn)).toBe("/account");
  });

  it("signed in with another account, offers to sign out and come back to the invitation", async () => {
    const email = fresh("right");
    const { path, invite } = await inviteLink(email);
    const wrongPerson = new Browser(fresh("wrong"));
    const wrongId = await wrongPerson.signUp();
    const res = await wrongPerson.fetch(path);
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).not.toContain("Company A");
    expect(html).toContain('action="/sign-out"');
    const out = await wrongPerson.fetch("/sign-out", { form: { invite } });
    expect(location(out)).toBe(`/sign-in?invite=${encodeURIComponent(invite)}`);
    expect(await count('select count(*) as n from "member" where "userId" = ?', wrongId)).toBe(0);
  });
});

describe("remove_member", () => {
  it("refuses a member, an admin removing an owner, removing yourself, and another company's member", async () => {
    await unlisted(memberA.access, "remove_member", { email: adminA.email });
    await expect(serviceFor(memberA, "member").removeMember({ email: adminA.email })).rejects.toMatchObject({ code: "forbidden" });
    await refused(adminA.access, "remove_member", { email: ownerA.email }, "forbidden");
    await refused(adminA.access, "remove_member", { email: adminA.email }, "forbidden");
    // B's owner is not in A: the same reply as an email that exists nowhere.
    const other = await refused(ownerA.access, "remove_member", { email: ownerB.email }, "not_found");
    const nowhere = await refused(ownerA.access, "remove_member", { email: "nobody-at-all@example.test" }, "not_found");
    expect(other.content[0]!.text).toBe(nowhere.content[0]!.text);
    // And B's owner cannot reach A's member.
    await refused(ownerB.access, "remove_member", { email: memberA.email }, "not_found");
  });

  it("removes after confirmation; the removed member loses access on the next call and their app grants are revoked", async () => {
    const victim = await join(ownerA, `leaving-${crypto.randomUUID().slice(0, 8)}@example.test`, "member");
    await ok(victim.access, "get_company_settings");
    const grants = () => count('select count(*) as n from "oauthRefreshToken" where "userId" = ? and "referenceId" = ?', victim.userId, orgA);
    expect(await grants()).toBeGreaterThan(0);

    const first = await ok(adminA.access, "remove_member", { email: victim.email });
    expect(first.structuredContent).toMatchObject({ status: "confirmation_required" });
    expect(await count('select count(*) as n from "member" where "userId" = ? and "organizationId" = ?', victim.userId, orgA)).toBe(1);
    const done = await ok(adminA.access, "remove_member", { email: victim.email, confirmation: first.structuredContent!.confirmation });
    expect(done.structuredContent).toMatchObject({ status: "removed", email: victim.email, role: "member" });

    expect(await count('select count(*) as n from "member" where "userId" = ? and "organizationId" = ?', victim.userId, orgA)).toBe(0);
    expect(await grants()).toBe(0);
    expect(await count('select count(*) as n from "oauthConsent" where "userId" = ? and "referenceId" = ?', victim.userId, orgA)).toBe(0);
    expect(await count('select count(*) as n from "session" where "userAgent" = ?', "stockroom-mcp-company-tool")).toBe(0);
    // Their still-unexpired access token: refused on the next call.
    const res = await mcp(victim.access, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_company_settings", arguments: {} } });
    expect(res.status).toBe(401);
  });
});

describe("a demoted admin", () => {
  it("loses settings and member changes on the next call, with the same token", async () => {
    const demoted = await join(ownerA, `demoted-${crypto.randomUUID().slice(0, 8)}@example.test`, "admin");
    await ok(demoted.access, "update_company_settings", { fiscal_year_start_month: 4 });
    await env.AUTH_DB.prepare('update "member" set "role" = ? where "userId" = ? and "organizationId" = ?').bind("member", demoted.userId, orgA).run();
    // On the next request the tools that change the company are no longer listed.
    const after = await listedTools(demoted.access);
    for (const name of ["update_company_settings", "invite_member", "remove_member"]) expect(after).not.toContain(name);
    expect(after).toContain("get_company_settings");
    await unlisted(demoted.access, "update_company_settings", { fiscal_year_start_month: 5 });
    await unlisted(demoted.access, "invite_member", { email: "late@example.test" });
    await unlisted(demoted.access, "remove_member", { email: memberA.email });
    expect(settingsByOrg.get(orgA)?.fiscalYearStartMonth).toBe(4);
    // Reading is still allowed for a member.
    await ok(demoted.access, "get_company_settings");
  });

  it("is refused even when the demotion lands during a request that started as admin", async () => {
    const demoted = await join(ownerA, `mid-${crypto.randomUUID().slice(0, 8)}@example.test`, "admin");
    // The context as it was built at the start of the request: role admin.
    const staleCtx = Object.freeze({ userId: demoted.userId, orgId: orgA, role: "admin" as const, tier: "shared" as const, clientId, requestId: crypto.randomUUID() });
    const service = createCompanyService({
      ctx: staleCtx,
      db: env.AUTH_DB,
      auth: createAuth(env),
      secret: env.BETTER_AUTH_SECRET,
      baseURL: env.BETTER_AUTH_URL,
      settings: memorySettings({ orgId: orgA, cacheKey: `org:${orgA}:settings` }),
    });
    await env.AUTH_DB.prepare('update "member" set "role" = ? where "userId" = ? and "organizationId" = ?').bind("member", demoted.userId, orgA).run();
    for (const attempt of [
      () => service.updateSettings({ fiscalYearStartMonth: 9 }),
      () => service.inviteMember({ email: "mid@example.test", role: "member" }),
      () => service.removeMember({ email: memberA.email }),
    ]) {
      await expect(attempt()).rejects.toSatisfy((e) => e instanceof CompanyError && e.code === "forbidden");
    }
    expect(settingsByOrg.get(orgA)?.fiscalYearStartMonth).not.toBe(9);
  });

  it("can't change the company playbook when the demotion lands after the request's context was built", async () => {
    const demoted = await join(ownerA, `playbook-${crypto.randomUUID().slice(0, 8)}@example.test`, "admin");
    const writes: { patch: PlaybookPatch; userId: string }[] = [];
    const playbook: PlaybookStore = {
      get: async () => null,
      async update(patch, userId): Promise<CompanyPlaybook> {
        writes.push({ patch, userId });
        return { monthlyRevenueTargetCents: null, productTerms: [], signOffSteps: [], version: 1, updatedAt: "2026-12-12T00:00:00.000Z", ...patch };
      },
    };
    // The context as it was built at the start of the request: role admin. The
    // tool is therefore listed, and only the service's own D1 check can refuse.
    const tenant = Object.freeze({ userId: demoted.userId, orgId: orgA, role: "admin" as const, tier: "shared" as const, clientId, requestId: crypto.randomUUID() });
    const company = createCompanyService({
      ctx: tenant,
      db: env.AUTH_DB,
      auth: createAuth(env),
      secret: env.BETTER_AUTH_SECRET,
      baseURL: env.BETTER_AUTH_URL,
      settings: memorySettings({ orgId: orgA, cacheKey: `org:${orgA}:settings` }),
      playbook,
    });
    const sales = new Proxy({} as SalesReader, { get: () => () => Promise.reject(new Error("no sales reads here")) });
    const services: McpRequestServices = { tenant, sales, company };
    const handler = createMcpHandler(createServer);
    const update = async (target: string) => {
      const res = await handler.fetch(
        new Request(`${BASE}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "update_company_playbook", arguments: { monthly_revenue_target: target } } }),
        }),
        { authInfo: { token: "verified-elsewhere", clientId, scopes: ["openid"], extra: { ...services } } },
      );
      const raw = await res.text();
      const json = res.headers.get("content-type")?.includes("text/event-stream") ? raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("") : raw;
      return (JSON.parse(json) as { result?: ToolResult }).result;
    };
    // While still an admin in D1, the same call is saved: the recorder works.
    expect((await update("100"))?.isError).toBeFalsy();
    expect(writes).toEqual([{ patch: { monthlyRevenueTargetCents: 10_000 }, userId: demoted.userId }]);

    await env.AUTH_DB.prepare('update "member" set "role" = ? where "userId" = ? and "organizationId" = ?').bind("member", demoted.userId, orgA).run();
    const result = await update("200");
    expect(result?.isError).toBe(true);
    expect(result?.structuredContent?.error).toBe("forbidden");
    expect(writes).toHaveLength(1);
  });
});

// ---- Security fixes: the temporary session, owners, role changes, cleanup ----

const sessionRow = (id: string) =>
  env.AUTH_DB.prepare('select "expiresAt", "createdAt" from "session" where "id" = ?').bind(id).first<{ expiresAt: string | number; createdAt: string | number }>();
const ms = (v: string | number) => new Date(v).getTime();
const memberRole = async (userId: string) =>
  (await env.AUTH_DB.prepare('select "role" from "member" where "userId" = ? and "organizationId" = ?').bind(userId, orgA).first<{ role: string }>())?.role ?? null;
const setRole = (userId: string, role: string) =>
  env.AUTH_DB.prepare('update "member" set "role" = ? where "userId" = ? and "organizationId" = ?').bind(role, userId, orgA).run();
/** The id of the one temporary session that exists right now. */
const actingSessionId = async () =>
  (await env.AUTH_DB.prepare('select "id" from "session" where "userAgent" = ?').bind(ACTING_SESSION_USER_AGENT).all<{ id: string }>()).results.map((r) => r.id);

/** An auth instance whose deleteSession always fails (everything else is real). */
async function authWithFailingCleanup() {
  const auth = createAuth(env);
  const real = await auth.$context;
  const failing = {
    ...real,
    internalAdapter: { ...real.internalAdapter, deleteSession: async () => { throw new Error("cleanup failed: some-secret-looking-detail"); } },
  };
  return new Proxy(auth, { get: (t, k) => (k === "$context" ? Promise.resolve(failing) : Reflect.get(t, k)) }) as typeof auth;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the temporary session", () => {
  it("is stored with an expiry of at most 60 seconds, which Better Auth's session lookups never extend", async () => {
    const auth = createAuth(env);
    const before = Date.now();
    await actingSession(auth, ownerA.userId, async (headers) => {
      const [id] = await actingSessionId();
      const row = (await sessionRow(id!))!;
      expect(ms(row.expiresAt) - ms(row.createdAt)).toBeLessThanOrEqual(ACTING_SESSION_TTL_MS);
      expect(ms(row.expiresAt)).toBeLessThanOrEqual(before + ACTING_SESSION_TTL_MS + 1000);
      // The same lookups the organization routes make: no refresh, no extension.
      const s = await auth.api.getSession({ headers });
      expect(s?.user.id).toBe(ownerA.userId);
      await auth.api.listMembers({ headers, query: { organizationId: orgA } });
      await auth.api.getSession({ headers, query: { disableCookieCache: true } });
      expect(ms((await sessionRow(id!))!.expiresAt)).toBe(ms(row.expiresAt));
    });
    expect(await actingSessionId()).toEqual([]);
  });

  it("uses Better Auth's __Secure- cookie names when the Worker is served over https", async () => {
    const auth = createAuth({ ...env, BETTER_AUTH_URL: "https://stockroom.example.test" } as Env);
    await actingSession(auth, ownerA.userId, async (headers) => {
      const names = (headers.get("cookie") ?? "").split("; ").map((c) => c.slice(0, c.indexOf("=")));
      expect(names).toEqual(["__Secure-better-auth.session_token", "__Secure-better-auth.dont_remember"]);
      // Better Auth accepts them: the session is found and is not refreshed.
      const s = await auth.api.getSession({ headers });
      expect(s?.user.id).toBe(ownerA.userId);
      const [id] = await actingSessionId();
      const row = (await sessionRow(id!))!;
      expect(ms(row.expiresAt) - ms(row.createdAt)).toBeLessThanOrEqual(ACTING_SESSION_TTL_MS);
    });
    expect(await actingSessionId()).toEqual([]);
  });

  it("reports a completed change as done when its cleanup fails, and logs only safe fields", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const service = createCompanyService({
      ctx: Object.freeze({ userId: ownerA.userId, orgId: orgA, role: "owner" as const, tier: "shared" as const, clientId, requestId: crypto.randomUUID() }),
      db: env.AUTH_DB,
      auth: await authWithFailingCleanup(),
      secret: env.BETTER_AUTH_SECRET,
      baseURL: env.BETTER_AUTH_URL,
      settings: memorySettings({ orgId: orgA, cacheKey: `org:${orgA}:settings` }),
    });
    const email = `cleanup-${crypto.randomUUID().slice(0, 8)}@example.test`;
    const preview = await service.inviteMember({ email, role: "member" });
    expect(preview.status).toBe("confirmation_required");
    const done = await service.inviteMember({ email, role: "member", confirmation: (preview as { confirmation: string }).confirmation });
    expect(done.status).toBe("invited");
    expect(await count('select count(*) as n from "invitation" where lower("email") = ? and "organizationId" = ?', email, orgA)).toBe(1);

    const logged = errors.mock.calls.map((c) => String(c[0]));
    const line = logged.find((l) => l.includes("acting_session_cleanup_failed"))!;
    expect(JSON.parse(line)).toEqual({ event: "acting_session_cleanup_failed", sessionId: expect.any(String), expiresAt: expect.any(String), error: "Error" });
    expect(logged.join("\n")).not.toMatch(/some-secret-looking-detail|session_token|cookie/i);

    // The one row left behind is the exact session named in the log, and it
    // expires within 60 seconds. Tidy it up by that ID.
    const leftover = JSON.parse(line).sessionId as string;
    expect(await actingSessionId()).toEqual([leftover]);
    const row = (await sessionRow(leftover))!;
    expect(ms(row.expiresAt) - ms(row.createdAt)).toBeLessThanOrEqual(ACTING_SESSION_TTL_MS);
    await env.AUTH_DB.prepare('delete from "session" where "id" = ?').bind(leftover).run();
  });
});

describe("remove_member: owners and role changes", () => {
  it("never removes an owner through MCP, even when the owner asks", async () => {
    const coOwner = await join(ownerA, `co-owner-${crypto.randomUUID().slice(0, 8)}@example.test`, "admin");
    await setRole(coOwner.userId, "owner");
    const r = await refused(ownerA.access, "remove_member", { email: coOwner.email }, "forbidden");
    expect(r.content[0]!.text).toMatch(/Owners cannot be removed/);
    await refused(coOwner.access, "remove_member", { email: ownerA.email }, "forbidden");
    expect(await memberRole(coOwner.userId)).toBe("owner");
    expect(await memberRole(ownerA.userId)).toBe("owner");
  });

  it("refuses inside Better Auth too, on the member row it is about to delete", async () => {
    // Bypasses the tool's own checks: only the beforeRemoveMember guard is left.
    const target = await join(ownerA, `guarded-${crypto.randomUUID().slice(0, 8)}@example.test`, "admin");
    await setRole(target.userId, "owner");
    const memberId = (await env.AUTH_DB.prepare('select "id" from "member" where "userId" = ? and "organizationId" = ?').bind(target.userId, orgA).first<{ id: string }>())!.id;
    const auth = createAuth(env);
    const attempt = actingSession(auth, ownerA.userId, (headers) => auth.api.removeMember({ headers, body: { memberIdOrEmail: memberId, organizationId: orgA } }));
    await expect(attempt).rejects.toMatchObject({ body: { code: "OWNER_CANNOT_BE_REMOVED" } });
    expect(await memberRole(target.userId)).toBe("owner");
  });

  it("refuses the confirmation if the target became an owner after the summary", async () => {
    const target = await join(ownerA, `promoted-${crypto.randomUUID().slice(0, 8)}@example.test`, "member");
    const first = await ok(ownerA.access, "remove_member", { email: target.email });
    expect(first.content[0]!.text).toContain("(member)");
    await setRole(target.userId, "owner");
    await refused(ownerA.access, "remove_member", { email: target.email, confirmation: first.structuredContent!.confirmation }, "forbidden");
    expect(await memberRole(target.userId)).toBe("owner");
  });

  it("refuses the confirmation if the target's role changed in any other way", async () => {
    const target = await join(ownerA, `changed-${crypto.randomUUID().slice(0, 8)}@example.test`, "admin");
    const first = await ok(ownerA.access, "remove_member", { email: target.email });
    expect(first.content[0]!.text).toContain("(admin)");
    await setRole(target.userId, "member");
    const r = await refused(ownerA.access, "remove_member", { email: target.email, confirmation: first.structuredContent!.confirmation }, "invalid_confirmation");
    expect(r.content[0]!.text).toMatch(/role changed/);
    expect(await memberRole(target.userId)).toBe("member");
    // A fresh summary shows the new role and works.
    await confirmed(ownerA.access, "remove_member", { email: target.email });
    expect(await memberRole(target.userId)).toBeNull();
  });
});

describe("removal when grant cleanup fails", () => {
  it("still removes and reports it, and the removed person can neither refresh nor call /mcp", async () => {
    const victim = await join(ownerA, `stuck-${crypto.randomUUID().slice(0, 8)}@example.test`, "member");
    const grants = () => count('select count(*) as n from "oauthRefreshToken" where "userId" = ? and "referenceId" = ?', victim.userId, orgA);
    expect(await grants()).toBeGreaterThan(0);

    // An AUTH_DB whose batch fails only for the grant-cleanup deletes.
    const real = env.AUTH_DB;
    const cleanup = new WeakSet<object>();
    const flaky = new Proxy(real, {
      get(t, k) {
        if (k === "prepare") {
          return (sql: string) => {
            const stmt = t.prepare(sql);
            if (/^delete from "oauth/.test(sql)) {
              const bind = stmt.bind.bind(stmt);
              stmt.bind = (...args: unknown[]) => {
                const bound = bind(...args);
                cleanup.add(bound);
                return bound;
              };
            }
            return stmt;
          };
        }
        if (k === "batch") {
          return (stmts: D1PreparedStatement[]) => (stmts.some((s) => cleanup.has(s)) ? Promise.reject(new Error("D1 unavailable")) : t.batch(stmts));
        }
        const v = Reflect.get(t, k);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const flakyEnv = { ...env, AUTH_DB: flaky } as Env;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const call = async (args: Record<string, unknown>) => {
      const ctx = createExecutionContext();
      const res = await worker.fetch(
        new Request(`${BASE}/mcp`, {
          method: "POST",
          headers: { host: "localhost", "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${ownerA.access}` },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "remove_member", arguments: args } }),
        }),
        flakyEnv,
        ctx,
      );
      await waitOnExecutionContext(ctx);
      const raw = await res.text();
      return JSON.parse(raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("") || raw).result as ToolResult;
    };
    const first = await call({ email: victim.email });
    const done = await call({ email: victim.email, confirmation: first.structuredContent!.confirmation });
    expect(done.isError).toBeFalsy();
    expect(done.structuredContent).toMatchObject({ status: "removed", email: victim.email });
    expect(await memberRole(victim.userId)).toBeNull();
    // The cleanup really failed: the grants are still there, and the log says so safely.
    expect(await grants()).toBeGreaterThan(0);
    const line = errors.mock.calls.map((c) => String(c[0])).find((l) => l.includes("grant_cleanup_failed"))!;
    expect(JSON.parse(line)).toEqual({ event: "grant_cleanup_failed", orgId: orgA, error: "Error" });
    vi.restoreAllMocks();

    // The leftover refresh token cannot get a new access token...
    const refreshed = await token({ grant_type: "refresh_token", refresh_token: victim.refresh!, client_id: clientId, resource: RESOURCE });
    expect(refreshed.status).toBe(400);
    expect(refreshed.body.error).toBe("invalid_grant");
    // ...and the still-unexpired access token is refused at /mcp.
    const res = await mcp(victim.access, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_company_settings", arguments: {} } });
    expect(res.status).toBe(401);
  });
});

// ---- Owners through the browser API (Better Auth's own organization routes) ----

/** A company of its own with `owners` owners plus one admin and one member, all with browser sessions. */
async function companyWithOwners(owners: number) {
  const first = newPerson("first-owner");
  await first.signUp();
  const orgId = await first.createCompany("Owners Co");
  const people: { browser: Browser; userId: string; role: string }[] = [{ browser: first, userId: (await whoAmI(first))!, role: "owner" }];
  const auth = createAuth(env);
  for (const role of [...Array(owners - 1).fill("owner"), "admin", "member"] as string[]) {
    const b = newPerson(role);
    const userId = await b.signUp();
    // Server-only addMember (documented as server-only) is the quickest way to seed members.
    await auth.api.addMember({ body: { userId, role: role as "owner" | "admin" | "member", organizationId: orgId } });
    people.push({ browser: b, userId, role });
  }
  return { orgId, people };
}
const newPerson = (tag: string) => new Browser(`${tag}-${crypto.randomUUID().slice(0, 8)}@example.test`);
async function whoAmI(b: Browser) {
  const res = await b.fetch("/api/auth/get-session");
  return ((await res.json()) as { user?: { id: string } } | null)?.user?.id;
}
const memberIdOf = async (orgId: string, userId: string) =>
  (await env.AUTH_DB.prepare('select "id" from "member" where "userId" = ? and "organizationId" = ?').bind(userId, orgId).first<{ id: string }>())?.id ?? null;
const roleIn = async (orgId: string, userId: string) =>
  (await env.AUTH_DB.prepare('select "role" from "member" where "userId" = ? and "organizationId" = ?').bind(userId, orgId).first<{ role: string }>())?.role ?? null;
const browserRemove = (b: Browser, orgId: string, memberIdOrEmail: string) =>
  b.fetch("/api/auth/organization/remove-member", { json: { memberIdOrEmail, organizationId: orgId } });
const browserLeave = (b: Browser, orgId: string) => b.fetch("/api/auth/organization/leave", { json: { organizationId: orgId } });

describe("owners through the browser API", () => {
  it("refuses removing an owner, by member ID or by email, even by another owner", async () => {
    const { orgId, people } = await companyWithOwners(2);
    const [o1, o2] = people;
    const byId = await browserRemove(o1!.browser, orgId, (await memberIdOf(orgId, o2!.userId))!);
    expect(byId.status).toBe(403);
    expect(((await byId.json()) as { code?: string }).code).toBe("OWNER_CANNOT_BE_REMOVED");
    const byEmail = await browserRemove(o2!.browser, orgId, o1!.browser.email);
    expect(byEmail.status).toBe(403);
    expect(await roleIn(orgId, o1!.userId)).toBe("owner");
    expect(await roleIn(orgId, o2!.userId)).toBe("owner");
  });

  it("refuses an owner leaving, so leaving cannot empty a company of owners either", async () => {
    const { orgId, people } = await companyWithOwners(2);
    const res = await browserLeave(people[0]!.browser, orgId);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code?: string }).code).toBe("OWNER_CANNOT_LEAVE");
    expect(await roleIn(orgId, people[0]!.userId)).toBe("owner");
    // A non-owner can still leave.
    const member = people.find((p) => p.role === "member")!;
    expect((await browserLeave(member.browser, orgId)).status).toBe(200);
    expect(await roleIn(orgId, member.userId)).toBeNull();
  });

  it("cannot lose its last owners to concurrent removals and departures", async () => {
    const { orgId, people } = await companyWithOwners(3);
    const owners = people.filter((p) => p.role === "owner");
    const auth = createAuth(env);
    const ownerIds = await Promise.all(owners.map((o) => memberIdOf(orgId, o.userId)));
    const results = await Promise.all([
      // Every owner removes every other owner, through the browser API...
      ...owners.flatMap((o, i) => ownerIds.filter((_, j) => j !== i).map((id) => browserRemove(o.browser, orgId, id!).then((r) => r.status))),
      // ...every owner tries to leave...
      ...owners.map((o) => browserLeave(o.browser, orgId).then((r) => r.status)),
      // ...and through the MCP path (the temporary session), all at once.
      ...owners.flatMap((o, i) =>
        ownerIds
          .filter((_, j) => j !== i)
          .map((id) =>
            actingSession(auth, o.userId, (headers) => auth.api.removeMember({ headers, body: { memberIdOrEmail: id!, organizationId: orgId } })).then(
              () => 200,
              (e: { statusCode?: number }) => e.statusCode ?? 500,
            ),
          ),
      ),
    ]);
    expect(results.every((s) => s === 403), JSON.stringify(results)).toBe(true);
    for (const o of owners) expect(await roleIn(orgId, o.userId)).toBe("owner");
  });

  it("still removes admins and members under Better Auth's permission rules", async () => {
    const { orgId, people } = await companyWithOwners(1);
    const owner = people[0]!;
    const admin = people.find((p) => p.role === "admin")!;
    const member = people.find((p) => p.role === "member")!;
    const extra = newPerson("extra");
    const extraId = await extra.signUp();
    await createAuth(env).api.addMember({ body: { userId: extraId, role: "member", organizationId: orgId } });

    // A member may not remove anyone (Better Auth answers 401 with this code).
    const denied = await browserRemove(member.browser, orgId, extra.email);
    expect(denied.status).toBe(401);
    expect(((await denied.json()) as { code?: string }).code).toBe("YOU_ARE_NOT_ALLOWED_TO_DELETE_THIS_MEMBER");
    expect(await roleIn(orgId, extraId)).toBe("member");
    // An admin may remove a member; an owner may remove an admin.
    expect((await browserRemove(admin.browser, orgId, extra.email)).status).toBe(200);
    expect(await roleIn(orgId, extraId)).toBeNull();
    expect((await browserRemove(owner.browser, orgId, admin.browser.email)).status).toBe(200);
    expect(await roleIn(orgId, admin.userId)).toBeNull();
    // The company still has its owner.
    expect(await roleIn(orgId, owner.userId)).toBe("owner");
  });

  it("revokes a member's app grants when removed through the browser API, and refresh and /mcp stay refused", async () => {
    const victim = await join(ownerA, `browser-removed-${crypto.randomUUID().slice(0, 8)}@example.test`, "member");
    const grants = () => count('select count(*) as n from "oauthRefreshToken" where "userId" = ? and "referenceId" = ?', victim.userId, orgA);
    const consents = () => count('select count(*) as n from "oauthConsent" where "userId" = ? and "referenceId" = ?', victim.userId, orgA);
    expect(await grants()).toBeGreaterThan(0);
    expect(await consents()).toBeGreaterThan(0);
    expect((await browserRemove(ownerA.browser, orgA, victim.email)).status).toBe(200);
    expect(await grants()).toBe(0);
    expect(await consents()).toBe(0);
    const refreshed = await token({ grant_type: "refresh_token", refresh_token: victim.refresh!, client_id: clientId, resource: RESOURCE });
    expect(refreshed.status).toBe(400);
    expect(refreshed.body.error).toBe("invalid_grant");
    const res = await mcp(victim.access, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_company_settings", arguments: {} } });
    expect(res.status).toBe(401);
  });
});

// ---- Owner role changes and company deletion ----

const browserSetRole = (b: Browser, orgId: string, memberId: string, role: string) =>
  b.fetch("/api/auth/organization/update-member-role", { json: { memberId, role, organizationId: orgId } });
const codeOf = async (res: Response) => ((await res.json()) as { code?: string }).code;

describe("owner role changes", () => {
  it("refuses demoting an owner through the browser API and server-side calls, even by another owner or themselves", async () => {
    const { orgId, people } = await companyWithOwners(2);
    const [o1, o2] = people;
    const o2Member = (await memberIdOf(orgId, o2!.userId))!;
    for (const role of ["admin", "member"]) {
      const res = await browserSetRole(o1!.browser, orgId, o2Member, role);
      expect(res.status, role).toBe(403);
      expect(await codeOf(res)).toBe("OWNER_CANNOT_BE_DEMOTED");
    }
    // Demoting yourself is refused too.
    const self = await browserSetRole(o1!.browser, orgId, (await memberIdOf(orgId, o1!.userId))!, "admin");
    expect(self.status).toBe(403);
    // A server-side call (the path any future MCP tool would use) is refused the same way.
    const auth = createAuth(env);
    const server = actingSession(auth, o1!.userId, (headers) => auth.api.updateMemberRole({ headers, body: { memberId: o2Member, role: "member", organizationId: orgId } }));
    await expect(server).rejects.toMatchObject({ body: { code: "OWNER_CANNOT_BE_DEMOTED" } });
    expect(await roleIn(orgId, o1!.userId)).toBe("owner");
    expect(await roleIn(orgId, o2!.userId)).toBe("owner");
  });

  it("keeps every owner when several owners demote each other at once", async () => {
    const { orgId, people } = await companyWithOwners(3);
    const owners = people.filter((p) => p.role === "owner");
    const ids = await Promise.all(owners.map((o) => memberIdOf(orgId, o.userId)));
    const auth = createAuth(env);
    const results = await Promise.all(
      owners.flatMap((o, i) =>
        ids.flatMap((id, j) => [
          // Browser API, other owners and themselves...
          browserSetRole(o.browser, orgId, id!, i === j ? "admin" : "member").then((r) => r.status),
          // ...and server-side calls, all at once.
          actingSession(auth, o.userId, (headers) => auth.api.updateMemberRole({ headers, body: { memberId: id!, role: "admin", organizationId: orgId } })).then(
            () => 200,
            (e: { statusCode?: number }) => e.statusCode ?? 500,
          ),
        ]),
      ),
    );
    expect(results.every((s) => s === 403), JSON.stringify(results)).toBe(true);
    for (const o of owners) expect(await roleIn(orgId, o.userId)).toBe("owner");
    const owned = await count('select count(*) as n from "member" where "organizationId" = ? and "role" = ?', orgId, "owner");
    expect(owned).toBe(3);
  });

  it("keeps ordinary role changes working under Better Auth's rules", async () => {
    const { orgId, people } = await companyWithOwners(1);
    const owner = people[0]!;
    const admin = people.find((p) => p.role === "admin")!;
    const member = people.find((p) => p.role === "member")!;
    const memberId = (await memberIdOf(orgId, member.userId))!;
    const adminId = (await memberIdOf(orgId, admin.userId))!;
    // Owner: member -> admin -> member.
    expect((await browserSetRole(owner.browser, orgId, memberId, "admin")).status).toBe(200);
    expect(await roleIn(orgId, member.userId)).toBe("admin");
    expect((await browserSetRole(owner.browser, orgId, memberId, "member")).status).toBe(200);
    expect(await roleIn(orgId, member.userId)).toBe("member");
    // An admin may change a member's role, but may not make anyone an owner.
    expect((await browserSetRole(admin.browser, orgId, memberId, "admin")).status).toBe(200);
    expect((await browserSetRole(admin.browser, orgId, memberId, "owner")).status).toBe(403);
    // A member may not change roles (back to member first: the admin just promoted them).
    expect((await browserSetRole(owner.browser, orgId, memberId, "member")).status).toBe(200);
    expect((await browserSetRole(member.browser, orgId, adminId, "member")).status).not.toBe(200);
    expect(await roleIn(orgId, admin.userId)).toBe("admin");
    // An owner may make someone an owner (adding owners stays possible).
    expect((await browserSetRole(owner.browser, orgId, adminId, "owner")).status).toBe(200);
    expect(await roleIn(orgId, admin.userId)).toBe("owner");
  });
});

describe("deleting a company", () => {
  it("is refused through the browser API and server-side, and the company, its members, invitations and grants stay", async () => {
    const before = {
      members: await count('select count(*) as n from "member" where "organizationId" = ?', orgA),
      invitations: await count('select count(*) as n from "invitation" where "organizationId" = ?', orgA),
      refresh: await count('select count(*) as n from "oauthRefreshToken" where "referenceId" = ?', orgA),
    };
    expect(before.members).toBeGreaterThan(1);

    const res = await ownerA.browser.fetch("/api/auth/organization/delete", { json: { organizationId: orgA } });
    expect(res.status).toBe(404);
    expect(await codeOf(res)).toBe("ORGANIZATION_DELETION_DISABLED");
    const auth = createAuth(env);
    const server = actingSession(auth, ownerA.userId, (headers) => auth.api.deleteOrganization({ headers, body: { organizationId: orgA } }));
    await expect(server).rejects.toMatchObject({ body: { code: "ORGANIZATION_DELETION_DISABLED" } });

    expect(await count('select count(*) as n from "organization" where "id" = ?', orgA)).toBe(1);
    expect(await count('select count(*) as n from "member" where "organizationId" = ?', orgA)).toBe(before.members);
    expect(await count('select count(*) as n from "invitation" where "organizationId" = ?', orgA)).toBe(before.invitations);
    expect(await count('select count(*) as n from "oauthRefreshToken" where "referenceId" = ?', orgA)).toBe(before.refresh);
    // The company keeps working: its owner still reaches its data and settings.
    await ok(ownerA.access, "get_company_settings");
    await ok(ownerA.access, "list_my_companies");
  });
});
