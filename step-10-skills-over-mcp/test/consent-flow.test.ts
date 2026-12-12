// The OAuth consent step as a browser drives it, for a client registered the
// way MCP clients (such as MCP Inspector) register: Dynamic Client
// Registration with a loopback callback, PKCE, and offline_access, which
// makes the client add prompt=consent.
//
// Each step reads the page's rendered HTML form (method, action, hidden
// fields and the button pressed) and submits exactly that, with the
// browser's cookies, then checks where the redirect goes. It also checks the
// page's Content Security Policy lets the browser follow that redirect:
// browsers apply form-action to the redirect after a form submit, and with
// form-action 'self' alone they silently stayed on /oauth/consent while the
// Worker logged POST /oauth/consent 303.
//
// Nothing here prints codes, tokens, cookies, emails or query strings.
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { BASE, type Browser, newBrowser, pkce, RESOURCE, token } from "./helpers/oauth-flow";

const CALLBACK = "http://localhost:6274/oauth/callback";
const CALLBACK_ORIGIN = "http://localhost:6274";
const ISSUER = `${BASE}/api/auth`;

const freshIp = () => `2001:db8::${crypto.getRandomValues(new Uint16Array(3)).reduce((a, n) => `${a}:${n.toString(16)}`, "").slice(1)}`;

/** Registers like the MCP client SDK: public client, loopback callback, application_type native. */
async function registerLoopbackClient(): Promise<string> {
  const res = await exports.default.fetch(`${ISSUER}/oauth2/register`, {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json", "cf-connecting-ip": freshIp() },
    body: JSON.stringify({
      client_name: "Loopback test client",
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      application_type: "native",
    }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

const unescape = (s: string) =>
  s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

type RenderedForm = { method: string; action: string; fields: Record<string, string>; buttons: { name: string; value: string; label: string }[] };

/**
 * The page's main form, as a browser would submit it: the one form not sent
 * to /sign-out. The "Not you?" sign-out form is the only other form these
 * pages may have.
 */
function readForm(html: string): RenderedForm {
  const all = [...html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/g)];
  const forms = all.filter(([, a]) => !/\baction="\/sign-out"/.test(a!));
  expect(all.length - forms.length).toBeLessThanOrEqual(1);
  expect(forms).toHaveLength(1);
  const [, attrs, inner] = forms[0]!;
  const attr = (src: string, name: string) => unescape(src.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1] ?? "");
  const fields: Record<string, string> = {};
  for (const [tag] of inner!.matchAll(/<input\b[^>]*>/g)) {
    const type = attr(tag, "type");
    if (type === "radio" && !/\schecked\b/.test(tag)) continue;
    fields[attr(tag, "name")] = attr(tag, "value");
  }
  const buttons = [...inner!.matchAll(/<button\b([^>]*)>([^<]*)<\/button>/g)].map(([, a, label]) => ({
    name: attr(a!, "name"),
    value: attr(a!, "value"),
    label: label!.trim(),
  }));
  return { method: attr(attrs!, "method"), action: attr(attrs!, "action"), fields, buttons };
}

/** Submits a rendered form by pressing the button with this label. */
async function submit(b: Browser, form: RenderedForm, label: string, headers?: Record<string, string>) {
  expect(form.method).toBe("post");
  const button = form.buttons.find((x) => x.label === label);
  expect(button, `button ${label}`).toBeDefined();
  const body = { ...form.fields, ...(button!.name ? { [button!.name]: button!.value } : {}) };
  return b.fetch(form.action, { form: body, headers });
}

/** Whether a page's CSP form-action lets the browser go to `target` after a submit. */
function formActionAllows(csp: string, target: string): boolean {
  const directive = csp.split(";").map((d) => d.trim()).find((d) => d.startsWith("form-action "));
  if (!directive) return true;
  const sources = directive.split(/\s+/).slice(1);
  const url = new URL(target, BASE);
  return sources.some((s) => (s === "'self'" ? url.origin === BASE : s.endsWith(":") ? url.protocol === s : url.origin === s));
}

function authorizeQuery(clientId: string, challenge: string, over: Record<string, string> = {}) {
  return new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: CALLBACK,
    scope: "openid offline_access",
    state: "inspector-state-1",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: RESOURCE,
    // What the MCP client SDK adds when the scope includes offline_access.
    prompt: "consent",
    ...over,
  });
}

/** A signed-in person with one company, at the consent page for a fresh authorization. */
async function atConsent() {
  const clientId = await registerLoopbackClient();
  const b = newBrowser();
  await b.signUp();
  await b.createCompany("Consent Flow Co");
  const { verifier, challenge } = await pkce();

  const start = await b.fetch(`/api/auth/oauth2/authorize?${authorizeQuery(clientId, challenge)}`, {
    headers: { accept: "text/html", "sec-fetch-mode": "navigate" },
  });
  expect([302, 303]).toContain(start.status);
  const choose = new URL(start.headers.get("location")!, BASE);
  expect(choose.pathname).toBe("/oauth/select-company");

  const choosePage = await b.fetch(choose.pathname + choose.search);
  expect(choosePage.status).toBe(200);
  const chooseCsp = choosePage.headers.get("content-security-policy")!;
  const chooseForm = readForm(await choosePage.text());
  expect(chooseForm.action).toBe("/oauth/select-company");
  const chosen = await submit(b, chooseForm, "Continue");
  expect(chosen.status).toBe(303);
  const consentUrl = new URL(chosen.headers.get("location")!, BASE);
  expect(consentUrl.pathname).toBe("/oauth/consent");
  expect(formActionAllows(chooseCsp, consentUrl.href)).toBe(true);

  const consentPage = await b.fetch(consentUrl.pathname + consentUrl.search);
  expect(consentPage.status).toBe(200);
  const csp = consentPage.headers.get("content-security-policy")!;
  const form = readForm(await consentPage.text());
  return { b, clientId, verifier, csp, form };
}

