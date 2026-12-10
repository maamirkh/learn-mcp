// The small pages a person sees while connecting Claude or ChatGPT:
//   /sign-in         sign in, or create an account (and sign out, if already signed in)
//   /select-company  pick the company to connect for (skipped with one company)
//   /consent         approve or deny the connector
//   /return-host     JSON: the verified "you'll return to" host for the pages above
//
// Better Auth redirects here with a signed `oauth_query` in the URL. Each page
// sends that query back with its API call, so Better Auth can carry on with the
// same authorization request and finally redirect to Claude or ChatGPT.
//
// Everything is inline (no external fonts, scripts or images), allowed by a
// per-response nonce in the Content-Security-Policy. Nothing from the URL is
// put into the HTML on the server, so the raw page names no other site. The
// "you'll return to" host is fetched after the page loads, from /return-host,
// which shows it only after checking the redirect URI against a registered
// client (below). The script only ever sets textContent, so a crafted link
// can't inject markup.

import { env } from "cloudflare:workers";
import { isAllowedRedirectUri } from "./auth-options";

const STYLES = `
:root {
  color-scheme: light dark;
  --bg: #f4f6f8; --card: #ffffff; --text: #18212b; --muted: #5b6672; --border: #d6dce2;
  --brand: #0f6b5c; --brand-hover: #0b5649; --brand-text: #ffffff; --focus: #2b7de9;
  --danger: #b42318; --danger-bg: #fef3f2; --ok-bg: #ecfdf3; --ok: #067647; --field: #ffffff;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0f1418; --card: #182027; --text: #e8edf1; --muted: #9aa6b1; --border: #2c3741;
    --brand: #3fb59b; --brand-hover: #5cc8b0; --brand-text: #08201a; --focus: #7cb4ff;
    --danger: #ff8a7d; --danger-bg: #2a1614; --ok-bg: #12261c; --ok: #6fd3a0; --field: #10171c;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0; min-height: 100vh; background: var(--bg); color: var(--text);
  font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  display: flex; flex-direction: column; align-items: center; padding: 32px 16px;
}
.brand { display: flex; align-items: center; gap: 10px; font-weight: 650; font-size: 1.15rem; margin-bottom: 20px; }
.brand svg { width: 32px; height: 32px; }
main.card {
  width: 100%; max-width: 420px; background: var(--card); border: 1px solid var(--border);
  border-radius: 14px; padding: 28px 24px; box-shadow: 0 1px 2px rgb(0 0 0 / 5%), 0 8px 24px rgb(0 0 0 / 6%);
}
h1 { font-size: 1.4rem; line-height: 1.25; margin: 0 0 6px; }
.lead { color: var(--muted); margin: 0 0 20px; }
.context { background: var(--ok-bg); color: var(--ok); border-radius: 8px; padding: 8px 12px; font-size: .9rem; margin: 0 0 18px; }
label, legend { display: block; font-weight: 600; font-size: .92rem; margin: 0 0 6px; }
.field { margin-bottom: 16px; }
.hint { color: var(--muted); font-size: .85rem; margin: 6px 0 0; }
.field-error { color: var(--danger); font-size: .85rem; margin: 6px 0 0; }
input[type=text], input[type=email], input[type=password] {
  width: 100%; padding: 11px 12px; font: inherit; color: var(--text); background: var(--field);
  border: 1px solid var(--border); border-radius: 8px;
}
input[aria-invalid=true] { border-color: var(--danger); }
.password-row { display: flex; gap: 8px; }
.password-row input { flex: 1; min-width: 0; }
button { font: inherit; cursor: pointer; border-radius: 8px; }
.btn { width: 100%; padding: 11px 16px; border: 1px solid transparent; font-weight: 600;
  display: inline-flex; align-items: center; justify-content: center; gap: 8px; }
.btn-primary { background: var(--brand); color: var(--brand-text); }
.btn-primary:hover:not(:disabled) { background: var(--brand-hover); }
.btn-secondary { background: transparent; color: var(--text); border-color: var(--border); }
.btn-small { width: auto; padding: 8px 12px; font-size: .9rem; }
.btn-link { background: none; border: none; padding: 0; color: var(--brand); font-weight: 600; text-decoration: underline; }
button:disabled { opacity: .65; cursor: progress; }
:focus-visible { outline: 3px solid var(--focus); outline-offset: 2px; }
.actions { display: grid; gap: 10px; margin-top: 8px; }
.alert { background: var(--danger-bg); color: var(--danger); border-radius: 8px; padding: 10px 12px; font-size: .92rem; margin: 0 0 16px; }
.alert:empty { display: none; }
.switch { text-align: center; color: var(--muted); font-size: .92rem; margin: 18px 0 0; }
.session-bar { display: flex; align-items: center; justify-content: space-between; gap: 12px;
  border-top: 1px solid var(--border); margin-top: 22px; padding-top: 16px; font-size: .9rem; color: var(--muted); }
.session-bar strong { color: var(--text); font-weight: 600; overflow-wrap: anywhere; }
.session-bar .btn-small { white-space: nowrap; flex-shrink: 0; }
fieldset { border: none; padding: 0; margin: 0 0 16px; }
.option { display: flex; align-items: center; gap: 10px; padding: 12px; border: 1px solid var(--border);
  border-radius: 8px; margin-bottom: 8px; cursor: pointer; }
.option:has(input:checked) { border-color: var(--brand); box-shadow: 0 0 0 1px var(--brand); }
.option input { width: 18px; height: 18px; accent-color: var(--brand); }
.option-name { flex: 1; }
.company-box { border: 1px solid var(--border); border-left: 4px solid var(--brand); border-radius: 8px;
  padding: 12px 14px; margin: 0 0 18px; }
.company-label { margin: 0; font-size: .8rem; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); }
.company-name { margin: 2px 0 0; font-size: 1.1rem; font-weight: 650; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.company-box .hint { margin-top: 4px; }
.badge { display: inline-block; font-size: .75rem; font-weight: 650; line-height: 1; padding: 5px 8px; border-radius: 999px;
  border: 1px solid var(--border); color: var(--muted); }
.badge-admin { background: var(--ok-bg); color: var(--ok); border-color: transparent; }
ul.access { margin: 0 0 20px; padding-left: 20px; }
ul.access li { margin-bottom: 6px; }
.spinner { width: 16px; height: 16px; border: 2px solid currentColor; border-right-color: transparent;
  border-radius: 50%; animation: spin .7s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .spinner { animation: none; border-right-color: currentColor; opacity: .6; } }
footer { color: var(--muted); font-size: .8rem; margin-top: 20px; text-align: center; }
.visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
[hidden] { display: none !important; }
`;

