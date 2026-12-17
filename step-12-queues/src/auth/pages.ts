// Stockroom's own account pages: sign in, create an account, create a
// company, the account overview, and the OAuth company-selection and consent
// steps. Plain server-rendered HTML forms with one inline stylesheet: no
// scripts, no web fonts, no images, nothing loaded from anywhere else, and no
// third-party names or logos. Each page says plainly that it is Stockroom,
// which address it is on, and what is being created or asked. Every POST is
// checked to come from this same site, then handed to Better Auth's own
// endpoints, which do the real work.
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import type { Auth } from "./auth";
import { disconnectAllApps, disconnectApp, listConnectedApps } from "./grants";
import { invitationPath, verifyInvitation } from "./invite-link";
import { currentRole, hasOwnerRole, listMemberships } from "./membership";

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

// Limits shown on the forms and enforced here before Better Auth sees the
// values. Passwords use Better Auth's own defaults (8 to 128 characters).
export const LIMITS = { name: 100, email: 254, passwordMin: 8, passwordMax: 128, companyMin: 2, companyMax: 80 } as const;

// One stylesheet for every page. Colours meet WCAG AA contrast (normal text
// at least 4.5:1) in both light and dark schemes; focus is always visible.
// Only the system's own fonts, by generic name.
const STYLE = `
:root{color-scheme:light dark;--bg:#f4f6fa;--card:#fff;--text:#0f172a;--muted:#475569;--line:#d5dbe5;
--primary:#1d4ed8;--primary-hover:#1e40af;--on-primary:#fff;--focus:#1d4ed8;--err:#b91c1c;--err-bg:#fef2f2;--err-line:#fca5a5;
--ok:#166534;--ok-bg:#f0fdf4;--ok-line:#86efac;--code-bg:#eef2f7}
@media (prefers-color-scheme:dark){:root{--bg:#0b1220;--card:#131c2e;--text:#e5eaf2;--muted:#a7b3c6;--line:#2b3850;
--primary:#7aa7ff;--primary-hover:#a3c2ff;--on-primary:#0b1220;--focus:#a3c2ff;--err:#fecaca;--err-bg:#3a1418;--err-line:#7f1d1d;
--ok:#bbf7d0;--ok-bg:#0f2a1a;--ok-line:#166534;--code-bg:#1d2840}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;flex-direction:column;background:var(--bg);color:var(--text);
font:16px/1.55 system-ui,sans-serif}
.top{padding:1.25rem 1.5rem}
.brand{display:inline-flex;align-items:center;gap:.6rem;font-weight:700;font-size:1.1rem;letter-spacing:-.01em;color:var(--text);text-decoration:none}
.mark{display:inline-grid;place-items:center;width:2rem;height:2rem;border-radius:.5rem;background:var(--primary);color:var(--on-primary);font-size:1rem}
main{flex:1;display:flex;justify-content:center;padding:1rem 1rem 2rem}
.card{width:100%;max-width:28rem;align-self:flex-start;background:var(--card);border:1px solid var(--line);border-radius:1rem;padding:2rem;box-shadow:0 1px 2px rgb(15 23 42/.06),0 8px 24px rgb(15 23 42/.06)}
.card.wide{max-width:36rem}
h1{font-size:1.5rem;line-height:1.25;margin:0 0 .4rem;letter-spacing:-.015em}
.lead{color:var(--muted);margin:0 0 1.5rem}
p{margin:0 0 1rem}
a{color:var(--primary);text-underline-offset:.15em}
a:hover{color:var(--primary-hover)}
.field{margin:0 0 1.1rem}
label,.label{display:block;font-weight:600;margin:0 0 .35rem}
h2.label{font-size:1rem;margin-top:.5rem}
.hint{display:block;color:var(--muted);font-size:.875rem;margin:.3rem 0 0}
input[type=text],input[type=email],input[type=password]{width:100%;font:inherit;color:var(--text);background:var(--card);
padding:.65rem .8rem;border:1px solid var(--muted);border-radius:.55rem}
input[aria-invalid=true]{border-color:var(--err);border-width:2px}
.field-error{display:block;color:var(--err);font-size:.875rem;font-weight:600;margin:.35rem 0 0}
:focus-visible{outline:3px solid var(--focus);outline-offset:2px}
input:focus-visible{outline-offset:1px}
.actions{display:flex;flex-wrap:wrap;gap:.75rem;align-items:center;margin-top:1.5rem}
button,.button{display:inline-flex;justify-content:center;align-items:center;font:inherit;font-weight:600;padding:.65rem 1.2rem;
border-radius:.55rem;border:1px solid transparent;cursor:pointer;text-decoration:none;min-height:2.75rem}
.primary{background:var(--primary);color:var(--on-primary)}
.primary:hover{background:var(--primary-hover);color:var(--on-primary)}
.secondary{background:transparent;color:var(--text);border-color:var(--muted)}
.secondary:hover{background:var(--code-bg);color:var(--text)}
.alt{margin:1.5rem 0 0;padding-top:1.25rem;border-top:1px solid var(--line);color:var(--muted)}
.alert{border:1px solid var(--err-line);background:var(--err-bg);color:var(--err);border-radius:.6rem;padding:.8rem 1rem;margin:0 0 1.25rem}
.alert h2{font-size:1rem;margin:0}
.alert ul{margin:.35rem 0 0;padding-left:1.2rem}
.alert a{color:var(--err);font-weight:600}
.success{border:1px solid var(--ok-line);background:var(--ok-bg);color:var(--ok);border-radius:.6rem;padding:.8rem 1rem;margin:0 0 1.25rem}
.who{background:var(--code-bg);border-radius:.6rem;padding:.75rem 1rem;margin:0 0 1.25rem}
.who strong{word-break:break-all}
code{font:.875em ui-monospace,monospace;background:var(--code-bg);padding:.1em .35em;border-radius:.3em;word-break:break-all}
fieldset{border:0;margin:0;padding:0}
legend{font-weight:600;margin:0 0 .5rem;padding:0}
.choice{display:flex;gap:.75rem;align-items:flex-start;border:1px solid var(--line);border-radius:.6rem;padding:.8rem 1rem;margin:0 0 .6rem;font-weight:400;cursor:pointer}
.choice:hover{border-color:var(--muted)}
.choice input{margin:.3rem 0 0;width:1.1rem;height:1.1rem;accent-color:var(--primary)}
.choice small{display:block;color:var(--muted);font-size:.875rem}
dl.facts{display:grid;grid-template-columns:max-content 1fr;gap:.5rem 1rem;margin:0 0 1.25rem}
dl.facts dt{color:var(--muted)}
dl.facts dd{margin:0;min-width:0}
ul.companies{list-style:none;margin:0 0 1.25rem;padding:0}
ul.companies li{border:1px solid var(--line);border-radius:.6rem;padding:.75rem 1rem;margin:0 0 .6rem}
ul.companies .role{color:var(--muted);font-size:.875rem}
ul.companies form{margin:.6rem 0 0}
ul.companies form button{min-height:2.25rem;padding:.4rem .9rem}
footer{color:var(--muted);font-size:.875rem;text-align:center;padding:0 1rem 1.5rem}
footer p{margin:0}
@media (max-width:480px){.top{padding:1rem}main{padding:.25rem .75rem 1.5rem}.card{padding:1.4rem 1.15rem;border-radius:.8rem}
.actions{flex-direction:column;align-items:stretch}.actions button,.actions .button{width:100%}
dl.facts{grid-template-columns:1fr;gap:.1rem}dl.facts dd{margin-bottom:.6rem}}
`;

