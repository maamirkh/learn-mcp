// Stockroom's own account pages: sign up, create a company, sign in, account
// and sign out, plus the look-and-safety rules every page shares (no scripts,
// nothing loaded from elsewhere, no third-party names, strict headers).
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { companySlug } from "../src/auth/pages";
import { authorize, BASE, Browser, newBrowser, pkce, REDIRECT_URI, registerClient, token, RESOURCE } from "./helpers/oauth-flow";

const PASSWORD = "local-test-password-123";
const CLIENT_ORIGIN = new URL(REDIRECT_URI).origin;
const THIRD_PARTY = /claude|chatgpt|openai|anthropic|google|microsoft|github|apple/i;

/**
 * Every page shares these rules. A page in an OAuth flow (with a valid signed
 * query) may also send the browser to that client's callback origin, and to
 * nothing else; see test/consent-flow.test.ts.
 */
async function checkPage(res: Response, callbackOrigin?: string): Promise<string> {
  expect(res.headers.get("content-type")).toContain("text/html");
  expect(res.headers.get("content-security-policy")).toBe(
    `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${callbackOrigin ? ` ${callbackOrigin}` : ""}; frame-ancestors 'none'`,
  );
  expect(res.headers.get("x-frame-options")).toBe("DENY");
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("referrer-policy")).toBe("same-origin");
  const html = await res.text();
  expect(html).toContain("Stockroom");
  expect(html).toContain("Stockroom's own sign-in service");
  expect(html).not.toMatch(THIRD_PARTY);
  // No scripts, images, frames, external stylesheets or fonts, and no
  // absolute URLs at all: everything is inline or a link on this site.
  expect(html).not.toMatch(/<script|<img|<iframe|<link|<object|<embed|@import|@font-face|url\(/i);
  expect(html).not.toMatch(/(?:href|src|action)="(?:https?:)?\/\//i);
  expect(html).not.toMatch(/\son[a-z]+=/i);
  // Every input except hidden ones has a label pointing at it.
  for (const [, id] of html.matchAll(/<input id="([^"]+)"/g)) expect(html).toContain(`<label for="${id}">`);
  return html;
}

const email = () => `pages-${crypto.randomUUID().slice(0, 8)}@example.test`;

async function signUpViaPage(b: Browser, query = "") {
  return b.fetch("/sign-up", { form: { name: "Pat Example", email: b.email, password: PASSWORD, oauth_query: query } });
}

async function userIdOf(email: string): Promise<string> {
  return (await env.AUTH_DB.prepare('select "id" from "user" where "email" = ?').bind(email).first<{ id: string }>())!.id;
}

async function memberships(userId: string) {
  const { results } = await env.AUTH_DB.prepare(
    'select m."role" as role, o."name" as name, o."slug" as slug, o."id" as id from "member" m join "organization" o on o."id" = m."organizationId" where m."userId" = ?',
  )
    .bind(userId)
    .all<{ role: string; name: string; slug: string; id: string }>();
  return results;
}

describe("account pages", () => {
  // Must stay the first request in this file. Before the fix, a fresh Worker
  // instance whose first request was GET /sign-in (which makes no Better Auth
  // call) left Better Auth's startup unfinished, and every later session
  // lookup in that instance hung.
  it("keeps working after a plain sign-in page view", async () => {
    const res = await new Browser(email()).fetch("/sign-in");
    expect(res.status).toBe(200);
    await res.text();
    const ctx = await new Browser(email()).fetch("/api/context");
    expect(ctx.status).toBe(401);
  });

  it("serves every page with the shared safety rules", async () => {
    const anon = new Browser(email());
    for (const path of ["/sign-in", "/sign-up"]) {
      const res = await anon.fetch(path);
      expect(res.status).toBe(200);
      await checkPage(res);
    }
    // Pages that need an account send people to sign in.
    for (const path of ["/create-company", "/account"]) {
      const res = await anon.fetch(path);
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe("/sign-in");
    }
    const user = new Browser(email());
    expect((await signUpViaPage(user)).status).toBe(303);
    for (const path of ["/create-company", "/account"]) {
      const res = await user.fetch(path);
      expect(res.status).toBe(200);
      await checkPage(res);
    }
  });

  it("sends the site's root URL to the account page, and on to sign in when signed out", async () => {
    const anon = new Browser(email());
    for (const method of ["GET", "HEAD"]) {
      const root = await anon.fetch("/", { method });
      expect(root.status, method).toBe(303);
      expect(root.headers.get("location")).toBe("/account");
      expect(root.headers.get("cache-control")).toBe("no-store");
    }
    const account = await anon.fetch("/account");
    expect(account.status).toBe(303);
    expect(account.headers.get("location")).toBe("/sign-in");
    const signIn = await anon.fetch("/sign-in");
    expect(signIn.status).toBe(200);
    expect(await checkPage(signIn)).toContain("Sign in to Stockroom");
    // Signed in, the same root URL lands on the account page itself.
    const user = new Browser(email());
    await signUpViaPage(user);
    expect((await user.fetch("/")).headers.get("location")).toBe("/account");
    expect((await user.fetch("/account")).status).toBe(200);
    // Only GET and HEAD: nothing else is served at the root.
    expect((await anon.fetch("/", { method: "POST" })).status).toBe(404);
  });

  it("forgives a trailing slash on page addresses, keeping the query, and nothing else", async () => {
    const anon = new Browser(email());
    const res = await anon.fetch("/sign-in/?invite=x.y");
    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toBe("/sign-in?invite=x.y");
    expect((await anon.fetch("/oauth/consent/")).headers.get("location")).toBe("/oauth/consent");
    // Not a page name, a path that is not one of ours, or a POST: still 404.
    for (const path of ["/nope/", "//evil.example/", "/api/context/", "/sign-in//"]) {
      const r = await anon.fetch(path);
      expect(r.status, path).toBe(404);
    }
    expect((await anon.fetch("/sign-in/", { form: { email: "a@example.test", password: "x", oauth_query: "" } })).status).toBe(404);
  });

  it("links sign in and sign up to each other", async () => {
    const b = new Browser(email());
    expect(await (await b.fetch("/sign-in")).text()).toContain('href="/sign-up"');
    expect(await (await b.fetch("/sign-up")).text()).toContain('href="/sign-in"');
  });

  it("signs up, creates a company the user owns, and shows it on the account page", async () => {
    const b = new Browser(email());
    const signedUp = await signUpViaPage(b);
    expect(signedUp.status).toBe(303);
    expect(signedUp.headers.get("location")).toBe("/create-company");
    expect(b.cookie).toMatch(/session_token=/);

    const form = await checkPage(await b.fetch("/create-company"));
    // The page says who is signed in and what they will be.
    expect(form).toContain(b.email);
    expect(form).toContain("You will be the owner of the new company.");
    // The slug is never taken from the form.
    expect(form).not.toContain('name="slug"');

    const created = await b.fetch("/create-company", { form: { name: "  Harbor   Hardware  ", slug: "evil-slug", oauth_query: "" } });
    expect(created.status).toBe(303);
    const location = new URL(created.headers.get("location")!, BASE);
    expect(location.pathname).toBe("/account");

    const rows = await memberships(await userIdOf(b.email));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ role: "owner", name: "Harbor Hardware" });
    expect(rows[0]!.slug).toMatch(/^harbor-hardware-[0-9a-f]{8}$/);
    expect(location.searchParams.get("created")).toBe(rows[0]!.id);

    const account = await checkPage(await b.fetch(location.pathname + location.search));
    expect(account).toContain("Created <strong>Harbor Hardware</strong>");
    expect(account).toContain(rows[0]!.id);
    expect(account).toContain(b.email);
    expect(account).toContain("Pat Example");
  });

  it("names a created company only if it is the user's own", async () => {
    const owner = new Browser(email());
    await signUpViaPage(owner);
    const created = await owner.fetch("/create-company", { form: { name: "Secret Co", oauth_query: "" } });
    const orgId = new URL(created.headers.get("location")!, BASE).searchParams.get("created")!;

    const other = new Browser(email());
    await signUpViaPage(other);
    const html = await (await other.fetch(`/account?created=${encodeURIComponent(orgId)}`)).text();
    expect(html).not.toContain("Secret Co");
    expect(html).not.toContain(orgId);
  });

  it("explains sign-up problems next to each field and keeps what was typed, except the password", async () => {
    const b = new Browser(email());
    const res = await b.fetch("/sign-up", { form: { name: "", email: "not-an-email", password: "short-pw".slice(0, 5), oauth_query: "" } });
    expect(res.status).toBe(400);
    const html = await checkPage(res);
    expect(html).toContain('role="alert"');
    expect(html).toContain("Enter your name.");
    expect(html).toContain("Enter a valid email address");
    expect(html).toContain("Use at least 8 characters.");
    expect(html).toContain('value="not-an-email"');
    expect(html).not.toContain("short");
    // Each invalid field is marked and linked to its message.
    for (const f of ["name", "email", "password"]) {
      expect(html).toMatch(new RegExp(`id="f-${f}"[^>]*aria-describedby="[^"]*f-${f}-error[^"]*"[^>]*aria-invalid="true"`));
      expect(html).toContain(`href="#f-${f}"`);
    }
    expect(b.cookie).toBe("");
  });

  it("says when the email is already registered, without creating a second account", async () => {
    const first = new Browser(email());
    expect((await signUpViaPage(first)).status).toBe(303);
    const again = new Browser(first.email);
    const res = await again.fetch("/sign-up", { form: { name: "Someone", email: first.email, password: "another-password-456", oauth_query: "" } });
    expect(res.status).toBeGreaterThanOrEqual(400);
    const html = await checkPage(res);
    expect(html).toContain("already exists");
    expect(html).not.toContain("another-password-456");
    const { count } = (await env.AUTH_DB.prepare('select count(*) as count from "user" where "email" = ?').bind(first.email).first<{ count: number }>())!;
    expect(count).toBe(1);
  });

  it("escapes what people type", async () => {
    const b = new Browser(email());
    const res = await b.fetch("/sign-up", { form: { name: '<b>"x"</b>', email: '"><i>', password: PASSWORD, oauth_query: "" } });
    const html = await res.text();
    expect(html).not.toContain("<i>");
    expect(html).toContain("&quot;&gt;&lt;i&gt;");

    await signUpViaPage(b);
    const bad = await b.fetch("/create-company", { form: { name: "x", oauth_query: "" } });
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain("at least 2 characters");
    const made = await b.fetch("/create-company", { form: { name: "<script>A&B</script>", oauth_query: "" } });
    const account = await b.fetch(made.headers.get("location")!);
    const html2 = await checkPage(account);
    expect(html2).toContain("&lt;script&gt;A&amp;B&lt;/script&gt;");
  });

  it("gives one message for a wrong email or password, and keeps the email", async () => {
    const b = new Browser(email());
    await signUpViaPage(b);
    const stranger = new Browser(email());
    const wrongPw = await stranger.fetch("/sign-in", { form: { email: b.email, password: "wrong-password-000", oauth_query: "" } });
    const noUser = await stranger.fetch("/sign-in", { form: { email: "nobody@example.test", password: "wrong-password-000", oauth_query: "" } });
    expect(wrongPw.status).toBe(400);
    expect(noUser.status).toBe(400);
    const a = await checkPage(wrongPw);
    const c = await checkPage(noUser);
    expect(a).toContain("Email or password is incorrect.");
    expect(c).toContain("Email or password is incorrect.");
    expect(a).toContain(`value="${b.email}"`);
    expect(a).not.toContain("wrong-password-000");

    const empty = await stranger.fetch("/sign-in", { form: { email: "", password: "", oauth_query: "" } });
    expect(empty.status).toBe(400);
    const e = await empty.text();
    expect(e).toContain("Enter your email.");
    expect(e).toContain("Enter your password.");
  });

  it("signs in without an app to the account page, and signs out", async () => {
    const b = new Browser(email());
    await signUpViaPage(b);
    const fresh = new Browser(b.email);
    const res = await fresh.fetch("/sign-in", { form: { email: b.email, password: PASSWORD, oauth_query: "" } });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/account");
    expect((await fresh.fetch("/account")).status).toBe(200);

    const out = await fresh.fetch("/sign-out", { form: {} });
    expect(out.status).toBe(303);
    expect(out.headers.get("location")).toBe("/sign-in");
    expect((await fresh.fetch("/account")).status).toBe(303);
    // Sign-out is POST only.
    expect((await fresh.fetch("/sign-out")).status).toBe(404);
  });

  it("refuses a form whose origin is hidden", async () => {
    // Browsers send `Origin: null` when a page hides where a request came from.
    const b = new Browser(email());
    const res = await b.fetch("/sign-up", { form: { name: "X", email: b.email, password: PASSWORD, oauth_query: "" }, headers: { origin: "null" } });
    expect(res.status).toBe(403);
    expect(b.cookie).toBe("");
  });

  it("refuses every form sent from another site", async () => {
    const b = new Browser(email());
    await signUpViaPage(b);
    const crossSite = { origin: "https://elsewhere.example" };
    const cases: [string, Record<string, string>][] = [
      ["/sign-up", { name: "X", email: email(), password: PASSWORD, oauth_query: "" }],
      ["/sign-in", { email: b.email, password: PASSWORD, oauth_query: "" }],
      ["/create-company", { name: "Cross Site Co", oauth_query: "" }],
      ["/sign-out", {}],
    ];
    for (const [path, form] of cases) {
      const res = await b.fetch(path, { form, headers: crossSite });
      expect(res.status, path).toBe(403);
      expect(res.headers.get("set-cookie"), path).toBeNull();
    }
    // Nothing was created, and the session still works.
    expect(await memberships(await userIdOf(b.email))).toHaveLength(0);
    expect((await b.fetch("/account")).status).toBe(200);
  });

  it("carries an app connection through sign up and company creation to consent", async () => {
    const clientId = await registerClient();
    const b = newBrowser();
    const { verifier, challenge } = await pkce();
    const signIn = await authorize(b, clientId, challenge);
    expect(signIn.pathname).toBe("/sign-in");
    const query = signIn.search.slice(1);

    const signInPage = await checkPage(await b.fetch(signIn.pathname + signIn.search), CLIENT_ORIGIN);
    expect(signInPage).toContain("An app wants to connect");
    const upLink = signInPage.match(/href="(\/sign-up\?[^"]+)"/)![1]!.replace(/&amp;/g, "&");
    expect(upLink).toBe(`/sign-up?${query}`);

    const up = await signUpViaPage(b, query);
    expect(up.status).toBe(303);
    expect(up.headers.get("location")).toBe(`/create-company?${query}`);
    const companyForm = await checkPage(await b.fetch(up.headers.get("location")!), CLIENT_ORIGIN);
    expect(companyForm).not.toContain("Cancel");

    const made = await b.fetch("/create-company", { form: { name: "Flow Co", oauth_query: query } });
    expect(made.status).toBe(303);
    expect(made.headers.get("location")).toBe(`/oauth/select-company?${query}`);

    const choosePage = await checkPage(await b.fetch(made.headers.get("location")!), CLIENT_ORIGIN);
    expect(choosePage).toContain("Flow Co");
    expect(choosePage).toContain(b.email);
    const orgId = choosePage.match(/name="organizationId" value="([^"]+)"/)![1]!;

    const chosen = await b.fetch("/oauth/select-company", { form: { organizationId: orgId, oauth_query: query } });
    expect(chosen.status).toBe(303);
    const consentUrl = new URL(chosen.headers.get("location")!, BASE);
    const consent = await checkPage(await b.fetch(consentUrl.pathname + consentUrl.search), CLIENT_ORIGIN);
    expect(consent).toContain(clientId);
    expect(consent).toContain("Flow Co");
    expect(consent).toContain("https://client.example.test");
    expect(consent).not.toContain("Local test client");

    const allowed = await b.fetch("/oauth/consent", { form: { accept: "yes", oauth_query: consentUrl.search.slice(1) } });
    const back = new URL(allowed.headers.get("location")!);
    expect(back.origin + back.pathname).toBe(REDIRECT_URI);
    const issued = await token({ grant_type: "authorization_code", code: back.searchParams.get("code")!, redirect_uri: REDIRECT_URI, client_id: clientId, code_verifier: verifier, resource: RESOURCE });
    expect(issued.status).toBe(200);
  });

  it("ignores a tampered app connection on the new pages", async () => {
    const clientId = await registerClient();
    const b = newBrowser();
    const { challenge } = await pkce();
    const signIn = await authorize(b, clientId, challenge);
    const tampered = signIn.search.slice(1).replace("state-123", "state-999");

    const up = await signUpViaPage(b, tampered);
    expect(up.status).toBe(303);
    // An unverified query is dropped, not carried on.
    expect(up.headers.get("location")).toBe("/create-company");
    const made = await b.fetch("/create-company", { form: { name: "Tamper Co", oauth_query: tampered } });
    expect(new URL(made.headers.get("location")!, BASE).pathname).toBe("/account");
    expect(await (await b.fetch(`/sign-up?${tampered}`)).text()).not.toContain("state-999");
  });

  it("offers to create a company when a connecting user has none", async () => {
    const clientId = await registerClient();
    const b = newBrowser();
    await b.signUp();
    const { challenge } = await pkce();
    const selectUrl = await authorize(b, clientId, challenge);
    const res = await b.fetch(selectUrl.pathname + selectUrl.search);
    expect(res.status).toBe(403);
    const html = (await checkPage(res, CLIENT_ORIGIN)).replace(/&amp;/g, "&");
    expect(html).toContain(`href="/create-company?${selectUrl.search.slice(1)}"`);
  });
});

describe("companySlug", () => {
  it("makes a URL-safe slug with a random suffix", () => {
    expect(companySlug("Café Ünïcode & Co.")).toMatch(/^cafe-unicode-co-[0-9a-f]{8}$/);
    expect(companySlug("!!!")).toMatch(/^company-[0-9a-f]{8}$/);
    expect(companySlug("a".repeat(100))).toMatch(/^a{40}-[0-9a-f]{8}$/);
    expect(companySlug("Same")).not.toBe(companySlug("Same"));
  });
});