// A simple stacked-boxes mark, drawn inline so no image request is needed.
const LOGO = `<svg viewBox="0 0 32 32" aria-hidden="true" focusable="false">
<rect x="2" y="2" width="28" height="28" rx="7" fill="#0f6b5c"/>
<path d="M9 12.5 16 9l7 3.5-7 3.5z" fill="#bfeee2"/>
<path d="M9 16.5l7 3.5 7-3.5M9 20.5l7 3.5 7-3.5" fill="none" stroke="#ffffff" stroke-width="1.8" stroke-linejoin="round"/>
</svg>`;

// Shared browser code for every page.
const COMMON_SCRIPT = `
const oauthQuery = location.search.slice(1);
const $ = (id) => document.getElementById(id);

// Friendly words for Better Auth's error codes and the HTTP statuses we expect.
function friendlyError(status, data) {
  const code = (data && data.code) || "";
  if (status === 429) return "Too many attempts. Wait a minute, then try again.";
  if (code === "INVALID_EMAIL_OR_PASSWORD") return "That email and password don't match an account.";
  if (code.startsWith("USER_ALREADY_EXISTS")) return "An account with this email already exists. Sign in instead.";
  if (code === "PASSWORD_TOO_SHORT") return "Use a password of at least 12 characters.";
  if (code === "PASSWORD_TOO_LONG") return "Use a password of at most 128 characters.";
  if (code === "INVALID_EMAIL") return "Enter a valid email address.";
  if (status === 401) return "Your sign-in has expired. Sign in again.";
  if (status === 403) return (data && data.message) || "You can't do that.";
  return (data && (data.message || data.error_description)) || "Something went wrong. Please try again.";
}

async function call(path, body) {
  let response;
  try {
    response = await fetch("/api/auth" + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify({ ...body, oauth_query: oauthQuery }),
      credentials: "same-origin",
    });
  } catch {
    throw new Error("Can't reach Stockroom. Check your connection and try again.");
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(friendlyError(response.status, data));
  return data;
}

// Better Auth answers with { redirect: true, url } when the flow moves on.
const follow = (data) => { if (data && data.url) location.assign(data.url); };

function showError(message) {
  const box = $("error");
  box.textContent = message || "";
  if (message) box.focus();
}

// Puts a button into its loading state and back again.
function setBusy(button, busy, busyLabel) {
  if (!button.dataset.label) button.dataset.label = button.textContent;
  button.disabled = busy;
  button.setAttribute("aria-busy", busy ? "true" : "false");
  button.replaceChildren();
  if (busy) {
    const spinner = document.createElement("span");
    spinner.className = "spinner";
    spinner.setAttribute("aria-hidden", "true");
    button.append(spinner, document.createTextNode(busyLabel));
  } else {
    button.append(document.createTextNode(button.dataset.label));
  }
}

// "You'll return to <the app>": asked from the server after the page loads,
// like the session context. The server answers with a host only when the
// redirect URI is an allowed callback registered for this client, and "" for
// anything else. Anyone can craft a link with any redirect_uri, so the page
// never shows the URL's own value. The host is not in the page's HTML.
// Display only: /return-host authorizes nothing and never redirects.
async function returnHost() {
  const params = new URLSearchParams(location.search);
  const query = new URLSearchParams({
    client_id: params.get("client_id") || "",
    redirect_uri: params.get("redirect_uri") || "",
  });
  try {
    const response = await fetch("/return-host?" + query, { credentials: "same-origin" });
    if (!response.ok) return "";
    const body = await response.json();
    return typeof body.host === "string" ? body.host : "";
  } catch {
    return "";
  }
}

// The signed-in bar with a sign-out button, on pages that need a session.
// The signed-in person, their companies with roles, and the active company,
// all decided on the server (GET /session-context). Fills the sign-out bar.
// Returns null when nobody is signed in.
async function loadContext() {
  let context = null;
  try {
    const response = await fetch("/session-context", { credentials: "same-origin" });
    if (response.ok) context = await response.json();
  } catch {}
  if (!context || !context.user) return null;
  $("session-who").textContent = context.user.email;
  $("session-bar").hidden = false;
  return context;
}
const showSession = loadContext;

const ROLE_LABELS = { admin: "Admin", member: "Member" };
const ROLE_HELP = {
  admin: "As an admin, you can also see who is in this company.",
  member: "As a member, you can read this company's sales data.",
};
function roleBadge(role) {
  const badge = document.createElement("span");
  badge.className = "badge badge-" + role;
  badge.textContent = ROLE_LABELS[role] || role;
  return badge;
}

// Fills the "Connecting for" box, or hides it when there is no company yet.
function showCompany(company) {
  const box = $("company-box");
  if (!box) return;
  if (!company) { box.hidden = true; return; }
  $("company-name").textContent = company.name;
  const role = $("company-role");
  role.className = "badge badge-" + company.role;
  role.textContent = ROLE_LABELS[company.role] || company.role;
  $("company-role-help").textContent = ROLE_HELP[company.role] || "";
  box.hidden = false;
}

async function signOut(button) {
  setBusy(button, true, "Signing out…");
  try {
    // POST, same origin, with the session cookie: Better Auth deletes the
    // session in its database and clears the cookie. The oauth_query is kept
    // in the URL so another person can sign in and carry on connecting.
    const response = await fetch("/api/auth/sign-out", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      credentials: "same-origin",
    });
    if (!response.ok) throw new Error();
    location.assign("/sign-in" + location.search);
  } catch {
    setBusy(button, false);
    showError("Couldn't sign out. Please try again.");
  }
}
const signOutButton = $("sign-out");
if (signOutButton) signOutButton.addEventListener("click", () => signOut(signOutButton));
`;

