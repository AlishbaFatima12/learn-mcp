# Step 20: Billing and Distribution

Live MCP URL: https://learn-mcp-step-20.alishbafatima25.workers.dev/mcp

## What this step adds

- **Three plans in Neon:** the `plans` table holds Free, Pro and Team.

  | Plan | Units a month | Bulk imports | Price |
  | --- | --- | --- | --- |
  | Free | 100 | no | — |
  | Pro | 2,000 | yes | $19 a month |
  | Team | 10,000 | yes | $79 a month |

  Each company's plan is in `company_plans`, under row-level security; with no row it is on Free. Migrations `db/migrations/0015_billing.sql` and `0016_billing_no_truncate.sql` add these tables.
- **Usage counted per company on every call:**
  - `hardenTools` charges 1 unit before every tool runs, in the company's Durable Object `org:<orgId>`. Its synchronous storage counts exactly, and a call is either counted in full or not at all.
  - `get_my_plan` and `upgrade_plan` are free, so a company at its limit can still see why and upgrade (rule A16).
  - Reports cost 5 units per month covered, and imports 1 unit per 10 rows.
  - At the limit, the tool doesn't run. The message says how many units are used, that nothing was done, and the reset date (the 1st of next month, UTC). Admins also get an upgrade link.
- **Confirming costly work:** a report or import that uses 25% or more of the monthly limit first asks the user (form-mode elicitation, or the two-call fallback), stating its share. On Free, for example, a year report says "uses 60 of your company's 100 monthly units … (60% of the month)".
- **Stripe, in test mode only** (`src/stripe.ts`, the only file that reads the Stripe secrets):
  - `upgrade_plan` (owners and admins only) returns `input_required` with a **URL-mode elicitation** to Stripe Checkout. Clients without URL mode get a plain link instead. Card details never enter the chat.
  - The link is our own `/billing/upgrade?t=…`. It is sealed, works for 30 minutes, and is bound to the company, the user and the plan. When opened, it re-checks the role in D1, creates the Checkout session on the server, records the session against the company in `checkout_sessions`, then redirects to Stripe.
  - The code refuses live keys (`sk_live_`).
- **The webhook trusts only our own record.** `POST /stripe/webhook`:
  - verifies Stripe's signature on the raw body;
  - refuses live-mode events;
  - finds the company through one narrow SECURITY DEFINER lookup (`billing_company_for_checkout` or `billing_company_for_subscription`), which returns one `org_id` for one exact Stripe ID;
  - sets the tenant with the step 6 helper, then changes the plan.

  It never reads Stripe metadata or `client_reference_id`, and architecture rule A15 fails CI if `src/` ever does. Each event ID is stored once (`stripe_events`), and an event older than the last change applied is recorded as `stale` and ignored.