describe("consent form, as rendered and submitted by a browser", () => {
  it("renders a same-site POST form with the signed query and Allow and Deny buttons", async () => {
    const { form, csp } = await atConsent();
    expect(form.method).toBe("post");
    expect(form.action).toBe("/oauth/consent");
    expect(Object.keys(form.fields)).toEqual(["oauth_query"]);
    expect(form.fields.oauth_query).toMatch(/(^|&)sig=/);
    expect(form.buttons).toEqual([
      { name: "accept", value: "yes", label: "Allow" },
      { name: "accept", value: "no", label: "Deny" },
    ]);
    // The page may send the browser to this site and to the client's own
    // registered callback, nowhere else.
    expect(csp).toBe(`default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${CALLBACK_ORIGIN}; frame-ancestors 'none'`);
  });

  it("Allow redirects to the registered loopback callback with a code and the state, and the code works", async () => {
    const { b, clientId, verifier, csp, form } = await atConsent();
    const res = await submit(b, form, "Allow");
    expect(res.status).toBe(303);
    const back = new URL(res.headers.get("location")!);
    expect(back.origin + back.pathname).toBe(CALLBACK);
    expect(back.searchParams.get("state")).toBe("inspector-state-1");
    expect(back.searchParams.get("iss")).toBe(ISSUER);
    expect(back.searchParams.get("error")).toBeNull();
    const code = back.searchParams.get("code");
    expect(code).toBeTruthy();
    // The browser is allowed to follow this redirect (the bug: it wasn't).
    expect(formActionAllows(csp, back.href)).toBe(true);

    const issued = await token({ grant_type: "authorization_code", code: code!, redirect_uri: CALLBACK, client_id: clientId, code_verifier: verifier, resource: RESOURCE });
    expect(issued.status).toBe(200);
    expect(issued.body.access_token).toBeTruthy();
  });

  it("Deny sends access_denied and the state to the callback, with no code", async () => {
    const { b, csp, form } = await atConsent();
    const res = await submit(b, form, "Deny");
    expect(res.status).toBe(303);
    const back = new URL(res.headers.get("location")!);
    expect(back.origin + back.pathname).toBe(CALLBACK);
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("state")).toBe("inspector-state-1");
    expect(back.searchParams.get("code")).toBeNull();
    expect(formActionAllows(csp, back.href)).toBe(true);
  });

  it("refuses a consent POST from another site or with no origin, and issues nothing", async () => {
    const { b, form } = await atConsent();
    for (const origin of ["https://elsewhere.example", "null", CALLBACK_ORIGIN]) {
      const res = await submit(b, form, "Allow", { origin });
      expect(res.status, origin).toBe(403);
      expect(res.headers.get("location"), origin).toBeNull();
      // A refusal page never widens form-action.
      expect(res.headers.get("content-security-policy")).toContain("form-action 'self';");
    }
    const noOrigin = await b.fetch(form.action, { form: { ...form.fields, accept: "yes" }, headers: { origin: "" } });
    expect(noOrigin.status).toBe(403);
  });

  it("refuses a tampered query, including one pointing at another callback, without widening form-action", async () => {
    const { b, form } = await atConsent();
    const q = new URLSearchParams(form.fields.oauth_query);
    q.set("redirect_uri", "https://attacker.example/callback");
    const res = await b.fetch(form.action, { form: { oauth_query: q.toString(), accept: "yes" } });
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
    const csp = res.headers.get("content-security-policy")!;
    expect(csp).not.toContain("attacker.example");
    expect(csp).toContain("form-action 'self';");

    const page = await b.fetch(`/oauth/consent?${q}`);
    expect(page.status).toBe(400);
    expect(page.headers.get("content-security-policy")).not.toContain("attacker.example");
  });

  it("still matches the redirect URI exactly: other paths and hosts never reach sign-in or consent", async () => {
    const clientId = await registerLoopbackClient();
    const b = newBrowser();
    await b.signUp();
    await b.createCompany("Exact Redirect Co");
    const { challenge } = await pkce();
    for (const redirect_uri of [
      "http://localhost:6274/oauth/callback/other",
      "http://localhost:6274/oauth/callback?x=1",
      "http://attacker.example:6274/oauth/callback",
      "https://localhost:6274/oauth/callback",
    ]) {
      const res = await b.fetch(`/api/auth/oauth2/authorize?${authorizeQuery(clientId, challenge, { redirect_uri })}`, {
        headers: { accept: "text/html", "sec-fetch-mode": "navigate" },
      });
      const location = new URL(res.headers.get("location") ?? "/", BASE);
      expect([302, 303], redirect_uri).toContain(res.status);
      // Better Auth's own error page, never the client's URI and never our pages.
      expect(location.origin, redirect_uri).toBe(BASE);
      expect(location.pathname, redirect_uri).toBe("/api/auth/error");
    }
  });
});