const SESSION_BAR = `<div class="session-bar" id="session-bar" hidden>
  <span>Signed in as <strong id="session-who"></strong></span>
  <button type="button" class="btn btn-secondary btn-small" id="sign-out">Sign out</button>
</div>`;

function page(title: string, body: string, script: string): Response {
  // A fresh nonce per response lets our inline script and style run while the
  // Content-Security-Policy blocks every other script.
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${title} · Stockroom</title>
<style nonce="${nonce}">${STYLES}</style>
</head>
<body>
<div class="brand">${LOGO}<span>Stockroom</span></div>
<main class="card">
<p class="alert" id="error" role="alert" tabindex="-1"></p>
${body}
${SESSION_BAR}
</main>
<footer>Stockroom connects your sales data to Claude and ChatGPT.</footer>
<script nonce="${nonce}">${COMMON_SCRIPT}
${script}</script>
</body>
</html>`;
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

const signInPage = () =>
  page(
    "Sign in",
    `<h1 id="heading">Sign in to Stockroom</h1>
<p class="lead" id="lead">Use your Stockroom account to continue.</p>
<p class="context" id="context" hidden></p>
<div id="signed-in" hidden>
  <p>You're already signed in. Close this tab, or sign out to use a different account.</p>
</div>
<form id="form" novalidate>
  <div class="field" id="name-field" hidden>
    <label for="name">Full name</label>
    <input id="name" name="name" type="text" autocomplete="name" maxlength="100" aria-describedby="name-error">
    <p class="field-error" id="name-error" hidden></p>
  </div>
  <div class="field">
    <label for="email">Email</label>
    <input id="email" name="email" type="email" autocomplete="email" inputmode="email" required aria-describedby="email-error">
    <p class="field-error" id="email-error" hidden></p>
  </div>
  <div class="field">
    <label for="password">Password</label>
    <div class="password-row">
      <input id="password" name="password" type="password" autocomplete="current-password" required minlength="12" maxlength="128" aria-describedby="password-hint password-error">
      <button type="button" class="btn btn-secondary btn-small" id="toggle-password" aria-controls="password" aria-pressed="false">Show</button>
    </div>
    <p class="hint" id="password-hint">At least 12 characters.</p>
    <p class="field-error" id="password-error" hidden></p>
  </div>
  <div class="actions">
    <button type="submit" class="btn btn-primary" id="submit">Sign in</button>
  </div>
</form>
<p class="switch" id="switch-row"><span id="switch-text">New to Stockroom?</span> <button type="button" class="btn-link" id="switch">Create an account</button></p>`,
    `
let mode = "sign-in";
const form = $("form");
const submit = $("submit");

returnHost().then((host) => {
  if (!host) return;
  $("context").textContent = "When you're done here, you'll return to " + host + ".";
  $("context").hidden = false;
});

function setMode(next) {
  mode = next;
  const signUp = mode === "sign-up";
  $("heading").textContent = signUp ? "Create your Stockroom account" : "Sign in to Stockroom";
  $("lead").textContent = signUp
    ? "Your account comes with its own company workspace."
    : "Use your Stockroom account to continue.";
  $("name-field").hidden = !signUp;
  $("password").autocomplete = signUp ? "new-password" : "current-password";
  submit.textContent = signUp ? "Create account" : "Sign in";
  submit.dataset.label = submit.textContent;
  $("switch-text").textContent = signUp ? "Already have an account?" : "New to Stockroom?";
  $("switch").textContent = signUp ? "Sign in" : "Create an account";
  clearErrors();
  showError("");
  (signUp ? $("name") : $("email")).focus();
}
$("switch").addEventListener("click", () => setMode(mode === "sign-in" ? "sign-up" : "sign-in"));

$("toggle-password").addEventListener("click", (event) => {
  const input = $("password");
  const show = input.type === "password";
  input.type = show ? "text" : "password";
  event.currentTarget.textContent = show ? "Hide" : "Show";
  event.currentTarget.setAttribute("aria-pressed", String(show));
});

function fieldError(id, message) {
  const input = $(id), error = $(id + "-error");
  input.setAttribute("aria-invalid", message ? "true" : "false");
  error.textContent = message || "";
  error.hidden = !message;
}
function clearErrors() { for (const id of ["name", "email", "password"]) fieldError(id, ""); }

// Checks in the browser for quick feedback. The server checks again.
function validate(values) {
  clearErrors();
  let first = null;
  const fail = (id, message) => { fieldError(id, message); first = first || id; };
  if (mode === "sign-up" && !values.name) fail("name", "Enter your name.");
  if (!values.email) fail("email", "Enter your email address.");
  else if (!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(values.email)) fail("email", "Enter a valid email address, like name@company.com.");
  if (!values.password) fail("password", "Enter your password.");
  else if (mode === "sign-up" && values.password.length < 12) fail("password", "Use at least 12 characters.");
  else if (values.password.length > 128) fail("password", "Use at most 128 characters.");
  if (first) $(first).focus();
  return !first;
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  showError("");
  const values = {
    name: $("name").value.trim(),
    email: $("email").value.trim(),
    password: $("password").value,
  };
  if (!validate(values)) return;
  setBusy(submit, true, mode === "sign-up" ? "Creating account…" : "Signing in…");
  try {
    const data = mode === "sign-up"
      ? await call("/sign-up/email", values)
      : await call("/sign-in/email", { email: values.email, password: values.password });
    if (data && data.url) return follow(data);
    // Signed in outside a connection (no Claude or ChatGPT request waiting).
    setBusy(submit, false);
    await showSignedIn();
  } catch (error) {
    setBusy(submit, false);
    showError(error.message);
  }
});