/**
 * The pages' Content Security Policy. Nothing loads from elsewhere and the
 * pages can't be framed. form-action limits where these forms may send the
 * browser, and browsers apply it to the redirect after a submit too, so a
 * page in an OAuth flow also allows its one callback (see allowCallback).
 */
export function contentSecurityPolicy(callbackSource: string | null): string {
  return `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${callbackSource ? ` ${callbackSource}` : ""}; frame-ancestors 'none'`;
}

/**
 * The CSP source for an OAuth callback: its origin for http(s), or its scheme
 * for a native app's custom scheme. Null when CSP can't name it exactly
 * (an IPv6 address, which CSP host sources can't express).
 */
export function callbackSource(redirectUri: string | null): string | null {
  if (!redirectUri) return null;
  let u: URL;
  try {
    u = new URL(redirectUri);
  } catch {
    return null;
  }
  if (u.protocol === "https:" || u.protocol === "http:") return u.hostname.startsWith("[") ? null : u.origin;
  // Custom scheme: CSP can only match the whole scheme. Never widen to web schemes.
  return /^[a-z][a-z0-9+.-]*:$/i.test(u.protocol) && !["javascript:", "data:", "blob:", "file:", "ws:", "wss:"].includes(u.protocol)
    ? u.protocol
    : null;
}

/**
 * Lets a page in an OAuth flow send the browser on to the client's callback.
 * Allow and Deny (and Continue, when consent was already given) end in a 303
 * to the client's redirect_uri. With form-action 'self' alone, the browser
 * refuses that redirect and silently stays on the page, so the code or the
 * denial never reaches the client. The callback comes only from the signed
 * OAuth query, which Better Auth issued after matching redirect_uri exactly
 * against the client's registered redirect URIs; an unsigned or altered
 * query never gets here (oauthQuery is null), and the page keeps 'self' only.
 */
function allowCallback(res: Response | null, oauthQuery: string | null): Response | null {
  if (!res || !oauthQuery || !res.headers.get("content-type")?.startsWith("text/html")) return res;
  const source = callbackSource(new URLSearchParams(oauthQuery).get("redirect_uri"));
  if (source) res.headers.set("content-security-policy", contentSecurityPolicy(source));
  return res;
}

function page(title: string, body: string, host: string, status = 200, opts: { lead?: string; wide?: boolean } = {}): Response {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${esc(title)} · Stockroom</title>
<style>${STYLE}</style></head>
<body><header class="top"><span class="brand"><span class="mark" aria-hidden="true">S</span>Stockroom</span></header>
<main><div class="card${opts.wide ? " wide" : ""}"><h1>${esc(title)}</h1>${opts.lead ? `<p class="lead">${esc(opts.lead)}</p>` : ""}${body}</div></main>
<footer><p>You are on <code>${esc(host)}</code>, Stockroom's own sign-in service.</p></footer></body></html>`;
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      // Nothing on these pages loads from elsewhere, and they can't be framed.
      "content-security-policy": contentSecurityPolicy(null),
      "x-frame-options": "DENY",
      // "same-origin", not "no-referrer": with no-referrer, browsers send
      // `Origin: null` on these forms' POSTs, and the same-site check below
      // refuses every real submission. same-origin still sends nothing to
      // other sites, so the signed OAuth query in the URL stays here.
      "referrer-policy": "same-origin",
    },
  });
}

