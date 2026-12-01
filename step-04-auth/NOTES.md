Live `/mcp` URL: https://learn-mcp-step-04.step01.workers.dev/mcp

# Step 04 notes: authorization with Better Auth and D1

Project defence video: **PENDING — add link after recording**

## What this step built

The notes server from step 03, now behind OAuth sign-in. Every request to `/mcp` needs a valid access token, every user belongs to a company (a tenant) with a role, and each user only ever sees their own notes.

### Better Auth and D1

- **Better Auth** runs inside the Worker as the OAuth 2.1 authorization server for `/mcp`, through its `mcp()` plugin. Access tokens are signed JWTs (`jwt()` plugin), bound to this server's `/mcp` URL as their audience.
- **Cloudflare D1** (`learn-mcp-step-04-auth`) holds the auth data only: users, sessions, OAuth clients, tokens, consents, companies, memberships and rate-limit counters. The schema is in committed migration files (`migrations/0001_better_auth.sql` and `migrations/0002_rate_limit.sql`), generated from the same config the Worker runs (`scripts/generate-auth-schema.mjs`) and applied with Wrangler.
- **Token checks on `/mcp`:** signature, issuer, audience and expiry. A request without a valid token gets `401` with a `WWW-Authenticate` header pointing to `/.well-known/oauth-protected-resource/mcp`, which is how Claude and ChatGPT find where to sign in.

### Sign-in and sign-out

- **Sign-in pages:** `/sign-in` (sign in or create an account with email and password, at least 12 characters), `/select-company` and `/consent`. They are served by the Worker itself in a Stockroom style, work on phones and in dark mode, and use no external assets under a strict Content-Security-Policy. They show field validation, plain-language errors and loading states.
- **First sign-up** creates a personal company ("<name>'s company") with the new user as its owner, which counts as admin.
- **Sign-out** is a button on the company and consent pages, and on `/sign-in` when a browser session already exists. It uses Better Auth's own sign-out endpoint (`POST /api/auth/sign-out`, same site only), which deletes the browser session and clears its cookie, then returns to the sign-in page. A sign-out sent from another site is refused.

### Company and role

- **Choosing a company:** the company comes only from the verified token (`org_id`), chosen when the user connects. A member of several companies picks one on `/select-company`; a user with one company skips that page. No tool takes a company or user ID as input.
- **Role checks on every request:** the role is looked up in the D1 membership table on every `/mcp` request, so a removal or demotion takes effect on the next call even with the same token. A removed member gets `403`.
- **Company and role display:** the picker and consent pages show "Connecting for <company>" with an Admin or Member badge. The values come from `GET /session-context`, which reads the signed-in session and D1 on the server and ignores anything the browser sends. The consent page uses the same rule the server uses to decide the company in the token. It shows the company even when the picker was skipped.

### Notes in KV with company and user isolation

- **Keys:** every note is stored in Workers KV (namespace `NOTES-step-04`) under `org:<orgId>:user:<userId>:note:<noteId>`, built in one place from the verified identity.
- **Isolation:** listing scans only the caller's own prefix. Reading or deleting another user's note, even in the same company, answers "not found", which never confirms that the note exists. Note resources follow the same rule: `resources/list` shows only the caller's notes, and `resources/read` of someone else's note returns `-32602`.

### Tools

- **Notes:** `list_notes`, `get_note`, `create_note` and `delete_note`, scoped to the caller.
- **`get_my_access`** returns the caller's user, company and current role.
- **`list_company_members`** is admin-only and lists the people in the caller's current company. A member gets a clear `403 Forbidden` tool error.

## Results

- **Client testing** was done on an earlier deployment, before the redesigned pages:
  - Claude and ChatGPT both connected the live `/mcp` URL and signed in to the same account.
  - `get_my_access`, note access and the admin-only `list_company_members` were tested in both clients.
  - The dummy test notes were deleted afterwards.
- **Redesigned pages:** the redesigned sign-in pages, sign-out and the company and role display were checked locally in a browser and with automated tests, then deployed. Their live checks were made without signing in: the pages load and `/session-context` refuses signed-out requests. They have not yet been re-tested from Claude or ChatGPT.
- **Screenshots in this folder:** `claude.png`, `chatgpt.png`, `claude-step04-01.png`, `claude-step04-02.png` and `chatgpt-step04-01.png`.