// Visiting /sign-in while already signed in, with no connection in progress:
// show who is signed in and offer sign-out instead of the form.
async function showSignedIn() {
  const session = await showSession();
  if (!session || oauthQuery) return;
  form.hidden = true;
  $("switch-row").hidden = true;
  $("signed-in").hidden = false;
  $("heading").textContent = "You're signed in";
  $("lead").textContent = "This browser is signed in to Stockroom.";
}
showSignedIn();
`,
  );

// "Connecting for <company> · <role>": the box both pages use. The script
// fills it from /session-context, which reads the session and D1 on the server.
const COMPANY_BOX = `<section class="company-box" id="company-box" aria-live="polite" hidden>
  <p class="company-label">Connecting for</p>
  <p class="company-name"><span id="company-name"></span> <span class="badge" id="company-role"></span></p>
  <p class="hint" id="company-role-help"></p>
</section>`;

const selectCompanyPage = () =>
  page(
    "Choose a company",
    `<h1>Choose a company</h1>
<p class="lead">Which company are you connecting for? The connector will only see that company's data.</p>
${COMPANY_BOX}
<form id="form" novalidate>
  <fieldset>
    <legend class="visually-hidden">Company</legend>
    <div id="companies" aria-busy="true"><p class="hint">Loading your companies…</p></div>
  </fieldset>
  <div class="actions">
    <button type="submit" class="btn btn-primary" id="continue" disabled>Continue</button>
  </div>
