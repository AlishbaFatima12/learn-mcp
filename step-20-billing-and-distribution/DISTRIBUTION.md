# Stockroom sales assistant: directory submission materials

What a reviewer needs to list this server in **Claude's Connectors Directory** and in **ChatGPT's plugin directory**, checked against the docs on 10 December 2026:

- Claude's [submission](https://claude.com/docs/connectors/building/submission) and [review criteria](https://claude.com/docs/connectors/building/review-criteria) pages;
- the `build-mcp-app` skill's directory checklist (`.claude/skills/build-mcp-app/references/directory-checklist.md`);
- OpenAI's [plugin submission](https://developers.openai.com/plugins/deploy/submission) and [plugin guidelines](https://developers.openai.com/plugins/plugin-guidelines#commerce-and-monetization) pages.

This is preparation only: nothing has been submitted. Placeholders in `<angle brackets>` are filled in by the owner before a real submission.

**Server:** `https://learn-mcp-step-20.alishbafatima25.workers.dev/mcp`. It is remote, Streamable HTTP, and uses MCP spec 2026-07-28.

## 1. Public listing or custom connector?

| Case | Choice | Why |
| --- | --- | --- |
| Stockroom selling to many small distributors | **Public listing** in both directories | New customers find it, the review badge builds trust, and Claude holds the OAuth client. |
| One client that wants the server only for its own staff | **Custom connector** (share the `/mcp` URL) | It has no review and no public discovery. The client's own sign-in and company membership already limit who gets in. |

A single URL serves every company, and the company comes from the verified token. So the listing needs no per-tenant URL pattern, which only Claude's Verified status allows.

## 2. Completed review checklist

| Area | Requirement | Status | Evidence |
| --- | --- | --- | --- |
| Hosting | Remote HTTPS server, not a local bundle | ✅ | Cloudflare Worker `learn-mcp-step-20` |
| Auth | OAuth 2.0 (CIMD or DCR) or authless; no static bearer tokens | ✅ | Better Auth OAuth with PKCE. Client ID Metadata Documents preferred, DCR kept for older clients. `/mcp` answers 401 with `WWW-Authenticate` and resource metadata. |
| Tool names | 64 characters or fewer, snake case | ✅ | 36 tools, the longest is `answer_business_question` (24) |
| Tool annotations | `title`, plus `readOnlyHint`, `destructiveHint` and `openWorldHint` as explicit booleans | ✅ (to re-check before submitting) | Every tool sets `title` and annotations. `upgrade_plan` sets `openWorldHint: true` because it reaches Stripe. `evals/tools.snapshot.json` records them, and `test/tools-contract.test.ts` fails if they change. |
| No catch-all tools | Reads and writes split, with no generic `api_request` | ✅ | One tool per action (for example `create_order`, `get_order`, `list_orders`). The `TOOL_POLICY` table gives each tool a `read` or `write` kind. |
| Descriptions | Accurate, narrow, no hidden instructions, no product promotion | ⚠️ review | Several descriptions name a follow-up tool (for example "then call get_my_plan"). Claude's review criteria forbid descriptions that tell the model to call other tools, so reword these as plain facts before submitting. |
| Errors | Actionable, never generic | ✅ | Every refusal says what happened, that nothing was done, and what to do next. Limits give the reset date. |
| Right-sized responses | Paginated, summarised | ✅ | Lists are paginated; widgets get small structured payloads. |
| Data scope | Collect only what the tool needs; never read chat history, memory or files | ✅ | Tools take business inputs only. No tool takes a company or user ID. |
| Widget layout | Inline height 500px or less, no nested scrolling, 44pt touch targets, WCAG AA in both themes | ✅ | `widgets/styles.css`, checked in step 19's widget pass. The plan card is one card, one KPI row, one bar and one button. |
| Theming | Transparent background, `color-scheme: light dark`, host CSS variables | ✅ | `widgets/*.html` and `applyHostStyleVariables` in the widget base |
| External links | Opened with `app.openLink`; only your own origins in *Allowed link URIs* | ✅ | The plan card's upgrade button calls `app.openLink` on **our own** `/billing/upgrade` page, which redirects to Stripe. Allowed link URI: `https://learn-mcp-step-20.alishbafatima25.workers.dev` only. Third-party origins such as `checkout.stripe.com` are removed in review, and none are needed. |
| Helper tools | Widget-only tools hidden from the model | ✅ (none) | Every tool is meant for the model; there are no widget-only helpers. |
| Payments | No money transfers in chat; card data never enters the chat | ✅ | Payment happens on Stripe Checkout, outside the chat, through URL-mode elicitation or a plain link. Test mode only. The webhook trusts only our own checkout record in Neon, never Stripe metadata. |
| Tenant isolation | One company can never see another's data, plan or usage | ✅ | `test/tenancy/` (including `billing-isolation.test.ts`) and row-level security forced on every business and billing table |
| Testing | Every tool exercised in MCP Inspector and as a custom connector | ✅ / owner | Covered by the automated suite and evals. The owner's live pass in Claude and ChatGPT is recorded in NOTES.md. |
| Public documentation | A docs page by the publish date | ❌ missing | See section 7. |
| Privacy policy URL | HTTPS page covering collection, storage, sharing, retention and contact | ❌ draft only | Draft in section 3; it still needs hosting. |
| Terms of service URL | Required by OpenAI | ❌ draft only | Draft in section 4; it still needs hosting. |
| Support contact | Email or page | ❌ placeholder | `<support email>` |
| Icon | Square PNG or SVG | ❌ missing | Placeholder: a 512×512 Stockroom mark |
| Screenshots | 3–5 PNGs, at least 1000px wide, cropped to the app response, each with its prompt | ❌ to take | Plan in section 6 |
| Reviewer access | A test account; Claude says never put credentials in the portal | ✅ plan | Section 5 |
| OpenAI domain check | Token served at `/.well-known/openai-apps-challenge` | ❌ not built | A one-line route that returns the token from a Worker variable, added only when submitting. |
| OpenAI commerce (guidelines 5.1) | No plans, upgrades or checkout links in a listed plugin | ✅ setting | `UPGRADE_IN_CHAT=off` (section 8) |