type Errors = Record<string, string>;

type InputSpec = {
  name: string;
  label: string;
  type: "text" | "email" | "password";
  autocomplete: string;
  value?: string;
  hint?: string;
  minlength?: number;
  maxlength?: number;
};

/** A labelled input, linked to its hint and error so screen readers announce both. */
function input(spec: InputSpec, errors: Errors): string {
  const id = `f-${spec.name}`;
  const error = errors[spec.name];
  const described = [spec.hint ? `${id}-hint` : "", error ? `${id}-error` : ""].filter(Boolean).join(" ");
  return `<div class="field"><label for="${id}">${esc(spec.label)}</label>
<input id="${id}" type="${spec.type}" name="${spec.name}" required autocomplete="${spec.autocomplete}"${
    spec.value !== undefined ? ` value="${esc(spec.value)}"` : ""
  }${spec.minlength ? ` minlength="${spec.minlength}"` : ""}${spec.maxlength ? ` maxlength="${spec.maxlength}"` : ""}${
    described ? ` aria-describedby="${described}"` : ""
  }${error ? ' aria-invalid="true"' : ""}>${spec.hint ? `<span class="hint" id="${id}-hint">${esc(spec.hint)}</span>` : ""}${
    error ? `<span class="field-error" id="${id}-error">${esc(error)}</span>` : ""
  }</div>`;
}

/** The error box at the top of a form; each problem links to its field. */
function errorSummary(errors: Errors, message?: string): string {
  const items = Object.entries(errors);
  if (!message && items.length === 0) return "";
  return `<div class="alert" role="alert"><h2>${esc(message ?? "Please check the form")}</h2>${
    items.length ? `<ul>${items.map(([k, v]) => `<li><a href="#f-${k}">${esc(v)}</a></li>`).join("")}</ul>` : ""
  }</div>`;
}

const hiddenQuery = (q: string | null) => `<input type="hidden" name="oauth_query" value="${esc(q ?? "")}">`;

/**
 * "Not you?" on the pages of an app connection: signs out (a real sign-out,
 * the session is deleted) and goes back to signing in with the same signed
 * OAuth query, so the connection continues with another account. A separate
 * form, never nested in the page's own form.
 */
const switchAccount = (oauthQuery: string | null) =>
  oauthQuery
    ? `<form method="post" action="/sign-out" class="alt">${hiddenQuery(oauthQuery)}Not you? <button type="submit" class="secondary">Sign out and use another account</button></form>`
    : "";
const withQuery = (path: string, q: string | null) => (q ? `${path}?${q}` : path);

/**
 * What a sign-in or sign-up form carries forward: the signed OAuth query
 * during an app connection, or the signed invitation when someone came from
 * an invitation link. Never both: an app connection ignores an invitation.
 */
type Flow = { oauthQuery: string | null; invite: string | null };
const hiddenInvite = (invite: string | null) => (invite ? `<input type="hidden" name="invite" value="${esc(invite)}">` : "");
/** A link to another auth page that keeps the flow going. */
const carry = (path: string, flow: Flow) =>
  flow.oauthQuery ? withQuery(path, flow.oauthQuery) : flow.invite ? `${path}?invite=${encodeURIComponent(flow.invite)}` : path;

/** POSTs to these pages must come from this site (forms on these pages). */
function sameOrigin(request: Request, baseURL: string): boolean {
  return request.headers.get("origin") === new URL(baseURL).origin;
}

/** The signed OAuth query Better Auth put on the page URL, if it is valid. */
async function signedQuery(query: string, secret: string): Promise<string | null> {
  return query && (await verifyOAuthQueryParams(query, secret)) ? query : null;
}

/** A 303 redirect that keeps the cookies Better Auth set. */
function redirect(location: string, setCookies: string[] = []): Response {
  const headers = new Headers({ location });
  for (const c of setCookies) headers.append("set-cookie", c);
  return new Response(null, { status: 303, headers });
}

