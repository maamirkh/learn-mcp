// When the account pages put a company on the shared tier in the tenants
// catalog (src/auth/pages.ts, src/data/tenant-registration.ts): right after an
// owner creates it, and when an owner (never an admin or member) chooses it
// while connecting an app. A registration that fails never breaks the page.
// The worker tests have no Postgres, so the Worker gets a recorder here; the
// database function itself is tested on PGlite in
// test/node/tenant-self-register.test.ts.
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { createWorker } from "../src/worker";
import { authorize, BASE, Browser, pkce, registerClient } from "./helpers/oauth-flow";
import { stubCatalog } from "./helpers/tenant-catalog-stub";

const registered: string[] = [];
let failRegistration = false;

const worker = createWorker({
  tenantCatalog: () => stubCatalog,
  async registerTenant(_env, orgId) {
    registered.push(orgId);
    if (failRegistration) throw Object.assign(new Error("test: catalog unreachable"), { name: "TestRegisterDown" });
    return true;
  },
});

/** The shared test browser, sending its requests to the Worker above. */
class RecordingBrowser extends Browser {
  override async fetch(path: string, init: { method?: string; json?: unknown; form?: Record<string, string>; headers?: Record<string, string> } = {}) {
    const headers: Record<string, string> = { host: "localhost", origin: BASE, ...(this.cookie ? { cookie: this.cookie } : {}), ...init.headers };
    let body: string | undefined;
    if (init.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(init.json);
    } else if (init.form) {
      headers["content-type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(init.form).toString();
    }
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request(path.startsWith("http") ? path : `${BASE}${path}`, { method: init.method ?? (body !== undefined ? "POST" : "GET"), headers, body, redirect: "manual" }),
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    const jar = new Map(this.cookie.split("; ").filter(Boolean).map((c) => [c.slice(0, c.indexOf("=")), c.slice(c.indexOf("=") + 1)] as const));
    for (const c of res.headers.getSetCookie()) {
      const pair = c.split(";")[0] ?? "";
      const i = pair.indexOf("=");
      if (i > 0) jar.set(pair.slice(0, i), pair.slice(i + 1));
    }
    this.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    return res;
  }
}

const newBrowser = () => new RecordingBrowser(`register-${crypto.randomUUID().slice(0, 8)}@example.test`);

beforeEach(() => {
  registered.length = 0;
  failRegistration = false;
});

async function createOnPage(b: RecordingBrowser, name: string) {
  const res = await b.fetch("/create-company", { form: { name, oauth_query: "" } });
  expect(res.status).toBe(303);
  const location = res.headers.get("location")!;
  return { location, orgId: decodeURIComponent(location.split("created=")[1] ?? "") };
}

async function chooseWhileConnecting(b: RecordingBrowser, clientId: string, orgId: string) {
  const { challenge } = await pkce();
  const selectUrl = await authorize(b, clientId, challenge);
  expect(selectUrl.pathname).toBe("/oauth/select-company");
  return b.fetch("/oauth/select-company", { form: { organizationId: orgId, oauth_query: selectUrl.search.slice(1) } });
}

describe("registering a company on the shared tier", () => {
  it("registers a company as soon as its owner creates it on the account page", async () => {
    const b = newBrowser();
    await b.signUp();
    const { location, orgId } = await createOnPage(b, "Auto Register Co");
    expect(location).toBe(`/account?created=${encodeURIComponent(orgId)}`);
    expect(orgId).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(registered).toEqual([orgId]);
  });

  it("registers the chosen company when its owner connects an app (companies made before this change)", async () => {
    const clientId = await registerClient();
    const owner = newBrowser();
    await owner.signUp();
    // Made through Better Auth's API, not the page: no registration yet.
    const orgId = await owner.createCompany("Older Co");
    expect(registered).toEqual([]);
    const chosen = await chooseWhileConnecting(owner, clientId, orgId);
    expect(chosen.status).toBe(303);
    expect(new URL(chosen.headers.get("location")!, BASE).pathname).toBe("/oauth/consent");
    expect(registered).toEqual([orgId]);
  });

  it("never registers a company chosen by an admin or a member", async () => {
    const clientId = await registerClient();
    const owner = newBrowser();
    await owner.signUp();
    const orgId = await owner.createCompany("Staffed Co");
    for (const role of ["admin", "member"]) {
      const staff = newBrowser();
      const staffId = await staff.signUp();
      await env.AUTH_DB.prepare('insert into "member" ("id", "organizationId", "userId", "role", "createdAt") values (?, ?, ?, ?, ?)')
        .bind(crypto.randomUUID(), orgId, staffId, role, Date.now())
        .run();
      registered.length = 0;
      const chosen = await chooseWhileConnecting(staff, clientId, orgId);
      expect(chosen.status, role).toBe(303);
      expect(registered, role).toEqual([]);
    }
  });

  it("keeps the pages working when registration fails", async () => {
    failRegistration = true;
    const clientId = await registerClient();
    const b = newBrowser();
    await b.signUp();
    const { location, orgId } = await createOnPage(b, "Unlucky Co");
    expect(location).toBe(`/account?created=${encodeURIComponent(orgId)}`);
    expect(registered).toEqual([orgId]);
    const account = await b.fetch(location);
    expect(account.status).toBe(200);
    expect(await account.text()).toContain("Unlucky Co");

    const chosen = await chooseWhileConnecting(b, clientId, orgId);
    expect(chosen.status).toBe(303);
    expect(new URL(chosen.headers.get("location")!, BASE).pathname).toBe("/oauth/consent");
    expect(registered).toEqual([orgId, orgId]);
  });
});
