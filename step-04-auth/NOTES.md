# Step 04: Sign-in with Better Auth and D1: My Notes

**Live MCP URL:** https://learn-mcp-step-04.alishbafatima25.workers.dev/mcp

**Defence video:** https://youtu.be/QC2BE3nTPlk

The notes server from steps 2 and 3, now behind OAuth sign-in. Every user belongs to a company (tenant) with a role, and each user sees only their own notes in the company they chose when connecting. Deployed 3 Dec 2026 and connected from both claude.ai and ChatGPT.

## What I built

| Piece | Where | What it does |
| --- | --- | --- |
| Better Auth on D1 | `src/auth-config.ts`, `src/auth.ts` | Email and password accounts, sessions, companies and members, OAuth clients and tokens, all in the D1 database `learn-mcp-step-04-auth` |
| OAuth server for MCP | `mcp()` from `@better-auth/mcp` | Authorization code + PKCE, tokens bound to `…/mcp`, protected-resource metadata. It *is* the OAuth server, so there is no separate `oauthProvider()` |
| Client ID Metadata Documents | `cimd()` + `src/cimd-fetch.ts` | An app's `client_id` is a URL to its own description, so no registration step is needed |
| Signed tokens | `jwt()` | Access tokens are JWTs; `/mcp` checks them against our own public keys |
| Companies and roles | `organization()` | Each first sign-in creates a personal company with the user as **admin**; people added later are **members** |
| Sign-in pages | `src/pages.ts` | `/login` (sign in or create an account), `/select-company` (only if you belong to several), `/consent` (Allow or Deny) |
| Protected `/mcp` | `src/index.ts` | `requireMcpAuth` verifies the token; then the role is read from D1 for this very request |
| Per-user notes | `src/notes-store.ts` | KV keys `org:<orgId>:user:<userId>:note:<noteId>` |
| Admin-only tool | `list_company_members` | Admins get the member list; members get a clear "Forbidden (403)" tool error |

## How a connection works (what happened when I connected)

1. Claude (or ChatGPT) calls `POST /mcp` with no token and gets **401** with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`.
2. It reads that document, which names our auth server (`…/api/auth`), then reads `/.well-known/oauth-authorization-server/api/auth`, which says we support PKCE and Client ID Metadata Documents.
3. It opens `/api/auth/oauth2/authorize` in the browser, with its `client_id` URL, a PKCE challenge and `resource=…/mcp`. Our server downloads the app's metadata document to check the redirect URI.
4. Better Auth sends the browser to our `/login` page with a **signed** copy of the request. I created an account (in Claude), then signed in with the same account in ChatGPT.
5. On first sign-in, a personal company was created and selected automatically. On `/consent` I clicked **Allow**; the company's ID was stored with the consent.
6. The app swaps the code (plus its PKCE verifier) for an access token. The token's `org_id` claim is the chosen company, `sub` is me and `aud` is our `/mcp` URL.
7. Every `/mcp` call: the token is verified (signature, issuer, audience, expiry), then my **current** membership and role are read from D1, then the tools run on a notes store scoped to `org:<orgId>:user:<userId>:`.

### Which client registration each app used

I checked the `oauthClient` table after connecting:

| App | Client ID | How it registered | Token endpoint auth |
| --- | --- | --- | --- |
| Claude | `https://claude.ai/oauth/mcp-oauth-client-metadata` | Client ID Metadata Document | `none` (public client, PKCE) |
| ChatGPT | `https://chatgpt.com/oauth/client.json` | Client ID Metadata Document | `private_key_jwt` (signs its token request with its own key) |

Neither used Dynamic Client Registration. I kept DCR switched on only as the fallback the 2026-07-28 spec still allows for older clients.

ChatGPT's metadata download got HTTP 403 (a bot check) from `npm run dev` on my laptop, as the step warns, but worked from the deployed Worker.

## Tenant isolation decisions

- **The company comes only from the verified token.** It is chosen at sign-in, stored with the consent and written into the token as `org_id`. No tool takes a user or company ID as input.
- **The role is never trusted from the token.** It is read from D1's `member` table on every request, so removing or demoting someone takes effect on their next call. Both cases are tested.
- **Every KV key starts with company and user.** A note ID alone can't reach another person's note, because every lookup happens inside the caller's own prefix. I tested this with the exact note ID of another user.
- **The same person in two companies has two separate notebooks.** This is also tested.

## Security review