</form>`,
    `
const list = $("companies"), button = $("continue");
let companies = [];

// The box follows the radio button, using the role the server sent for that
// company. The server re-checks the choice when Continue is pressed.
function updateBox() {
  const chosen = document.querySelector("input[name=company]:checked");
  showCompany(companies.find((c) => chosen && c.id === chosen.value) || null);
}

loadContext().then((context) => {
  list.replaceChildren();
  list.setAttribute("aria-busy", "false");
  if (!context) return showError("Your sign-in has expired. Sign in again.");
  companies = context.companies;
  if (!companies.length) {
    const empty = document.createElement("p");
    empty.textContent = "You don't belong to any company yet. Ask a company admin to add you.";
    list.append(empty);
    return;
  }
  companies.forEach((company, index) => {
    const label = document.createElement("label");
    label.className = "option";
    const input = document.createElement("input");
    input.type = "radio";
    input.name = "company";
    input.value = company.id;
    input.checked = context.active ? company.id === context.active.id : index === 0;
    input.addEventListener("change", updateBox);
    const name = document.createElement("span");
    name.className = "option-name";
    name.textContent = company.name;
    label.append(input, name, roleBadge(company.role));
    list.append(label);
  });
  updateBox();
  button.disabled = false;
});

$("form").addEventListener("submit", async (event) => {
  event.preventDefault();
  showError("");
  const chosen = document.querySelector("input[name=company]:checked");
  if (!chosen) return showError("Choose a company to continue.");
  setBusy(button, true, "Continuing…");
  try {
    await call("/organization/set-active", { organizationId: chosen.value });
    follow(await call("/oauth2/continue", { postLogin: true }));
  } catch (error) {
    setBusy(button, false);
    showError(error.message);
  }
});
`,
  );

const consentPage = () =>
  page(
    "Allow access",
    `<h1>Allow access to Stockroom?</h1>
