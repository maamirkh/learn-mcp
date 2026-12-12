// Local auth foundation: sign up, create a company, select it, and prove a
// user can only ever be "in" a company they belong to.
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const BASE = "http://localhost";

// A tiny cookie-carrying client for one test user.
class TestUser {
  cookie = "";
  constructor(readonly email: string) {}

  async call(path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
    const headers: Record<string, string> = {
      host: "localhost",
      origin: BASE,
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(this.cookie ? { cookie: this.cookie } : {}),
      ...init.headers,
    };
    const res = await exports.default.fetch(`${BASE}${path}`, {
      method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    const setCookie = res.headers.getSetCookie();
    if (setCookie.length > 0) {
      // Keep only name=value pairs; good enough for one host in tests.
      const jar = new Map(this.cookie.split("; ").filter(Boolean).map((c) => c.split("=", 2) as [string, string]));
      for (const c of setCookie) {
        const [pair] = c.split(";");
        const [name, value] = (pair ?? "").split("=", 2);
        if (name) jar.set(name, value ?? "");
      }
      this.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    }
    return res;
  }

  async signUp() {
    const res = await this.call("/api/auth/sign-up/email", {
      body: { email: this.email, password: "local-test-password-123", name: this.email.split("@")[0] },
    });
    expect(res.status).toBe(200);
  }

  async createCompany(name: string, slug: string): Promise<string> {
    const res = await this.call("/api/auth/organization/create", { body: { name, slug } });
    expect(res.status).toBe(200);
    const org = (await res.json()) as { id: string };
    return org.id;
  }

  setActive(organizationId: string) {
    return this.call("/api/auth/organization/set-active", { body: { organizationId } });
  }

  async context() {
    const res = await this.call("/api/context");
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }
}

let n = 0;
const newUser = () => new TestUser(`user${++n}-${crypto.randomUUID().slice(0, 8)}@example.test`);
const slug = (s: string) => `${s}-${crypto.randomUUID().slice(0, 8)}`;

describe("local auth foundation", () => {
  it("refuses the context without a session", async () => {
    const { status } = await newUser().context();
    expect(status).toBe(401);
  });

  it("a new user has no company selected", async () => {
    const u = newUser();
    await u.signUp();
    const { status, body } = await u.context();
    expect(status).toBe(403);
    expect(body.error).toMatch(/No company is selected/);
  });

  it("creating a company makes the creator its owner and selects it", async () => {
    const u = newUser();
    await u.signUp();
    const orgId = await u.createCompany("Alpha Distributors", slug("alpha"));
    const { status, body } = await u.context();
    expect(status).toBe(200);
    expect(body).toEqual({ userId: expect.any(String), orgId, role: "owner" });
  });

  it("a user can switch between companies they belong to", async () => {
    const u = newUser();
    await u.signUp();
    const first = await u.createCompany("First Co", slug("first"));
    const second = await u.createCompany("Second Co", slug("second"));
    expect((await u.context()).body.orgId).toBe(second);
    expect((await u.setActive(first)).status).toBe(200);
    expect((await u.context()).body.orgId).toBe(first);
  });

  it("a user cannot select a company they do not belong to", async () => {
    const a = newUser();
    const b = newUser();
    await a.signUp();
    await b.signUp();
    const orgA = await a.createCompany("Alpha", slug("alpha"));
    const orgB = await b.createCompany("Bravo", slug("bravo"));

    const res = await b.setActive(orgA);
    expect(res.status).toBe(403);
    // Better Auth fails closed: a refused selection also clears B's active
    // company, so B is in no company until B selects one of B's own again.
    const after = await b.context();
    expect(after.status).toBe(403);
    expect(after.body.orgId).toBeUndefined();
    expect((await b.setActive(orgB)).status).toBe(200);
    expect((await b.context()).body.orgId).toBe(orgB);
  });

  it("selecting a company that does not exist is refused", async () => {
    const u = newUser();
    await u.signUp();
    const orgId = await u.createCompany("Real Co", slug("real"));
    const res = await u.setActive("no-such-company");
    expect(res.status).toBe(403);
    // Cleared, not left pointing anywhere.
    expect((await u.context()).status).toBe(403);
    expect((await u.setActive(orgId)).status).toBe(200);
  });

  it("ignores a company named in a request header", async () => {
    const a = newUser();
    const b = newUser();
    await a.signUp();
    await b.signUp();
    const orgA = await a.createCompany("Alpha", slug("alpha"));
    const orgB = await b.createCompany("Bravo", slug("bravo"));

    const res = await a.call("/api/context", {
      headers: { "x-organization-id": orgB, "x-tenant": orgB },
    });
    const body = (await res.json()) as { orgId: string };
    expect(body.orgId).toBe(orgA);
  });

  it("a removed member loses the company on their next request", async () => {
    const owner = newUser();
    const staff = newUser();
    await owner.signUp();
    await staff.signUp();
    const orgId = await owner.createCompany("Charlie", slug("charlie"));

    // Add staff as a member directly (invitations come with the company tools).
    const staffId = (await env.AUTH_DB.prepare('select id from "user" where email = ?').bind(staff.email).first<{ id: string }>())!.id;
    await env.AUTH_DB.prepare(
      'insert into "member" ("id", "organizationId", "userId", "role", "createdAt") values (?, ?, ?, ?, ?)',
    ).bind(crypto.randomUUID(), orgId, staffId, "member", new Date().toISOString()).run();

    expect((await staff.setActive(orgId)).status).toBe(200);
    expect((await staff.context()).body).toEqual({ userId: staffId, orgId, role: "member" });

    // Remove the membership behind the session's back.
    await env.AUTH_DB.prepare('delete from "member" where "organizationId" = ? and "userId" = ?').bind(orgId, staffId).run();

    const { status, body } = await staff.context();
    expect(status).toBe(403);
    expect(body.error).toMatch(/no longer a member/);
  });

  it("a demoted admin's role changes on their next request", async () => {
    const owner = newUser();
    const staff = newUser();
    await owner.signUp();
    await staff.signUp();
    const orgId = await owner.createCompany("Delta", slug("delta"));
    const staffId = (await env.AUTH_DB.prepare('select id from "user" where email = ?').bind(staff.email).first<{ id: string }>())!.id;
    await env.AUTH_DB.prepare(
      'insert into "member" ("id", "organizationId", "userId", "role", "createdAt") values (?, ?, ?, ?, ?)',
    ).bind(crypto.randomUUID(), orgId, staffId, "admin", new Date().toISOString()).run();
    await staff.setActive(orgId);
    expect((await staff.context()).body.role).toBe("admin");

    await env.AUTH_DB.prepare('update "member" set "role" = ? where "organizationId" = ? and "userId" = ?').bind("member", orgId, staffId).run();
    expect((await staff.context()).body.role).toBe("member");
  });

  it("allows only one membership per person per company", async () => {
    const u = newUser();
    await u.signUp();
    const orgId = await u.createCompany("Echo", slug("echo"));
    const userId = (await u.context()).body.userId as string;
    await expect(
      env.AUTH_DB.prepare(
        'insert into "member" ("id", "organizationId", "userId", "role", "createdAt") values (?, ?, ?, ?, ?)',
      ).bind(crypto.randomUUID(), orgId, userId, "member", new Date().toISOString()).run(),
    ).rejects.toThrow(/UNIQUE/);
  });
});