- **A cancellation stops queued work.** Import messages and report runs carry the plan they started under. Every run-time authority check also stops the work if the company's plan has dropped since, and records the reason.
- **`get_my_plan` and the plan card widget** show the plan, usage, reset date and (for admins) an upgrade button that opens our link with `app.openLink`. There is no checkout inside the widget.
- **`UPGRADE_IN_CHAT`** (`on` by default) can be set to `off` for a ChatGPT listing (OpenAI's guidelines, section 5.1). Then `upgrade_plan` isn't registered, and no prices or links are shown, but every limit still applies.
- **DISTRIBUTION.md:** the directory checklist completed for Claude and ChatGPT, privacy policy and terms drafts, a test account plan for reviewers, a screenshot plan, and what's still missing before a real submission.
- **Other new pieces:**
  - `npm run stripe:setup` creates the Pro and Team products and prices and the webhook endpoint in Stripe test mode. It pipes the signing secret into `wrangler secret put` without printing it.
  - CI: `.github/workflows/step-20-ci.yml`.
  - Versions `1.3.0` and `1.3.1` (CHANGELOG.md).

## Tenant isolation

- **No new tool takes a company or user ID.**
  - `get_my_plan` reads the caller's own company through `withTenantDb`.
  - Usage is counted only in the caller's company object `org:<orgId>`, which refuses another company's ID.
  - An upgrade link is bound to the company and admin who made it.
- **Row-level security on the billing tables.** `company_plans`, `checkout_sessions` and `stripe_events` have row-level security forced (`USING` and `WITH CHECK`), and `TRUNCATE` and `DELETE` are revoked. `plans` is shared reference data with no company rows.
- **The webhook has no signed-in user.** It finds the company only from our own record of the Checkout session or subscription, through the two narrow lookups, then works inside that company's tenant transaction.
- **New cross-tenant tests** in `test/tenancy/billing-isolation.test.ts`:
  - A's usage never moves B's count;
  - A using up its limit doesn't limit B;
  - B's company object refuses A's ID;
  - as B, A's billing rows can't be read, updated or inserted;
  - the lookups return one company ID for one exact Stripe ID, and nothing for a wildcard.
- **In `test/billing.test.ts`:** a session recorded for A with metadata and `client_reference_id` naming B changes only A's plan.
- **Own resources, nothing shared with step 19:**
  - D1 `learn-mcp-step-20-auth`, holding the sign-in accounts copied from step 19 (the dump was deleted);
  - KV `learn-mcp-step-20-cache`;
  - four queues (`learn-mcp-step-20-order-imports`, `-events` and their DLQs);
  - the Workflow;
  - the Durable Object namespace;
  - rate-limit namespace 1020;
  - two Hyperdrive configs, with query caching off, as `stockroom_app`.
- **Own Neon databases:** `step20` and `step20_enterprise` on branch `step-13`, copied from step 19's with `npm run db:copy`.

## Run, test, deploy

```bash
npm ci
cp .dev.vars.example .dev.vars    # new BETTER_AUTH_SECRET and CONFIRM_STATE_KEY; add your own sk_test_ key
cp .env.example .env              # NEON_PROJECT_ID, APP_DB_PASSWORD, local strings for step20*
npm run typecheck
npm run check:architecture
npm run evals:check
npm test                          # throwaway test_* databases on step-13, dropped at the end
npm run deploy
npm run smoke -- production
npm run stripe:setup              # once, after the Stripe test key is in .dev.vars and set as a secret
```

**Tests, 10 December 2026:**
- `npm run typecheck` is clean.
- `npm run check:architecture` passes: 17 searches, 0 crossings.
- `npm run evals:check` passes: 30 + 20 cases fit 36 tools.
- **While building, one file at a time:**
  - `test/billing.test.ts` and `test/tenancy/billing-isolation.test.ts`: **22 of 22 passed**;
  - `test/security.test.ts`: 11 of 11 passed;
  - `test/tools-contract.test.ts` passed, with the tool snapshot updated on purpose for the two new tools.
- **Full `npm test` in one run** (13:03 to 13:38 PKT, nothing else testing on `step-13`): **19 files, 234 of 239 passed**. It ran on throwaway databases on `step-13`, which were dropped at the end. The 5 failures and what was done about each:
  - three were old expectations that hadn't caught up with step 20, fixed in the tests:
    - `sales.test.ts` expected 34 tools and no `plan-card` widget;
    - `hardening.test.ts` allowed a `confirmation_token` only on destructive tools. Step 20's cost confirmation adds one to the two report tools, now marked `costly` in `TOOL_POLICY`.
  - two in `orders.test.ts` were Neon dropping connections ("Connection terminated unexpectedly") while another session copied databases on the same compute. The plan read failed closed (`usage_check_failed`), as it should.
- **The affected files re-run after the fixes:**
  - `hardening`, `orders` and `billing`: all passed;
  - `sales`: 13 of 13 passed.

**Deployed on 10 December 2026:**
- `learn-mcp-step-20` **v1.3.0**, version `3e185e88`, then **v1.3.1** (version `941d1a75`) after the live test: the URL-mode upgrade now waits 30 minutes, and the report tools are marked `costly`. Both use the step's own new secrets `BETTER_AUTH_SECRET` and `CONFIRM_STATE_KEY` (generated and piped straight into `wrangler secret put`, never printed or saved).
- Production Neon `step20` and `step20_enterprise` are migrated with 0015 and 0016 (`npm run db:migrate:env -- production`).
- `npm run smoke -- production` passed:
  - `GET /` is 200 and says `learn-mcp-step-20 v1.3.1 (production)`;
  - `POST /mcp` without a token is 401 with the resource metadata;
  - both discovery documents are 200.
- `npm run check:live -- --skip-evals` passed **19 of 19** checks on production. Two new test users, each in a new company on Free, can't see each other's orders, KPIs, dashboards or members. `get_my_plan` showed each company exactly its own calls (A 5, B 7). An unsigned Stripe webhook was refused, and B stayed on Free.
- Before Stripe is set up, `POST /stripe/webhook` answers 503 (no signing secret yet) and `upgrade_plan` says upgrades aren't available.

## Live test

Screenshots: `claude.png`, `claude-2.png`, `claude-3.png`, `claude-4.png`, `claude-5.png` (the usage limit), `chatgpt.png`, `stripe.png` (the email on Stripe's page is covered).

| Client | Prompt | What happened |
| --- | --- | --- |
| Claude | What plan are we on, and how much have we used this month? | `get_my_plan` opened the **plan card**: Free plan, 0 of 100 units used in 2026-12, 100 left, resets on 2027-01-01, bulk imports not included. As an owner I also saw the upgrade to Pro ($19 a month) on Stripe's page. (`claude.png`) |
| Claude | Make the 2026 sales report | `generate_sales_report` ran the report: revenue 5,295,550, 394 orders, 3,567 units, waiting for approval. (`claude-2.png`, `claude-3.png`) |
| Claude | Upgrade us to Pro. | `upgrade_plan` asked Claude to open Stripe's Checkout page (URL-mode elicitation). I **declined**, so nothing was charged and the plan stayed Free. Claude showed the call as "Failed" because it was declined. The plan card then showed 67 of 100 units used (67%) and an **Upgrade to Pro on Stripe** button. (`claude-4.png`) |
| Claude | Make the 2026 sales report again | The **usage limit** stopped it: the report needs 60 units and only about 24 were left on the Free plan this month. Claude said the limit resets on 1 January or sooner with Pro, and offered what costs no units (approve and publish the saved report). Nothing was run or charged. (`claude-5.png`) |
| ChatGPT | Use the Stockroom app: what plan are we on, and how much have we used this month? | ChatGPT didn't know about plans until I refreshed the connector, because it had kept the tool list from before step 20's tools. After reconnecting, it called `get_my_plan` (seen in the Worker's live log). |
| ChatGPT | Upgrade us to Pro. | ChatGPT has no URL-mode elicitation, so `upgrade_plan` gave the upgrade link. Stripe's sandbox Checkout opened outside the chat (`stripe.png`), and I paid with the test card 4242 4242 4242 4242. Stripe's `checkout.session.completed` webhook was verified and applied, and the company moved to **Pro**. |
| ChatGPT | What plan are we on now? | `get_my_plan` opened the **plan card**: **Pro plan**, status active, 67 of 2,000 units used, 1,933 left, bulk imports included, resets on 2027-01-01. It is the same company and the same count as in Claude. (`chatgpt.png`) |

**Changed after the live test:** the URL-mode upgrade's sealed state used the 5-minute expiry of a typed confirmation. That expiry didn't cause the "Failed" above, which came from declining. But paying on Stripe can take longer than 5 minutes, and an expired state would then refuse the app's return call. The state now lasts 30 minutes, the same as the upgrade link, and `test/billing.test.ts` checks it.

## Skipped or done by hand

- **No Neon branch `step-20`.** The project already has all 10 of the free plan's branches, so this step uses branch `step-13` with its own databases (`step20`, `step20_enterprise`).
- **One production Worker, no staging**, as in step 19. The ChatGPT-listing Worker (`UPGRADE_IN_CHAT=off`) is described in DISTRIBUTION.md, not deployed.
- **The first CI run came late.** The push of `80c1546` started no pipeline run, because GitHub had disabled Actions on the fork (its banner says it does this to forks to save compute). Actions was re-enabled on 10 December 2026. The first run, [48551631977](https://github.com/AlishbaFatima12/learn-mcp/actions/runs/48551631977), was cancelled at the tests job's 45-minute limit while another suite shared the Neon compute (no test had failed). The suite takes about 35 to 45 minutes, so the limit is now 60, and [run 48560815635](https://github.com/AlishbaFatima12/learn-mcp/actions/runs/48560815635) passed: checks, then the full test suite (45 minutes), then deploy-production after I approved it. Afterwards `/` returned 200 and `/mcp` without a token 401.
- **Nothing was submitted to a directory.** DISTRIBUTION.md lists what's still missing: hosted privacy and terms pages, a docs page, an icon, listing screenshots and the reviewer accounts.
- **Stripe was set up by hand on 10 December 2026, in test mode:**
  - I created the Stripe account, choosing United States as the country, because Stripe doesn't list Pakistan. The account is never activated, so it can't take real payments.
  - I made a **restricted** test key (`rk_test_…`), put it in `.dev.vars` and set it with `npx wrangler secret put STRIPE_SECRET_KEY`.
  - `npm run stripe:setup` created Stockroom Pro ($19 a month) and Stockroom Team ($79 a month), and the webhook endpoint `/stripe/webhook` for the three events. It stored `STRIPE_WEBHOOK_SECRET` as a Worker secret without printing it.
  - A check with the key created a test Checkout session (then expired it), and the live webhook now answers 400 to an unsigned call.

  Claude never typed or saw a key, and the code refuses live keys.
- **Done outside the code:**
  - created the resources above;
  - copied the sign-in accounts from `learn-mcp-step-19-auth`;
  - copied the Neon databases with `npm run db:copy`;
  - set new production secrets `BETTER_AUTH_SECRET` and `CONFIRM_STATE_KEY` (different from step 19's and from `.dev.vars`);
  - ran every Wrangler, Neon and npm command with `NODE_OPTIONS=--dns-result-order=ipv4first`.
- **No live evals:** step 20 adds no eval set. `npm run evals:check` confirms the existing sets still fit the tools.
- **GitHub:** the `production` environment and the repository secrets are the ones step 18 uses. CI needs no Stripe key: the tests stub Stripe's API and sign webhooks with a test-only secret.

### Why Stripe here, when I use Paddle

For context: I run Paddle in production for my own product, Beepsme. Paddle is a merchant of record: it sells to the customer itself and handles sales tax and VAT. Stripe is a payment processor: the seller stays responsible for tax, unless it adds Stripe Tax. The bootcamp's stack names Stripe test mode for step 20.

**My Paddle experience with Beepsme:** for Beepsme I set up Paddle's test mode myself. I added all the prices, made test runs of the checkout, and then checked in practice that the payments were authenticated before going live. Here I used Stripe test mode because the bootcamp names it for step 20; the steps were the same: prices first, test payments, then check that only a verified payment changes the plan.

## Reflection

- **What I learned:** The most important thing I learned was connecting a Stripe payment method.
- **What was hard, and how I got past it:** The hardest part was the Stripe webhook. Stripe doesn't list Pakistan, so I made a US test account, set up the webhook with a test key, and paid with the test card until my company really moved to Pro.
- **What I will learn next on my own:** Next I will learn Paddle billing.

## After grading: tests that depended on timing (fixed 14 December 2026, tag `step-20-done-v2`)

- **What the Board found:** in one full run on a fast local Postgres, three cross-tenant tests failed with "Rate limit reached". The suite makes every write as the same two admins, which is more than the limit of 20 writes a minute allows. Over Neon the tests are slow enough that the minute passes between them; on a fast database it doesn't.
- **How I reproduced it:** I stretched the write window from 60 seconds to 1 hour for one local run only, which acts like a very fast database. The same three tests failed: "renders injected text as quoted data…", "each company's import writes orders only into its own database…" and "each run carries its company in the envelope…". (Two tests of the window itself in `drafts.test.ts` also failed in that run, as expected, because they test the 60-second window.) I then put the window back to 60 seconds.
- **The fix (tests only, no server code changed):** a `resetWriteLimit` helper in `test/helpers.ts` empties one user's write window in their Durable Object, and the cross-tenant suite calls it in a `beforeEach` for both admins and A's member. So each test starts with an empty window, and no test depends on how fast the ones before it ran. The tests of the limit itself still use their own users and never reset it.
- **Proof:**
  - with the 1-hour window: `test/tenancy/cross-tenant.test.ts` **45 of 45 passed** (3 failed before the fix);
  - with the real 60-second window: typecheck and `scripts/check-architecture.sh` pass. In the full run, 13 files passed and 6 hit Neon network errors ("Neon timeout", "Connection terminated unexpectedly"), with no "Rate limit reached" anywhere. I re-ran those 6 files: **110 of 110 passed**. Together that is all 239 tests.