<p class="lead" id="lead">An app wants to use your Stockroom account.</p>
${COMPANY_BOX}
<ul class="access">
  <li>Read this company's sales data. The app can only read it, never change it.</li>
  <li>See your name and role in this company. Admins can also list the company's members.</li>
  <li>Keep access until you remove the connector in that app.</li>
</ul>
<div class="actions">
  <button type="button" class="btn btn-primary" id="allow">Allow</button>
  <button type="button" class="btn btn-secondary" id="deny">Deny</button>
</div>`,
    `
returnHost().then((host) => {
  if (host) $("lead").textContent = "The app at " + host + " wants to use your Stockroom account. After you choose, you'll return there.";
});

// The company named here is the one the server will put in the access token
// (same rule, decided on the server). If it can't name one, don't offer Allow.
loadContext().then((context) => {
  if (!context) return showError("Your sign-in has expired. Sign in again.");
  if (!context.active) {
    $("allow").disabled = true;
    return showError("We couldn't confirm which company you're connecting for. Start the connection again from the app.");
  }
  showCompany(context.active);
});

for (const [id, accept, busyLabel] of [["allow", true, "Allowing…"], ["deny", false, "Denying…"]]) {
  const button = $(id);
  button.addEventListener("click", async () => {
    showError("");
    for (const other of [$("allow"), $("deny")]) other.disabled = true;
    setBusy(button, true, busyLabel);
    try { follow(await call("/oauth2/consent", { accept })); }
    catch (error) {
      setBusy(button, false);
      for (const other of [$("allow"), $("deny")]) other.disabled = false;
      showError(error.message);
    }
  });
}
`,
  );

// Better Auth stores a client's redirect URIs as a JSON array in one text column.
function parseRedirectUris(stored: string): string[] {
  try {
    const parsed: unknown = JSON.parse(stored);
    return Array.isArray(parsed) ? parsed.filter((u): u is string => typeof u === "string") : [];
  } catch {
    return [];
  }
}

/**
 * The host to show in "you'll return to …", or "" to show none. Shown only
 * when redirect_uri is on our allowlist AND exactly matches a callback
 * registered for this (enabled) client_id. This is for display only: Better
 * Auth's own redirect validation on the server is what actually decides where
 * the user is sent, and it is unchanged.
 */
async function trustedReturnHost(url: URL): Promise<string> {
  const redirectUri = url.searchParams.get("redirect_uri");
  const clientId = url.searchParams.get("client_id");
  if (!redirectUri || !clientId) return "";
  if (!isAllowedRedirectUri(redirectUri, env.BETTER_AUTH_URL)) return "";
  const client = await env.DB.prepare(
    `SELECT "redirectUris" FROM "oauthClient" WHERE "clientId" = ? AND ("disabled" IS NULL OR "disabled" = 0)`,
  )
    .bind(clientId)
    .first<{ redirectUris: string }>();
  if (!client || !parseRedirectUris(client.redirectUris).includes(redirectUri)) return "";
  return new URL(redirectUri).host;
}

/** Returns the page for this path, or null if it isn't one of ours. */
export async function authPage(request: Request): Promise<Response | null> {
  if (request.method !== "GET") return null;
  const url = new URL(request.url);
  switch (url.pathname) {
    case "/sign-in":
      return signInPage();
    case "/select-company":
      return selectCompanyPage();
    case "/consent":
      return consentPage();
    case "/return-host":
      // Same check as before, now answered as JSON instead of written into the
      // page. Display only: it authorizes nothing and never redirects. Public
      // information only (a host on our allowlist), never cached.
      return Response.json({ host: await trustedReturnHost(url) }, { headers: { "Cache-Control": "no-store" } });
    default:
      return null;
  }
}