## Security fixes (deployed)

A security review found three issues. All are fixed, covered by tests in `test/security.test.ts`, and live:

- **The secret check fails closed.** The server refuses to start if `BETTER_AUTH_SECRET` is missing or shorter than 32 characters, instead of letting Better Auth fall back to its well-known default secret.
- **The OAuth admin endpoints are protected.** Better Auth's default lets any signed-in user create, edit and delete OAuth clients and manage OAuth resources. Those endpoints now refuse everyone. Claude and ChatGPT still register through Dynamic Client Registration.
- **CORS handling on `/mcp`.** A browser's preflight request no longer hits the token check. The `401` and `403` answers carry CORS headers, so a browser-based MCP client can read the sign-in pointer. A page on another site holding a stolen token is still refused.

Also set explicitly in `wrangler.jsonc`: `workers_dev: true` and `preview_urls: false`, so there are no extra public preview copies of the server.

Token checks were tested one claim at a time: an expired token, the wrong audience, the wrong issuer, a missing client claim and an unsigned token are all refused.

## Client registration: DCR only, CIMD deferred

**Decision:** this Worker supports OAuth Dynamic Client Registration (DCR) only. Client ID Metadata Documents (CIMD) are deferred.

**Why CIMD is deferred.** Better Auth supports CIMD only with a secure fetch transport. That transport must resolve the client's hostname once, reject every non-public address, connect to that approved address while still verifying TLS for the original hostname, and refuse redirects. Better Auth's docs warn against doing a DNS check and then calling `fetch()`, because `fetch()` resolves the name again and stays open to DNS rebinding ([Better Auth CIMD docs](https://better-auth.com/docs/plugins/cimd)). No such transport is available in a supported form for this Worker:

- Better Auth's own transport (`@better-auth/cimd/node`) fails on Workers with `The options.lookup option is not implemented`.
- `cloudflare:sockets` could connect to a pinned IP, and in local tests `startTls({ expectedServerHostname })` verified the certificate against the hostname. But that option isn't in [Cloudflare's sockets docs](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/), workerd logs it as unsupported, and it would mean hand-writing an HTTP client for security-critical code.
- Better Auth v1.7.27's Workers fix ([PR #12817](https://github.com/better-auth/better-auth/pull/12817)) only changed how Better Auth calls a transport. It doesn't ship one for Workers.

**Safeguards around DCR.** DCR is deprecated in the MCP 2026-07-28 spec but still allowed, and both Claude and ChatGPT use it when a server doesn't advertise CIMD. Registration has to be open, because clients register before anyone signs in, so it is fenced in:

- **PKCE** is required for every client.
- **Rate limits:** registration allows 5 requests a minute per IP address, sign-in and sign-up have their own limits, and the counters are stored in D1 so every copy of the Worker shares them.
- **Minimal scopes:** the only scope is `offline_access`. Requests for other scopes, and for the `client_credentials` grant, are refused.
- **Strict redirect validation:** only `https://claude.ai/api/mcp/auth_callback` ([Claude docs](https://claude.com/docs/connectors/building/authentication)) and `https://chatgpt.com/connector_platform_oauth_redirect` ([OpenAI docs](https://developers.openai.com/apps-sdk/build/auth)) are accepted, checked at registration and again on every sign-in. Localhost callbacks (for the MCP Inspector) are accepted only while the server itself runs on localhost, so the deployed server refuses them.

**When to revisit:** turn CIMD on once Better Auth ships a Workers transport, or Cloudflare documents a supported way to connect to a pinned IP while verifying TLS for the hostname.

## Known limitations

- **Email addresses are not verified.** Anyone can sign up with any address. Today that only gives them their own empty company. Verification needs an email-sending service.
- **Member invitations are not implemented.** Users can't invite others to their company yet. Invitations should come only after email verification.
- **SSO was skipped.** README instruction 9 is optional and was not built.
- **Browser sign-out does not revoke app tokens.** It ends only the browser session. Tokens Claude or ChatGPT already hold keep working: access tokens until they expire (at most 1 hour), and refresh tokens, issued with `offline_access`, until the app's connector is removed. A test in `test/pages.test.ts` confirms both. To cut off access today, remove the connector in the app, or remove the user from the company, which the membership check enforces on the next call.
