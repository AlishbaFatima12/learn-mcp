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

## Reflection
