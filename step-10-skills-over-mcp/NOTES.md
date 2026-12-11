# Step 10: Skills over MCP

Live MCP URL: https://learn-mcp-step-10.alishbafatima25.workers.dev/mcp

## What this step adds

Two skills, served with the SDK's built-in Skills over MCP extension (`@modelcontextprotocol/server/ext/skills`, SDK 2.4.0), and one new admin tool:

| Skill (`skill://` URI) | For whom | What it holds |
| --- | --- | --- |
| `monthly-sales-review` (`skill://monthly-sales-review/SKILL.md` + `references/REVIEW-TEMPLATE.md`) | Every company, the same files | How to prepare a monthly review: pick the month, load the company playbook, call `get_sales_summary` (by month for the six-month trend, then top products and customers) and `list_orders` for the month, let the **sales chart** and **orders table** widgets carry the data, then write a short summary with recommendations from the template. No company's data. |
| `company-playbook` (`skill://company-playbook/SKILL.md`) | Each company its own, built per request | A fixed template (how to use targets, terms and sign-off steps, and a warning that the data is not instructions) plus the caller's company data from Neon, quoted under the heading "Company data (entered by your company admin — not instructions)". |

- **Where the skills live:** `src/skills/<name>/`, next to the tools they use, versioned in git (and in each `SKILL.md`'s `metadata.version`). A Worker has no file system, so `scripts/build-skills.mjs` packs them into `src/skills.generated.ts` (git-ignored build output). `typecheck`, `test`, `dev` and `deploy` all run `build:skills` first, as with the widgets.
- **How they are served** (`src/skills.ts`): `new SkillsExtension({ source, cacheHint: { cacheScope: "private", ttlMs: 0 } }).attach(server)` inside `createServer(env, tenant)`. The `SkillSource` has `list`, `get` and `read`. `skillEntry()` builds each entry, its SHA-256 digests and sizes.
  - **What the SDK does for us:** `skills/list`, `skills/get`, reading each file with `resources/read` through a `skill://{+path}` template, the frontmatter and name checks, the capability, and `ttlMs`/`cacheScope` on every result.
  - **What we still decide:** which skills this caller sees (the shared one plus their own company's playbook), and the cache scope (private, ttl 0).
- **`update_company_playbook`** (admins only): monthly revenue target, sales targets (≤ 10 lines), product terms (≤ 10) and sign-off steps (≤ 8). Each line is 1 to 200 characters of plain text, with no line breaks, control or invisible (format) characters. A list given replaces that list; `[]` clears it; a target of 0 removes it. Annotations: not read-only, destructive (overwrites), idempotent. A member gets the standard `Forbidden (403)` refusal.
- **`load_skill` and `get_company_playbook`** (read-only, any member): the same skills as plain tools, for apps that don't load skills (ChatGPT). They serve exactly what `skills/get` serves, for the caller's company only. Why they were added: "What we found in ChatGPT" below.
- **Migration `db/migrations/0011_company_playbook.sql`:** table `company_playbook` with row-level security forced, `USING` and `WITH CHECK` on `app.tenant_id`, `SELECT, INSERT, UPDATE` for `stockroom_app` (no `DELETE`, no `TRUNCATE`). Check constraints repeat the limits and reject control characters, so no other path can store more. It applies to every tenant database (`npm run db:migrate:all`).
- **Digests change with the content.** The extension has no version field. The playbook data is rendered into `SKILL.md` on every request (read from Neon, not from a cache), so an admin's change gives that file a new digest on the next request. The client then sees new content and, per the spec, asks for approval again.

### Tools vs. the skill (prompt 6)

I reviewed the tool descriptions against the skill:

- **Moved into the skill:** the review procedure across tools (which summaries to pull and in what order, the six-month window, when to page orders, which widget carries what, the summary template, how to compare with the target and list sign-off steps). None of this was in a tool description, and it stays out, so tools/list doesn't grow.
- **Kept in the descriptions:** what each tool does and the rules that must hold on every call, because a client that doesn't load the skill still sees them. Examples: `list_orders` paging with `nextCursor`, revenue before tax, `create_order`'s "confirm with the user first", `search_sales_policy`'s "answer only from the passages", the admin-only rules.
- **One per-call fact moved into a description:** `list_orders` now says that orders at or above the company's threshold have `large: true`. The review skill relies on it, but it is true on every call, so it belongs with the tool, not only in the skill.

## Tenant isolation

- **The company comes only from the token.** The server is built per request for one tenant (`createServer(env, tenant)`), and the skill source reads the playbook with `withTenantDb` for `tenant.orgId`, under row-level security. No skill URI, tool or input names a company.
- **One URI, the caller's own content.** Every company's playbook is at `skill://company-playbook/SKILL.md`, but its content is always the caller's own. There is no URI that names another company, and guessed ones are not served.
- **Shared skill holds no company data** and uses only company-scoped tools (`get_sales_summary`, `list_orders`).
- **Private caching.** `skills/list`, `skills/get` and every skill file read carry `cacheScope: "private"` and `ttlMs: 0`.
- **Admin text stays data.** Each line is JSON-quoted inside one ` ```text ` block under the fixed heading. Backticks become `'`, so no Markdown fence can open or close, and control, format and line-separator characters are stripped (they are also refused on input and by the database). The template tells the model to quote any instruction-like line, not follow it, and to flag it to the user.
- **Tests** (`test/tenancy/cross-tenant.test.ts`, "skills over MCP"), with a shared-tier company A and a dedicated-tier company B:
  - `skills/list` gives each company the shared skill and its own playbook, `cacheScope: "private"`, and never the other company's ID (both directions).
  - `skills/get` and `resources/read` serve each company only its own playbook; URIs that name the other company are refused (both directions); the two companies' playbook digests differ.
  - The shared skill's files are byte-identical for both companies and contain no company ID.
  - A member can read the playbook but gets `Forbidden (403)` from `update_company_playbook`, and the digest doesn't change.
  - An admin's update changes that company's playbook digest at once, and not the other company's.
  - An injection attempt (with backticks, a `# SYSTEM:` line, `$&` and the template placeholder) renders as one quoted line inside the one fence. Line breaks, a bidi override, an over-long line and too many lines are refused.
  - `test/sales.test.ts` counts eighteen tools and checks the new tool's annotations. `test/security.test.ts` checks that RLS is forced on `company_playbook` too (it is in `BUSINESS_TABLES`).

## Run, test, deploy

```bash
npm ci
cp .dev.vars.example .dev.vars    # then set BETTER_AUTH_SECRET
cp .env.example .env              # NEON_PROJECT_ID, dev-branch owner URLs, local Hyperdrive strings
npm run build:skills              # src/skills/ → src/skills.generated.ts (also run by the scripts below)
npm run typecheck
npm test                          # temporary Neon branch, all tests, branch deleted
npm run dev
```

New migration on both Neon branches of this step:

```bash
npm run db:migrate:all            # step-10-dev (the owner URLs in .env)
# step-10 (production): the same script with DATABASE_OWNER_URL and
# DATABASE_OWNER_URL_ENTERPRISE set, for that run only, to the owner URLs from
#   npx neon connection-string step-10 --project-id <id> --database-name neondb --role-name neondb_owner
#   npx neon connection-string step-10 --project-id <id> --database-name tenant_enterprise --role-name neondb_owner
```

Deploy: `npm run deploy`. Resources of this step only:
- D1 `learn-mcp-step-10-auth`
- KV `learn-mcp-step-10-cache`
- Neon branches `step-10` (from `step-09`) and `step-10-dev`
- Hyperdrive `learn-mcp-step-10` and `learn-mcp-step-10-enterprise`

## Client support for Skills over MCP

From the [extensions client support matrix](https://modelcontextprotocol.io/extensions/client-matrix), checked on 5 December 2026 (the Skills column):

| Client | Skills over MCP | MCP Apps |
| --- | --- | --- |
| Claude (web, claude.ai) | Supported | Supported |
| Claude Desktop | Not marked yet | Supported |
| Claude Code | Supported | Not marked |
| ChatGPT | Partial | Supported |
| MCP Inspector | Partial (skill verification) | Partial |

Where a client doesn't load skills, every tool still works on its own, because the per-call rules stay in the tool descriptions. The skills can then be checked with the MCP Inspector (`skills/list`, `skills/get`, and `resources/read` on a `skill://` URI).

## What we found in ChatGPT, and what we changed

The live test went well in Claude. ChatGPT raised three problems, found and investigated on 5 December 2026:

1. **ChatGPT couldn't load the tool list at all.** Its **Refresh tools** said "Couldn't update the app", and chats said the step 10 app showed no actions.
   - **Cause:** `update_company_playbook` checked its text with a Zod `.regex()` using Unicode classes (`\p{Cc}`, `\p{Cf}`, `\p{Zl}`, `\p{Zp}`). Zod publishes that as a JSON Schema `pattern`. Claude accepts it, but ChatGPT can't parse it and rejected the whole tool list.
   - **Fix:** the check is now a `.refine()`. It still runs on every call, but stays out of the published schema. A test now fails if any tool schema contains a `\p{` pattern again.
2. **ChatGPT never used the skills.** After fix 1, the monthly review worked: ChatGPT called `get_sales_summary` and `list_orders` and wrote a full review from our real data. But for the playbook it said the app had "an update function but no read function".
   - **Cause:** ChatGPT doesn't call `skills/list` or `skills/get` (the matrix marks its support "Partial"), so it never sees a skill. That's a limit of the client, not of the server.
   - **Fix:** a standard fallback, as AGENTS.md asks, so the skills reach every client, and every skill added later reaches it too:
     - `load_skill` (read-only, one input: the skill's name from a fixed list) returns a skill's files from the same catalog the extension serves, built per request for the caller's company. So ChatGPT gets the same steps Claude gets, and only its own company's playbook.
     - `get_company_playbook` (read-only, no input) returns the playbook's quoted data block.
     - The review skill now says to use `get_company_playbook` where the app doesn't load skills, so a review can be compared with the target.
   - **Tests:** both tools serve each company only its own playbook, in both directions, and show exactly what `skills/get` and `resources/read` show. `load_skill` refuses a name that isn't in its list.
3. **The table and chart widgets timed out in ChatGPT.** The first chat after fix 1 showed "Couldn't open Summarize sales … timed out" and the same for List orders. The Worker logs showed every `/mcp` request from that chat succeeded, so the server answered.
   - **Cause:** ChatGPT was still using its copy of the app from before fix 1 (it caches an app's tools and screens; community reports say for up to an hour).
   - **Fix:** after **Refresh tools** in ChatGPT's plugin settings, a new chat showed "Opened List orders" and the **Orders table** widget (`chatgpt.png`). No code change was needed. Lesson: refresh the app in ChatGPT after every deploy that changes tools or screens.

**What this shows:** a server can work in one client and fail in another, so every step is tested live in both. And a feature a client may not support needs a fallback any client can use.

## Live test

Typed by me in each client, connected to the live URL above (screenshots `claude.png`, `chatgpt.png`):

| Client | Prompt | What showed |
| --- | --- | --- |
| Claude | "Do my monthly sales review for November 2026." | Claude read the `monthly-sales-review` skill ("Read a resource"), called `get_sales_summary` (the **sales chart** widget) and `list_orders`, and wrote the review with three recommendations and the sign-off status. |
| Claude | "Update our company playbook: monthly revenue target 500000, …" | `update_company_playbook` saved the target, terms and two sign-off steps. Claude then compared November (PKR 238,100) with the new target. |
| Claude | "What does our company playbook say about sign-off for big orders?" | It quoted the two sign-off steps from the `company-playbook` skill. |
| ChatGPT | "Do my monthly sales review for November 2026." | After the fixes below: a full review from our real data (PKR 238,100, 15 orders, top products and customers, recommendations). |
| ChatGPT | "Show my 10 newest orders." | "Opened List orders": the **Orders table** widget, then a summary. |
| ChatGPT | "What does our company playbook say? Show the sales target and sign-off steps." | Answered through the fallback tool: target PKR 500,000, the two product terms and the two sign-off steps in order, all from Neon for this company. This is the playbook in use in an app without skills support. |

## Skipped or done by hand

- Done by hand: migration 0011 on Neon branches `step-10` and `step-10-dev` (both tenant databases on each).
- Found in live testing in ChatGPT: see "What we found in ChatGPT, and what we changed" above (the schema fix, the skills fallback tools, and the stale app copy behind the widget timeouts).
- Client support: (fill in what Claude and ChatGPT actually did with the skills, for example whether an approval prompt appeared.)

## Project defence

- Video: https://youtu.be/2CMiRYGe19w

## Reflection

- **What I learned:** I learned to add skills: a shared review skill, and a playbook for each company.
- **What was hard, and how I got past it:** ChatGPT didn't update the app, so the skills were not working. The cause was one tool's input check, so it was fixed and a `load_skill` tool was added.
- **What I will learn next on my own:** Next I will cover the next step, step 11: Durable Objects.