- **Token validation:** signature against our JWKS, issuer `…/api/auth`, audience `…/mcp`, expiry, and an `azp` (client) claim. A token for another server's audience is rejected (tested).
- **Redirect URIs:** exact match against the app's own metadata document; an unlisted redirect URI never receives a code (tested). PKCE (S256) is required, and an authorization code works only once (tested).
- **Fetching metadata documents (SSRF):** my Workers fetcher allows HTTPS, GET or HEAD, and public domain names only (no IPs, no `localhost` or `.local`). It refuses 301, 302, 303, 307 and 308 redirects but passes **304 Not Modified** through, because Better Auth revalidates its cached copy with `If-None-Match`. There is a test for each case.
- **Secrets:** `BETTER_AUTH_SECRET` is a Wrangler secret in production and in git-ignored `.dev.vars` locally; only `.dev.vars.example` is committed. Passwords are stored hashed by Better Auth.
- **Sign-in pages:** a strict Content-Security-Policy, no framing (`frame-ancestors 'none'`), `no-store`, and nothing from the URL is written into the page as HTML. Better Auth also checks the Origin of each POST (CSRF).
- **Brute force:** Better Auth's rate limit is on, stored in D1 (a Worker's memory isn't shared), counting per visitor via Cloudflare's `cf-connecting-ip`.
- **CORS:** `/mcp` exposes `WWW-Authenticate` so browser-based clients can read the challenge; the auth endpoints accept requests only from our own origin.

## SSO and Enterprise-Managed Authorization (optional prompt 9: not built yet)

- **SSO** (`@better-auth/sso`) would let a client company's staff sign in on our `/login` page with their company's identity provider (Okta, Entra ID) over OIDC or SAML. It replaces *how they prove who they are*; our server still decides what they may do (company and role).
- **Enterprise-Managed Authorization** goes further: the company's identity provider gives the AI app a signed pass (an ID-JAG), and our auth server swaps it for our own token, so nobody clicks a consent screen. To accept one we would check its signature against the identity provider's published keys, plus its issuer, audience and expiry, then map its subject (or email) to a user and company before issuing our token.

## Run, test, deploy

```powershell
cd step-04-auth
npm install
copy .dev.vars.example .dev.vars        # then put a long random BETTER_AUTH_SECRET in it
npx wrangler d1 migrations apply DB --local
npm run typecheck
npm test                                # 27 tests
npm run dev
```

Deploying the first time:

```powershell
npx wrangler d1 migrations apply DB --remote
npx wrangler secret put BETTER_AUTH_SECRET
npm run deploy
```

To regenerate the schema after changing plugins: `npx auth generate --config auth.cli.ts --output migrations/0002_….sql` (it loads the same plugins with an in-memory SQLite database).

**Tests (27):**
- `test/auth.test.ts`: the 401 challenge, both discovery documents, wrong-audience tokens, private notes, one person in two companies, the admin-only tool, removal and demotion, a token without a company, and the metadata fetcher's redirect, 304 and address rules.
- `test/oauth-flow.test.ts`: the whole connector flow, from authorize through `/login`, account creation, consent, code and token to a tool call. It also checks that a code works only once and that a bad redirect URI is refused.
- `test/notes.test.ts`: everything from step 3, now signed in.

## Screenshots

- `signin.png`: our sign-in page (fields blanked).
- `claude.png`: in Claude, saving a note, listing my notes and listing my company's members as an admin.
- `chatgpt.png`: in ChatGPT, signed in to the same account, reading the note saved from Claude, and the member list.

The email address is blurred in all of them.

## Known limits

- Anyone can create an account (there is no email verification yet), and each new account gets its own empty company. Inviting people into a company isn't exposed as a tool yet.
- Notes are still in KV (eventually consistent); business data moves to Neon in step 5.

## Checklist

- [x] Code in `step-04-auth/`; type-check and 27 tests pass
- [x] No secrets committed (`.dev.vars.example` only)
- [x] Deployed; live URL at the top
- [x] Works in Claude: `claude.png` (+ `signin.png`)
- [x] Works in ChatGPT: `chatgpt.png`
- [x] Defence video recorded and linked above
- [x] Reflection (below) written in my own words
- [x] Fork synced with the bootcamp repo
- [x] Committed, tagged `step-04-done`, pushed
- [ ] Form updated to Step 04

## Reflection

- **What I learned:** I worked on authentication using Better Auth: companies, and allowing access when connecting.
- **What was hard, and how I got past it:** I had some difficulty in assigning companies, but I overcame it step by step.
- **What I will learn next on my own:** Next I will cover the next step, step 5: connecting a real business database, Neon.