/** Turns a Better Auth `{ redirect, url }` reply into a browser redirect, keeping its cookies. */
async function followAuthReply(reply: Response, host: string): Promise<Response> {
  const data = (await reply.json().catch(() => null)) as { url?: string; message?: string } | null;
  if (!reply.ok || !data?.url) {
    return page(
      "That didn't work",
      `<p>${esc(data?.message ?? "Please start again from the app.")}</p>`,
      host,
      reply.ok ? 400 : reply.status,
    );
  }
  return redirect(data.url, reply.headers.getSetCookie());
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function signInForm(flow: Flow, email: string, errors: Errors, message?: string): string {
  return `${errorSummary(errors, message)}<form method="post" action="/sign-in" novalidate>
${hiddenQuery(flow.oauthQuery)}${hiddenInvite(flow.invite)}
${input({ name: "email", label: "Email", type: "email", autocomplete: "username", value: email, maxlength: LIMITS.email }, errors)}
${input({ name: "password", label: "Password", type: "password", autocomplete: "current-password", maxlength: LIMITS.passwordMax }, errors)}
<div class="actions"><button type="submit" class="primary">Sign in</button></div></form>
<p class="alt">New to Stockroom? <a href="${esc(carry("/sign-up", flow))}">Create an account</a></p>`;
}

function signUpForm(flow: Flow, name: string, email: string, errors: Errors, message?: string): string {
  return `${errorSummary(errors, message)}<form method="post" action="/sign-up" novalidate>
${hiddenQuery(flow.oauthQuery)}${hiddenInvite(flow.invite)}
${input({ name: "name", label: "Your name", type: "text", autocomplete: "name", value: name, maxlength: LIMITS.name }, errors)}
${input({ name: "email", label: "Email", type: "email", autocomplete: "email", value: email, maxlength: LIMITS.email, hint: flow.invite ? "Use the email address your invitation was sent to. You will use it to sign in." : "You will use this to sign in." }, errors)}
${input(
  {
    name: "password",
    label: "Password",
    type: "password",
    autocomplete: "new-password",
    minlength: LIMITS.passwordMin,
    maxlength: LIMITS.passwordMax,
    hint: `At least ${LIMITS.passwordMin} characters.`,
  },
  errors,
)}
<div class="actions"><button type="submit" class="primary">Create account</button></div></form>
<p class="alt">Already have an account? <a href="${esc(carry("/sign-in", flow))}">Sign in</a></p>`;
}

function createCompanyForm(oauthQuery: string | null, email: string, name: string, errors: Errors, message?: string): string {
  return `<div class="who">Signed in as <strong>${esc(email)}</strong>. You will be the owner of the new company.</div>
${errorSummary(errors, message)}<form method="post" action="/create-company" novalidate>
${hiddenQuery(oauthQuery)}
${input(
  {
    name: "name",
    label: "Company name",
    type: "text",
    autocomplete: "organization",
    value: name,
    minlength: LIMITS.companyMin,
    maxlength: LIMITS.companyMax,
    hint: "Shown to everyone in the company. You can invite people later.",
  },
  errors,
)}
<div class="actions"><button type="submit" class="primary">Create company</button>${
    oauthQuery ? "" : '<a class="button secondary" href="/account">Cancel</a>'
  }</div></form>`;
}

/** A URL-safe slug from the company name, with a random suffix so it is unique. */
export function companySlug(name: string): string {
  const base = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  const suffix = [...crypto.getRandomValues(new Uint8Array(4))].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${base || "company"}-${suffix}`;
}

/** Friendly wording for the errors Better Auth returns from sign-up. */
function signUpError(code: string | undefined): { errors: Errors; message?: string } {
  switch (code) {
    case "USER_ALREADY_EXISTS":
    case "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL":
      return { errors: { email: "An account with this email already exists. Sign in instead, or use another email." } };
    case "INVALID_EMAIL":
      return { errors: { email: "Enter a valid email address, like name@example.com." } };
    case "PASSWORD_TOO_SHORT":
      return { errors: { password: `Use at least ${LIMITS.passwordMin} characters.` } };
    case "PASSWORD_TOO_LONG":
      return { errors: { password: `Use at most ${LIMITS.passwordMax} characters.` } };
    default:
      return { errors: {}, message: "We couldn't create your account. Please try again." };
  }
}

const ROUTES = new Set([
  "/sign-in",
  "/sign-up",
  "/create-company",
  "/account",
  "/account/disconnect-app",
  "/sign-out",
  "/accept-invitation",
  "/oauth/select-company",
  "/oauth/consent",
]);
const INVITATION_UNUSABLE =
  "<p>This invitation can't be used. It may have expired or been used already, or it may be for a different email address than the one you are signed in with. Ask the person who invited you for a new link.</p>";
export const isAuthPage = (pathname: string) => ROUTES.has(pathname);

/** The invitation's email, if it is still pending and unexpired. Read from D1 through Better Auth's adapter. */
async function openInvitation(auth: Auth, id: string): Promise<{ email: string } | null> {
  const ctx = await auth.$context;
  const inv = await ctx.adapter.findOne<{ email: string; status: string; expiresAt: Date }>({ model: "invitation", where: [{ field: "id", value: id }] });
  if (!inv || inv.status !== "pending" || new Date(inv.expiresAt).getTime() <= Date.now()) return null;
  return { email: inv.email };
}

/**
 * What the pages may ask of the rest of the Worker. The pages never open a
 * database themselves; src/worker.ts passes these in (tests pass recorders).
 */
export type PageHooks = {
  /**
   * Puts a company on the shared tier in the tenants catalog
   * (src/data/tenant-registration.ts). Never changes an existing row.
   */
  registerTenant?(orgId: string): Promise<unknown>;
};

/**
 * Registers a company, but never lets a failure break the page: the company
 * and the sign-in still work, and /mcp answers 403 for it until it is
 * registered, as it always did. Logs the error's name only, no details.
 */
async function registerTenantQuietly(hooks: PageHooks, orgId: string): Promise<void> {
  if (!hooks.registerTenant) return;
  try {
    await hooks.registerTenant(orgId);
  } catch (err) {
    console.error(JSON.stringify({ event: "tenant_register_failed", orgId, error: err instanceof Error ? err.name : "unknown" }));
  }
}

export async function handleAuthPage(request: Request, url: URL, auth: Auth, env: Env, hooks: PageHooks = {}): Promise<Response | null> {
  if (!isAuthPage(url.pathname)) return null;
  // Let Better Auth finish starting up inside this request. Building it
  // starts async work; if a request ends without using it (GET /sign-in uses
  // no Better Auth call), that work never settles on Workers, and the next
  // session lookup in the same Worker instance waited for it forever.
  await auth.$context;
  const host = url.host;
  const isPost = request.method === "POST";
  // Actions only: a GET never signs out or disconnects anything.
  if ((url.pathname === "/sign-out" || url.pathname === "/account/disconnect-app") && !isPost) return null;
  if (isPost && !sameOrigin(request, env.BETTER_AUTH_URL)) {
    return page("Request refused", "<p>This form must be sent from Stockroom's own page. Go back and try again.</p>", host, 403);
  }
  const form = isPost ? await request.formData() : null;
  const field = (name: string) => (form?.get(name) ?? "").toString();
  const query = isPost ? field("oauth_query") : url.search.slice(1);
  const oauthQuery = await signedQuery(query, env.BETTER_AUTH_SECRET);
  const signInLink = `<div class="actions"><a class="button primary" href="${esc(withQuery("/sign-in", oauthQuery))}">Sign in</a></div>`;
  // A signed invitation (see invite-link.ts), from the link or carried
  // through sign-in and sign-up. Only its signature is trusted here: the
  // company, role and invited email come from the invitation row.
  const inviteRaw = isPost ? field("invite") : (url.searchParams.get("invite") ?? "");
  const inviteId = await verifyInvitation(env.BETTER_AUTH_SECRET, inviteRaw);
  const flow: Flow = { oauthQuery, invite: inviteId && !oauthQuery ? inviteRaw : null };

  const res = await (async (): Promise<Response | null> => {
    switch (url.pathname) {
      case "/sign-in": {
        const lead = oauthQuery
          ? "An app wants to connect to your Stockroom account. Sign in to continue. You will choose a company and approve access next."
          : flow.invite
            ? "Sign in with the email address your invitation was sent to. Next you can accept the invitation."
            : "Use the email and password for your Stockroom account.";
        if (!isPost) return page("Sign in to Stockroom", signInForm(flow, "", {}), host, 200, { lead });

        const email = field("email").trim();
        const password = field("password");
        const errors: Errors = {};
        if (!email) errors.email = "Enter your email.";
        if (!password) errors.password = "Enter your password.";
        if (Object.keys(errors).length) return page("Sign in to Stockroom", signInForm(flow, email, errors), host, 400, { lead });

        const reply = await auth.api.signInEmail({
          body: { email, password, ...(oauthQuery ? { oauth_query: oauthQuery } : {}) },
          headers: request.headers,
          asResponse: true,
        });
        if (reply.status === 401) {
          // Same message whether the email or the password was wrong. The form
          // comes back as 400: an HTML 401 would need a WWW-Authenticate
          // challenge, and this is a form, not HTTP authentication.
          return page("Sign in to Stockroom", signInForm(flow, email, {}, "Email or password is incorrect."), host, 400, { lead });
        }
        // From an invitation link: back to that invitation, never to creating a company.
        if (reply.ok && !oauthQuery) return redirect(flow.invite ? invitationPath(flow.invite) : "/account", reply.headers.getSetCookie());
        return followAuthReply(reply, host);
      }

      case "/sign-up": {
        const lead = oauthQuery
          ? "Create a Stockroom account to continue connecting the app. Next you will create your company."
          : flow.invite
            ? "Create your account to accept your invitation. You will join the company that invited you; you don't need to create one."
            : "Create your account. Next you will create your company.";
        if (!isPost) return page("Create your Stockroom account", signUpForm(flow, "", "", {}), host, 200, { lead });

        const name = field("name").trim();
        const email = field("email").trim();
        const password = field("password");
        const errors: Errors = {};
        if (!name) errors.name = "Enter your name.";
        else if (name.length > LIMITS.name) errors.name = `Use at most ${LIMITS.name} characters.`;
        if (!email) errors.email = "Enter your email.";
        else if (email.length > LIMITS.email || !EMAIL_RE.test(email)) errors.email = "Enter a valid email address, like name@example.com.";
        if (!password) errors.password = "Choose a password.";
        else if (password.length < LIMITS.passwordMin) errors.password = `Use at least ${LIMITS.passwordMin} characters.`;
        else if (password.length > LIMITS.passwordMax) errors.password = `Use at most ${LIMITS.passwordMax} characters.`;
        // The password is never sent back to the page.
        if (Object.keys(errors).length) return page("Create your Stockroom account", signUpForm(flow, name, email, errors), host, 400, { lead });
        if (flow.invite) {
          // Check the invitation before making an account for it: it must
          // still be open, and for the email typed here. Better Auth checks
          // both again when the invitation is accepted.
          const inv = await openInvitation(auth, inviteId!);
          if (!inv) return page("Invitation", INVITATION_UNUSABLE, host, 400);
          if (inv.email.toLowerCase() !== email.toLowerCase()) {
            return page(
              "Create your Stockroom account",
              signUpForm(flow, name, email, { email: "Use the email address this invitation was sent to." }),
              host,
              400,
              { lead },
            );
          }
        }

        const reply = await auth.api.signUpEmail({ body: { name, email, password }, headers: request.headers, asResponse: true });
        if (!reply.ok) {
          const data = (await reply.json().catch(() => null)) as { code?: string } | null;
          const problem = signUpError(data?.code);
          return page("Create your Stockroom account", signUpForm(flow, name, email, problem.errors, problem.message), host, reply.status, { lead });
        }
        // From an invitation link: on to accepting it, not to creating a company.
        if (flow.invite) return redirect(invitationPath(flow.invite), reply.headers.getSetCookie());
        return redirect(withQuery("/create-company", oauthQuery), reply.headers.getSetCookie());
      }

      case "/create-company": {
        const session = await auth.api.getSession({ headers: request.headers });
        if (!session) return redirect(withQuery("/sign-in", oauthQuery));
        const lead = "A company holds your stock and sales data. Only its members can see it.";
        if (!isPost) return page("Create your company", createCompanyForm(oauthQuery, session.user.email, "", {}) + switchAccount(oauthQuery), host, 200, { lead });

        const name = field("name").trim().replace(/\s+/g, " ");
        const errors: Errors = {};
        if (name.length < LIMITS.companyMin) errors.name = `Enter a company name of at least ${LIMITS.companyMin} characters.`;
        else if (name.length > LIMITS.companyMax) errors.name = `Use at most ${LIMITS.companyMax} characters.`;
        if (Object.keys(errors).length) return page("Create your company", createCompanyForm(oauthQuery, session.user.email, name, errors), host, 400, { lead });

        // The slug is made here, never taken from the form. Better Auth makes
        // the signed-in user the company's owner.
        const reply = await auth.api.createOrganization({ body: { name, slug: companySlug(name) }, headers: request.headers, asResponse: true });
        const data = (await reply.json().catch(() => null)) as { id?: string } | null;
        if (!reply.ok || !data?.id) {
          return page(
            "Create your company",
            createCompanyForm(oauthQuery, session.user.email, name, {}, "We couldn't create the company. Please try again."),
            host,
            reply.ok ? 500 : reply.status,
            { lead },
          );
        }
        // The creator is its owner: put the new company on the shared tier
        // now, so an app can use it as soon as it connects.
        await registerTenantQuietly(hooks, data.id);
        // During an app connection, go straight on to choosing the company.
        if (oauthQuery) return redirect(`/oauth/select-company?${oauthQuery}`, reply.headers.getSetCookie());
        return redirect(`/account?created=${encodeURIComponent(data.id)}`, reply.headers.getSetCookie());
      }

      case "/account": {
        const session = await auth.api.getSession({ headers: request.headers });
        if (!session) return redirect("/sign-in");
        const companies = await listMemberships(env.AUTH_DB, session.user.id);
        // The banner names a company only if it is one of this user's own.
        const created = companies.find((c) => c.orgId === url.searchParams.get("created"));
        const joined = companies.find((c) => c.orgId === url.searchParams.get("joined"));
        const disconnected = url.searchParams.get("disconnected") === "1";
        // Apps connected to this person's account, one row per app and company.
        // The client is shown by its ID, as on the consent page: a registered
        // name is self-chosen and proves nothing.
        const apps = await listConnectedApps(env.AUTH_DB, session.user.id);
        const appList = apps.length
          ? `<ul class="companies">${apps
              .map(
                (a) =>
                  `<li><strong>${esc(a.companyName ?? "A company you no longer belong to")}</strong><span class="hint">App (client ID) <code>${esc(a.clientId)}</code>${a.connectedOn ? ` · connected ${esc(a.connectedOn)}` : ""}</span>
  <form method="post" action="/account/disconnect-app"><input type="hidden" name="consent" value="${esc(a.consentId)}"><button type="submit" class="secondary">Disconnect</button></form></li>`,
              )
              .join("")}</ul>`
          : `<p>No apps are connected to your account.</p>`;
        const list = companies.length
          ? `<ul class="companies">${companies
              .map(
                (c) =>
                  `<li><strong>${esc(c.name)}</strong> <span class="role">· ${esc(c.role)}</span><span class="hint">Company ID <code>${esc(c.orgId)}</code></span></li>`,
              )
              .join("")}</ul>`
          : `<p>You don't belong to any company yet.</p>`;
        return page(
          "Your account",
          `${disconnected ? `<div class="success" role="status">The app was disconnected. It can no longer use your account in that company.</div>` : ""}${created ? `<div class="success" role="status">Created <strong>${esc(created.name)}</strong>. You are its owner.</div>` : ""}${joined ? `<div class="success" role="status">You joined <strong>${esc(joined.name)}</strong> as ${esc(joined.role)}. When you connect an app, choose this company.</div>` : ""}
  <dl class="facts"><dt>Name</dt><dd>${esc(session.user.name)}</dd><dt>Email</dt><dd>${esc(session.user.email)}</dd></dl>
  <h2 class="label">Your companies</h2>${list}
  <h2 class="label">Connected apps</h2>${appList}
  <p class="hint">Disconnecting an app stops it on its next request in that company. Signing out ends this browser session only; connected apps keep working until you disconnect them.</p>
  <form method="post" action="/sign-out"><div class="actions"><a class="button primary" href="/create-company">Create a company</a>
  <button type="submit" class="secondary">Sign out</button>
  <button type="submit" name="apps" value="disconnect" class="secondary">Sign out and disconnect all apps</button></div></form>`,
          host,
          200,
          { wide: true },
        );
      }

      case "/accept-invitation": {
        // The link an admin gets from invite_member. Accepting needs both the
        // signed link and being signed in with the invited email. The link's
        // signature is checked here; Better Auth checks the invitation is
        // still pending and unexpired, and that it is for this user's email.
        if (!inviteId) return page("Invitation", INVITATION_UNUSABLE, host, 400);
        const session = await auth.api.getSession({ headers: request.headers });
        const toInvite = `?invite=${encodeURIComponent(inviteRaw)}`;
        if (!session) {
          // No company name or inviter before sign-in: the link alone reveals nothing.
          return page(
            "Join a company on Stockroom",
            `<p>Sign in, or create an account, with the email address this invitation was sent to. You will come straight back here to accept it. You don't need to create a company.</p>
  <div class="actions"><a class="button primary" href="${esc(`/sign-in${toInvite}`)}">Sign in</a> <a class="button secondary" href="${esc(`/sign-up${toInvite}`)}">Create an account</a></div>`,
            host,
            200,
          );
        }
        // Signed in, but the invitation can't be used by this account: offer
        // to sign out and come back to it with the right one.
        const unusable = () =>
          page(
            "Invitation",
            `${INVITATION_UNUSABLE}
  <div class="who">Signed in as <strong>${esc(session.user.email)}</strong></div>
  <form method="post" action="/sign-out">${hiddenInvite(inviteRaw)}
  <div class="actions"><button type="submit" class="secondary">Sign out and use another account</button> <a class="button secondary" href="/account">Your account</a></div></form>`,
            host,
            400,
          );
        if (isPost) {
          const accepted = await auth.api
            .acceptInvitation({ headers: request.headers, body: { invitationId: inviteId } })
            .catch(() => null);
          if (!accepted) return unusable();
          return redirect(`/account?joined=${encodeURIComponent(accepted.member.organizationId)}`);
        }
        const inv = await auth.api.getInvitation({ headers: request.headers, query: { id: inviteId } }).catch(() => null);
        if (!inv) return unusable();
        return page(
          `Join ${inv.organizationName}`,
          `<p><strong>${esc(inv.inviterEmail)}</strong> invited you (<strong>${esc(session.user.email)}</strong>) to join <strong>${esc(inv.organizationName)}</strong> on Stockroom as <strong>${esc(String(inv.role))}</strong>.</p>
  <p class="hint">You can then connect apps to this company's data. Your other companies are not affected.</p>
  <form method="post" action="/accept-invitation">${hiddenInvite(inviteRaw)}
  <div class="actions"><button type="submit" class="primary">Accept and join</button> <a class="button secondary" href="/account">Not now</a></div></form>`,
          host,
          200,
        );
      }

      case "/account/disconnect-app": {
        const session = await auth.api.getSession({ headers: request.headers });
        if (!session) return redirect("/sign-in");
        // Only one of this person's own consents; any other ID changes nothing.
        if (!(await disconnectApp(env.AUTH_DB, session.user.id, field("consent")))) {
          return page("Not available", "<p>That app connection isn't one of yours, or it was already disconnected.</p>", host, 404);
        }
        return redirect("/account?disconnected=1");
      }

      case "/sign-out": {
        // "Sign out and disconnect all apps": revoke every app grant first,
        // while the session still says whose they are. Plain sign-out ends
        // only this browser session (Better Auth deletes the session row).
        if (field("apps") === "disconnect") {
          const session = await auth.api.getSession({ headers: request.headers });
          if (session) await disconnectAllApps(env.AUTH_DB, session.user.id);
        }
        const reply = await auth.api.signOut({ headers: request.headers, asResponse: true });
        // During an app connection, back to signing in for the same connection.
        if (oauthQuery) return redirect(withQuery("/sign-in", oauthQuery), reply.headers.getSetCookie());
        // Signing out from an invitation goes back to signing in for it.
        return redirect(inviteId ? `/sign-in?invite=${encodeURIComponent(inviteRaw)}` : "/sign-in", reply.headers.getSetCookie());
      }

      case "/oauth/select-company": {
        if (!oauthQuery) return page("Link expired", "<p>This link is no longer valid. Please start again from the app.</p>", host, 400);
        const session = await auth.api.getSession({ headers: request.headers });
        if (!session) return page("Sign in first", "<p>Sign in to choose a company.</p>" + signInLink, host, 401);
        const companies = await listMemberships(env.AUTH_DB, session.user.id);

        if (!isPost) {
          if (companies.length === 0) {
            return page(
              "No company yet",
              `<p>Your account doesn't belong to any company yet, so there is nothing to connect. If someone invited you to their company, open the invitation link they gave you and accept it, then connect again. Otherwise, create a company to continue.</p>
  <div class="actions"><a class="button primary" href="${esc(withQuery("/create-company", oauthQuery))}">Create a company</a></div>${switchAccount(oauthQuery)}`,
              host,
              403,
            );
          }
          const options = companies
            .map(
              (c, i) =>
                `<label class="choice"><input type="radio" name="organizationId" value="${esc(c.orgId)}"${i === 0 ? " checked" : ""}><span><strong>${esc(c.name)}</strong><small>Your role: ${esc(c.role)}</small></span></label>`,
            )
            .join("\n");
          return page(
            "Choose a company",
            `<div class="who">Signed in as <strong>${esc(session.user.email)}</strong></div>
  <form method="post" action="/oauth/select-company">
  ${hiddenQuery(oauthQuery)}
  <fieldset><legend>Company</legend>
  ${options}</fieldset>
  <div class="actions"><button type="submit" class="primary">Continue</button></div></form>${switchAccount(oauthQuery)}`,
            host,
            200,
            {
              lead: "An app wants to connect to your Stockroom account. Choose the company it will work in. It will only see that company's data, and you can connect again to choose another.",
            },
          );
        }

        // The submitted ID is only a choice. It is accepted only if it is one
        // of this user's current memberships in D1; Better Auth's setActive
        // checks again, and consentReferenceId checks a third time.
        const chosen = field("organizationId");
        const chosenRole = chosen ? await currentRole(env.AUTH_DB, chosen, session.user.id) : null;
        if (!chosen || chosenRole === null) {
          return page("Not available", "<p>You can only choose a company you belong to.</p>", host, 403);
        }
        const setReply = await auth.api.setActiveOrganization({
          body: { organizationId: chosen },
          headers: request.headers,
          asResponse: true,
        });
        if (!setReply.ok) return page("Not available", "<p>You can only choose a company you belong to.</p>", host, 403);
        // A company created before registration was automatic has no catalog
        // row yet. Only its owner (current role in D1) registers it here; an
        // admin or member never adds a company to the catalog.
        if (hasOwnerRole(chosenRole)) await registerTenantQuietly(hooks, chosen);

        // Continue with the session cookie Better Auth just refreshed.
        const headers = new Headers(request.headers);
        const refreshed = setReply.headers.getSetCookie();
        if (refreshed.length > 0) headers.set("cookie", mergeCookies(request.headers.get("cookie") ?? "", refreshed));
        const reply = await auth.api.oauth2Continue({
          body: { postLogin: true, oauth_query: oauthQuery },
          headers,
          asResponse: true,
        });
        const res = await followAuthReply(reply, host);
        for (const c of refreshed) res.headers.append("set-cookie", c);
        return res;
      }

      case "/oauth/consent": {
        if (!oauthQuery) return page("Link expired", "<p>This link is no longer valid. Please start again from the app.</p>", host, 400);
        const session = await auth.api.getSession({ headers: request.headers });
        if (!session) return page("Sign in first", "<p>Sign in to continue.</p>" + signInLink, host, 401);

        if (!isPost) {
          const params = new URLSearchParams(oauthQuery);
          const orgId = session.session.activeOrganizationId;
          const company = orgId ? (await listMemberships(env.AUTH_DB, session.user.id)).find((c) => c.orgId === orgId) : undefined;
          if (!company) return page("Choose a company first", "<p>Please start again from the app.</p>", host, 403);
          // The client is shown by its ID, not by the name it registered with:
          // anyone can register a client (DCR) and call it anything, so a
          // self-chosen name proves nothing. The ID is generated by this server.
          // The return address is shown too: Better Auth has already matched it
          // exactly against the client's registered redirect URIs, and it is
          // where the authorization code will be sent.
          let returnTo = "unknown";
          try {
            const back = new URL(params.get("redirect_uri") ?? "");
            // Custom-scheme (native app) URIs have no web origin.
            returnTo = back.origin !== "null" ? back.origin : `${back.protocol}${back.host ? `//${back.host}` : ""}`;
          } catch {}
          return page(
            "Allow access?",
            `<dl class="facts"><dt>App (client ID)</dt><dd><code>${esc(params.get("client_id") ?? "unknown")}</code></dd>
  <dt>Company</dt><dd><strong>${esc(company.name)}</strong></dd>
  <dt>Signed in as</dt><dd>${esc(session.user.email)}</dd>
  <dt>Access asked for</dt><dd><code>${esc(params.get("scope") ?? "")}</code></dd>
  <dt>Returns to</dt><dd><code>${esc(returnTo)}</code></dd></dl>
  <p>If you allow it, the app can act for you in this company only. Deny if you don't recognise the client ID or the return address.</p>
  <form method="post" action="/oauth/consent">
  ${hiddenQuery(oauthQuery)}
  <div class="actions"><button type="submit" name="accept" value="yes" class="primary">Allow</button>
  <button type="submit" name="accept" value="no" class="secondary">Deny</button></div></form>${switchAccount(oauthQuery)}`,
            host,
            200,
            { lead: "An app is asking to act for you. Check the details below before you answer.", wide: true },
          );
        }
        const reply = await auth.api.oauth2Consent({
          body: { accept: field("accept") === "yes", oauth_query: oauthQuery },
          headers: request.headers,
          asResponse: true,
        });
        return followAuthReply(reply, host);
      }
    }
    return null;
  })();
  return allowCallback(res, oauthQuery);
}

/** Applies Set-Cookie values to a Cookie header (name=value pairs only). */
function mergeCookies(cookieHeader: string, setCookies: string[]): string {
  const jar = new Map<string, string>();
  for (const part of cookieHeader.split(/;\s*/).filter(Boolean)) {
    const i = part.indexOf("=");
    if (i > 0) jar.set(part.slice(0, i), part.slice(i + 1));
  }
  for (const c of setCookies) {
    const pair = c.split(";")[0] ?? "";
    const i = pair.indexOf("=");
    if (i > 0) jar.set(pair.slice(0, i), pair.slice(i + 1));
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
}