## 3. Privacy policy (draft)

> **Stockroom sales assistant: privacy policy.** Effective `<date>`. Contact: `<support email>`.
>
> **What we collect.**
> - *Account data:* your name, email address and company memberships, stored by our sign-in service (Cloudflare D1).
> - *Business data your company enters or imports:* customers, products, orders, reports, settings and policy documents, stored in our database (Neon Postgres) and separated by company with row-level security.
> - *Billing data:* your company's plan, its Stripe customer and subscription IDs, and the Checkout sessions it started. **We never receive or store card numbers**: you pay on Stripe's own page.
> - *Usage counts:* how many plan units your company used this month.
> - *An audit log of tool calls:* who, which tool, when and the outcome. It never holds arguments, results or personal data.
>
> **What we don't collect.** We don't read your chats, your AI assistant's memory, or files you didn't send to a tool.
>
> **Why.** We use it to answer your requests, to enforce your company's plan and limits, to bill through Stripe, and to keep the service secure.
>
> **Who processes it.**
> - Cloudflare (hosting, sign-in database, AI embeddings on Workers AI);
> - Neon (business database);
> - Stripe (payments).
>
> We don't sell data or use it for advertising.
>
> **How long we keep it.**
> - Usage counts: the current month only.
> - Audit log: the latest 5,000 entries per company.
> - Business and billing records: while your company has an account, then deleted within `<30>` days of a deletion request.
> - Stripe keeps its own records under its own policy.
>
> **Your controls.** A company admin can remove members and change settings. To export or delete your data, contact `<support email>`.
>
> **Security.**
> - Every request is authenticated with OAuth.
> - Each company's data is isolated by row-level security, or a dedicated database for enterprise companies.
> - Secrets live only in the hosting platform's secret store.

## 4. Terms of service (draft)

> **Stockroom sales assistant: terms.** Effective `<date>`.
>
> **Service.** An AI sales assistant for your company's sales data, used through Claude or ChatGPT.
>
> **Accounts.** You must be a member of a company account. Admins manage members, settings and the plan.
>
> **Plans and limits.**
> - Free: 100 units a month, no bulk imports.
> - Pro: 2,000 units a month.
> - Team: 10,000 units a month.
>
> Every tool call uses 1 unit; reports and imports use more and say so first. Limits reset on the 1st of each month (UTC). Paid plans are monthly subscriptions billed by Stripe, and a cancelled plan falls back to Free at the end of the paid period.
>
> **Acceptable use.** Don't try to reach another company's data, get around limits, or overload the service.
>
> **AI output.** Reports and answers are generated from your data. Check figures before acting on them.
>
> **Liability.** The service is provided as is, to the extent the law allows.
>
> **Changes.** We'll give notice of material changes to these terms.
>
> **Contact.** `<support email>`.

*This server runs Stripe in **test mode**: no real payment is possible until a live key is set on purpose, and the code refuses live keys.*

## 5. Test account plan for reviewers

- **Company:** the seeded demo company `demo-stockroom`, which has a year of sample orders, customers and products, on the **Team** plan so a reviewer never hits a limit by accident.
- **Accounts:** two dedicated reviewer accounts, with no MFA and no sign-up step.
  - `reviewer-admin@<domain>` has the admin role and can try approvals, settings and the upgrade flow.
  - `reviewer-member@<domain>` has the member role, so refusals can be seen.
