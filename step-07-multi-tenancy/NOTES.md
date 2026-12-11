# Step 07: Multi-tenancy

Live MCP URL: https://learn-mcp-step-07.alishbafatima25.workers.dev/mcp

## What this step adds

- **Tenant module** (`src/tenant.ts`): resolves `{ orgId, userId, role, tier }` once per request, from the verified token plus a fresh membership read in D1. It also holds the helpers `tenantKey()`, `tenantObjectName()` and `TenantEnvelope`.
- **Two tiers.** Shared tables with row-level security for most companies, and a dedicated Neon database (`tenant_enterprise`, reached through the `HYPERDRIVE_ENTERPRISE` binding) for the enterprise tier.
- **Tenant router** (`tenantDatabase()` in `src/db.ts`). It fails closed: a dedicated company whose binding is missing gets an error, never the shared database.
- **Same migrations on every tenant database:** `npm run db:migrate:all`. A new dedicated database is set up with `npm run db:provision-dedicated -- --org <id> --db <NAME>`.
- **New tools:**
  - `get_order`
  - `list_my_companies`
  - `get_company_settings`
  - `update_company_settings` (admin; stored in Neon under RLS, cached in KV at `org:<orgId>:settings`)
  - `invite_member` (admin)
  - `remove_member` (admin)
- **Invitations** are accepted on `/accept-invitation`, and only by a signed-in user whose verified email matches.
- **Cross-tenant suite** in `test/tenancy/`: a shared company and a dedicated one, every attack refused.

The decision record, the full list of places that touch company data, and the test results are in [TENANCY.md](TENANCY.md).

## Live test (4 December 2026, deployed server)

The test used two users, each with their own company:

| | User 1, in Claude | User 2, in ChatGPT |
| --- | --- | --- |
| Company | Lahore Distributors, shared tier (the sample data: 151 orders) | Indus Industrial, enterprise tier (its own database, `tenant_enterprise`: orders SO-5001 to SO-5008) |
| Database reached | shared `neondb` through Hyperdrive `learn-mcp-step-07` | `tenant_enterprise` through Hyperdrive `learn-mcp-step-07-enterprise` |
| Own orders | SO-1137, SO-1148, SO-1141 | SO-5008, SO-5007, SO-5006 |
| The other company's order | `get_order SO-5001`: "no order with that number in your company" | `get_order SO-1137`: "No order SO-1137 in your company" |

- **Screenshots.**
  - [claude.png](claude.png) shows User 1 in Claude.
  - [chatgpt.png](chatgpt.png) shows User 2 in ChatGPT.
  - Names and emails are cropped out or covered.
- **Which database each company reached.** Cloudflare's GraphQL analytics (`hyperdriveQueriesAdaptiveGroups`, by config) for the test window showed 15 queries on the shared config and 20 on the enterprise config. Owner queries confirmed that `tenant_enterprise` holds only Indus Industrial's 8 orders, and that the shared database has none of them.
- **One user in two companies, picking each in turn:**
  1. In Claude, User 1 (admin of Lahore) invited User 2 with `invite_member`.
  2. I marked User 2's email as verified, the operator step described in TENANCY.md.
  3. User 2 accepted on `/accept-invitation`.
  4. ChatGPT reconnected. The server's picker showed both companies ([chatgpt-company-picker.png](chatgpt-company-picker.png)).
  5. User 2 chose Lahore. The consent page came next, and the picker didn't come back.
  6. ChatGPT then showed Lahore's orders. `update_company_settings` was refused with "Permission denied", because User 2 is only a member there ([chatgpt-member-403.png](chatgpt-member-403.png)).
  7. ChatGPT reconnected again. The picker asked again, User 2 chose Indus, and ChatGPT went straight back with Indus's orders as admin.
- **Admin change on the dedicated tier.** As Indus's admin, User 2 changed the large-order threshold to 50,000 earlier in the test. The next `list_orders` read the new value, because the KV cache had been cleared, and flagged SO-5008 and SO-5006 as large.

**Found while testing.** At first, ChatGPT connected silently as User 1: the browser was still signed in to the server from the Claude connection. The consent, company and invitation pages now show "Signed in as … · Use another account".

## What I did and what I got

| What I did | What I got |
| --- | --- |
| Built the tenant module, the tenant router and the company tools with Claude, on a copy of step 06 | Every request knows its company, user, role and tier. Shared companies use one database with row-level security; the enterprise company uses its own database. |
| Ran `npm test` (a temporary Neon branch with a shared and a dedicated database) | 91 of 91 tests pass, including the cross-tenant suite: every attempt to reach another company's data failed |
| Deployed the server and connected it in Claude with my main account | User 1, an admin of Lahore Distributors (shared tier), with the sample data |
| Reconnected ChatGPT with a second email, using "Use another account" | User 2, an admin of Indus Industrial (enterprise tier, its own database `tenant_enterprise`) |
| Asked each app for its company, its newest orders and the other company's order | Each saw only its own orders. The other company's order came back as "not found in your company". |
| Checked Hyperdrive analytics and the two databases | Lahore's queries went to the shared database and Indus's to the enterprise one. The enterprise database holds only Indus's 8 orders. |
| Invited User 2 to Lahore from Claude, and accepted as User 2 | User 2 is now in two companies: admin of Indus, member of Lahore |
| Reconnected ChatGPT twice, choosing Lahore, then Indus | The picker showed both companies each time and never looped. Each choice showed that company's orders only. |
| Tried to change Lahore's settings as a member, then Indus's as admin | Lahore: "Permission denied" (403). Indus: saved, and the next order list used the new threshold right away. |
| Found that ChatGPT first reused my Claude sign-in | Added "Use another account" to the consent, company and invitation pages |

Screenshots: [claude.png](claude.png), [chatgpt.png](chatgpt.png), [chatgpt-company-picker.png](chatgpt-company-picker.png), [chatgpt-member-403.png](chatgpt-member-403.png).

## Run, test, deploy

From this folder, with Node 24:

```bash
npm ci
cp .dev.vars.example .dev.vars    # then set BETTER_AUTH_SECRET (openssl rand -base64 32)
cp .env.example .env              # NEON_PROJECT_ID, owner URLs of a dev branch, local Hyperdrive strings
npm run typecheck                 # works on a fresh clone too: src/secrets.d.ts declares the secret
npm test                          # needs a signed-in Neon CLI: temporary branch with a shared and a
                                  # dedicated database, 91 tests incl. the cross-tenant suite, then deleted
npm run db:migrate:all            # migrations on every tenant database, stops at the first failure
npm run dev
```

Deploy: `npx wrangler d1 migrations apply DB --remote`, `npx wrangler secret put BETTER_AUTH_SECRET`, then `npm run deploy`. Making a company dedicated is in [TENANCY.md](TENANCY.md). Resources of this step only: D1 `learn-mcp-step-07-auth`, its own KV `CACHE` namespace, Neon branch `step-07` (`neondb` and `tenant_enterprise`), and one Hyperdrive config for each of those two databases.

## Reflection

- **What I learned:** I learned how to keep each company's data separate, and how signing in works for an admin and for a contributor (member).
- **What was hard:** the signing-in process on both Claude and ChatGPT. I got past it by removing the ChatGPT app and reconnecting with my second email, through "Use another account".
- **What I will learn next on my own:** Next I will cover the next step, step 8: semantic search.