- **Sign-in:** email and password on the server's own Better Auth sign-in page.
- **Where the credentials go:**
  - Claude: sent by email when Anthropic asks for Verified review, never typed into the portal.
  - OpenAI: entered in the submission dashboard's reviewer-credentials field.
  - Never committed to this repo.
- **Free-plan demo:** a third company on Free with a few orders, to show a limit being reached and (in Claude only) the Stripe test checkout with card 4242 4242 4242 4242.
- **Test cases for OpenAI** (five positive, three negative):
  - Positive:
    - KPIs for Q3 2026;
    - the sales dashboard;
    - create an order;
    - a year report task;
    - `get_my_plan`.
  - Negative:
    - a member removing someone;
    - asking for another company's orders;
    - a bulk import on Free.
- **After review:** rotate both passwords, and reset the demo company's data with `npm run db:copy`.

## 6. Screenshots to take

Use 3–5 PNGs, at least 1000px wide, each cropped to the app's response with no chat text in the frame, and record the prompt used for each:

1. **Sales dashboard** (`show_sales_dashboard`): "Show me Q3 2026 sales as a dashboard."
2. **KPI card** (`get_sales_kpis`): "How did Q3 2026 go against target?"
3. **Order form** (`open_order_form`): "Start an order for Test Shop."
4. **Report task** (`generate_sales_report`): "Make the 2026 sales report."
5. **Plan card** (`get_my_plan`): "What plan are we on, and how much have we used?" For the **ChatGPT** set, take it with `UPGRADE_IN_CHAT=off`, so it shows usage but no price and no upgrade button.

The bootcamp's own `claude.png` and `chatgpt.png` (a usage limit reached, then `get_my_plan` after a test-mode upgrade) are separate. They stay in this folder and are not part of a listing.

## 7. What's still missing before a real submission

1. **Host the privacy policy, the terms and a docs page** on our own domain over HTTPS. Static pages on the Worker, for example `/privacy`, `/terms` and `/docs`, would do. Nothing is hosted yet.
2. **Support contact, icon and listing copy:**
   - Claude limits: name up to 100 characters, one-liner up to 200, description up to 2,000, and 1–5 categories.
   - OpenAI limits: display name and short description up to 30 characters each.
   - Neither directory allows pricing or "free trial" in a name or description.
3. **Reword the tool descriptions that tell the model to call another tool**, then regenerate the tool snapshot.
4. **Take the 3–5 listing screenshots** in section 6.
5. **Create the reviewer accounts** in section 5, and a Free demo company for the limit demo.
6. **For OpenAI:**
   - a verified developer identity;
   - the domain challenge route (`/.well-known/openai-apps-challenge`);
   - a `plugin.json` package with `auth.type: "oauth"`, `client.mode: "cimd"` and the authorization and token URLs;
   - a demo video;
   - release notes;
   - the commerce declaration ("no digital sales in the plugin").
   - The listing must point at a deployment with `UPGRADE_IN_CHAT=off`.
7. **For Claude:**
   - a paid Claude plan to submit from;
   - the seven compliance acknowledgments (this server makes no money transfers and generates no media);
   - the *Allowed link URIs* entry for our own origin.
8. **Live payments** stay off. Going live needs a real Stripe account, live keys set on purpose, and a change to the code that refuses them. That is outside this bootcamp.

## 8. The ChatGPT setting: `UPGRADE_IN_CHAT=off`

OpenAI's plugin guidelines, section 5.1, don't let a listed plugin sell digital subscriptions, show plans, promote upgrades, or link to a checkout or upgrade page. A plugin may still explain that a feature needs a different plan. The Worker variable `UPGRADE_IN_CHAT` (in `wrangler.jsonc`, default `"on"`) switches the in-chat sales off while **keeping every limit**:

| | `on` (Claude, custom connectors) | `off` (ChatGPT listing) |
| --- | --- | --- |
| Limits checked on every call | yes | yes |
| Limit message | the reset date, plus the upgrade link for admins | the reset date, plus "a company owner or admin can change the plan in your Stockroom account" |
| `get_my_plan` | plan, usage, price and the upgrade link (admins) | plan and usage only: no price, no upgrade |
| `upgrade_plan` tool | listed | **not registered**, so the model never sees it |
| `/billing/upgrade` links | made for admins | none are made |

For a listing, deploy the same code as a separate Worker with the variable off, for example `npx wrangler deploy --name learn-mcp-step-20-chatgpt --var UPGRADE_IN_CHAT:off`. Companies then upgrade outside ChatGPT, in Claude or on a Stockroom account page. That separate Worker is not deployed in this step: the variable and its behaviour are built, but only the default `on` is covered by the automated tests.
