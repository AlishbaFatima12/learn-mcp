# Step 18: Deploying and Testing on claude.ai, Claude Desktop and ChatGPT

Live MCP URL (production): https://learn-mcp-step-18.alishbafatima25.workers.dev/mcp

Staging: https://learn-mcp-step-18-staging.alishbafatima25.workers.dev/mcp

Project defence video: https://youtu.be/oUUAJewdhm0

## What this step adds

A copy of the step 17 server, released the way a paying customer's server should be: through staging, a release gate and a person's approval, with a way back.

- **Three environments in `wrangler.jsonc`.** Nothing is shared between them: each has its own D1 sign-in database, KV settings cache, four queues, report Workflow, Durable Object namespace, rate-limit namespace and two Hyperdrive configs, which reach its own Neon databases.

  | Environment | Worker | Neon databases (branch `step-13`) | Rate-limit namespace |
  | --- | --- | --- | --- |
  | dev (top level) | `learn-mcp-step-18-dev` (runs locally with `npm run dev`; not deployed) | `step18_dev`, `step18_dev_enterprise` | 3018 |
  | staging (`--env staging`) | `learn-mcp-step-18-staging` | `step18_staging`, `step18_staging_enterprise` | 2018 |
  | production (`--env production`) | `learn-mcp-step-18` | `step18`, `step18_enterprise` (until 10 December 2026, `neondb` and `tenant_enterprise`, shared with steps 13 to 17) | 1018 |

  - npm scripts: `deploy:dev`, `deploy:staging`, `deploy:production` (plain `deploy` means staging), `db:auth:migrate:<env>` for D1, and `db:migrate:env -- <env>` for that environment's Neon databases.
  - No secret is in the config. `BETTER_AUTH_SECRET` and `CONFIRM_STATE_KEY` were generated fresh for each environment and uploaded with the first deploy, so staging's and production's differ.
- **A version that shows.** `package.json` is at **1.1.0**. `src/version.ts` reads it, the MCP server reports it, and `GET /` starts with `learn-mcp-step-18 v1.1.0 (production)`. A new `ENVIRONMENT` variable says which environment answered. CI tags each Cloudflare version with it (`--tag v1.1.0`).
- **CI/CD** (`.github/workflows/step-18-ci.yml`), extending step 17's:
  - on every push and pull request: `checks` (retrieval eval, architecture check, typecheck, `evals:check`) and `tests` (the whole suite, including the cross-tenant suite);
  - on a push to `main`: `deploy-staging` (D1 and Neon migrations, deploy, smoke check), then `staging-gate`, then `deploy-production`;
  - `deploy-production` runs in the GitHub environment `production`, so it waits for a required reviewer to approve.
- **The release gate** (`npm run gate:staging`, `scripts/staging-gate.mjs`), run against the deployed staging Worker before anyone can approve production:
  - It makes two new users through the real OAuth flow (`scripts/staging-users.mjs`: client registration, PKCE, sign-up, consent, token). Each gets a personal company of its own. Company A gets the sample sales data.
  - It checks that A sees its orders and SO-1042, while B sees no orders, gets "no order" for SO-1042, and has an empty sales summary. Each member list shows only its own user.
  - It checks that `/mcp` refuses a request without a token, and that **production refuses A's staging token** (401), because the environments share no sign-in.
  - Then it runs the step 17 eval (`scripts/run-evals.mjs`) against staging. The tool definitions come from staging's live `tools/list`, and the read-only connector part runs as user A. The gate fails if fewer cases pass than in `evals/eval-baseline.json` (27 of 30, from step 17).
  - Finally it deletes company A's seeded rows.
  - `run-evals.mjs` now also writes `evals/results-auto.json` (git-ignored) for the gate.
- **`npm run smoke -- <env>`** (`scripts/smoke.mjs`) checks `/` (200, with this version and environment), `/mcp` (401 with the resource metadata header) and both discovery documents. It runs after every CI deploy, and after a rollback with `--any-version`.
- **`TEST-PLAN.md`**: the cross-client manual test plan. It covers all 32 tools and the 4 widgets (sales chart, orders table, order form, task status), plus sign-in, the company picker, tenant isolation and recoverable errors. Each row has a box for claude.ai, Claude Desktop and ChatGPT.
- **`evals/results-manual.md`** is step 17's sheet, copied with the step. Its 6 filled rows are step 17's manual results; I did not run a new manual eval pass in step 18. Step 18's hand testing in Claude and ChatGPT is the six-prompt pass under "Live test" below and in `TEST-PLAN.md`.
- **`RELEASE.md`**: the release checklist. It covers versioning, the changelog, backward-compatible migrations, staging and the gate, the approval, a gradual rollout with `wrangler versions upload` / `versions deploy` percentages, what to watch in logs and traces in the first hour, and rollback.
- **`CHANGELOG.md`**, starting at 1.1.0.

### Practice rollback (staging, 7 December 2026)

1. Staging ran **v1.1.0**, version `5898b1f4`.
2. I deployed a practice release, **v1.1.1-practice** (version `1e26adf1`, same code, version bumped only for the drill). The smoke check showed `v1.1.1-practice (staging)`, and `package.json` went back to 1.1.0 straight after.
3. At 16:34 UTC I ran `npx wrangler rollback 5898b1f4-bb5b-44c8-b109-ddd395710b74 --env staging --message "Rollback drill: back to v1.1.0"`. It took about 11 seconds.
4. `npm run smoke -- staging` passed and showed `v1.1.0 (staging)` again. `wrangler deployments list --env staging` lists the rollback as its own deployment ("Rollback drill: back to v1.1.0", 100% on `5898b1f4`).

The rollback only changed which Worker version serves traffic; no data was touched (RELEASE.md, section 5).

## Tenant isolation

- **The cross-tenant suite** (`test/tenancy/`, plus `test/security.test.ts` and `test/hardening.test.ts`) is unchanged and runs in CI on every push. `deploy-staging` waits for it.
- **The cross-tenant check against staging** runs in the release gate before every production approval (the 12 checks above). It uses two real users in two companies on the deployed Worker, with its real tokens, D1, Hyperdrive and Neon. I ran it by hand on 7 December 2026: **12 of 12 passed** (with `--skip-evals`).
- **No tenant data or settings are shared between environments:**
  - each environment has its own D1 (accounts, companies, tenant registry), KV (settings cache), Durable Objects (drafts, audit log, subscriptions), queues and Neon databases;
  - a token is bound to its environment's `/mcp`, and the gate proves production refuses a staging token;
  - staging's companies hold sample data seeded from the demo company, never a copy of production's rows.
- The sign-in accounts (users and companies, not business data) were copied from step 17 into all three D1s, so you can sign in to each environment as yourself. The tenant registry keeps Indus Industrial on the dedicated tier, and each environment's `HYPERDRIVE_ENTERPRISE` points at that environment's own dedicated database.

## Run, test, deploy

```bash
npm ci
cp .dev.vars.example .dev.vars    # then set BETTER_AUTH_SECRET and CONFIRM_STATE_KEY (dev only)
cp .env.example .env              # NEON_PROJECT_ID, APP_DB_PASSWORD, local strings for step18_dev*
npm run typecheck
npm run check:architecture
npm run evals:check
npm test                          # throwaway test_* databases on step-13, every test, databases dropped
npm run dev                       # the dev environment, locally

npm run db:migrate:env -- staging # Neon migrations for one environment
npm run deploy:staging            # or let CI do it on a push to main
npm run smoke -- staging
npm run gate:staging              # needs ANTHROPIC_API_KEY in .dev.vars for the eval part (or add --skip-evals)
npm run deploy:production         # by hand only in an emergency; normally CI after approval
```

**Deployed on 7 December 2026** (both tagged `v1.1.0`):
- staging, version `5898b1f4`;
- production, version `fee2eddb`.

**Checks on both:**
- `/` returns 200 and names the version and the environment;
- `/mcp` without a token returns 401, with `WWW-Authenticate` pointing at the protected-resource metadata;
- `/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-authorization-server/api/auth` return 200;
- each D1 has the copied accounts: 2 users, 2 members, 2 companies and 1 tenant row.

**Tests:**
- `npm run typecheck` is clean.
- `npm run check:architecture` passes: 13 searches, 0 crossings.
- `npm run evals:check` passes: 30 cases fit 32 tools.
- **Full `npm test`** (7 December 2026, 16:37 to 17:08 UTC), on throwaway databases `test_20261207163702` and `test_dedicated_20261207163702` on `step-13`, both dropped at the end: 16 files and 205 tests. **181 passed, 16 failed and 8 were skipped** (exit 1).
  - **Why it failed:** every failure was the database, not the code: "Connection terminated unexpectedly", a Neon "internal error", a 90-second timeout, and tools answering with an error where data was expected. Another test run started on the same small compute at 17:00 UTC (database `test_20261207170019`, not from this step). Step 17's notes record the same thing: two suites at once make Neon drop connections. The 8 skipped tests were in `orders.test.ts`, whose setup lost its connection.
  - **Rerun of only the 7 failed files**, once the compute was quiet (17:16 to 17:26 UTC): **7 files, 70 of 70 passed** (exit 0). With the 9 files that passed in the full run, all 205 tests have passed. They just didn't all pass in one run.
  - That leftover `test_20261207170019` and `test_dedicated_20261207170019` belong to the other run. I left them; they are safe to drop by hand once no test run is going.

## Resources

All of this step's own, created on 7 December 2026:

- D1: `learn-mcp-step-18-dev-auth`, `learn-mcp-step-18-staging-auth`, `learn-mcp-step-18-auth`, each with the auth migrations and the accounts copied from `learn-mcp-step-17-auth`.
- KV: `learn-mcp-step-18-dev-cache`, `learn-mcp-step-18-staging-cache`, `learn-mcp-step-18-cache`.
- Queues: `<worker>-order-imports`, `-order-imports-dlq`, `-events` and `-events-dlq`, for each of the three Worker names (12 queues).
- Workflows: `learn-mcp-step-18-dev-sales-report`, `learn-mcp-step-18-staging-sales-report`, `learn-mcp-step-18-sales-report`.
- Hyperdrive (query caching off, as `stockroom_app`): `learn-mcp-step-18-dev` and `-dev-enterprise`, `learn-mcp-step-18-staging` and `-staging-enterprise`, `learn-mcp-step-18` and `-enterprise`.
- Neon databases on branch `step-13`:
  - `step18_dev`, `step18_dev_enterprise`, `step18_staging` and `step18_staging_enterprise`, each migrated, with Lahore Distributors (shared) and Indus Industrial (dedicated) seeded from the demo company;
  - production: `step18` and `step18_enterprise`. Until 10 December 2026 production used `neondb` and `tenant_enterprise`, shared with steps 13 to 17. That day each step from 13 to 18 got its own two databases, copied from those (see "Own databases" below).
- Rate-limit namespaces 3018 (dev), 2018 (staging) and 1018 (production).
- Secrets `BETTER_AUTH_SECRET` and `CONFIRM_STATE_KEY` on staging and production, different in each.
- CI: `.github/workflows/step-18-ci.yml`.
- **No custom domain.** I don't own one, so every environment is on its `workers.dev` URL. Adding one later means a `routes` entry with `custom_domain: true` in the production environment and a new `BETTER_AUTH_URL`. Tokens are bound to the URL, so every app would have to reconnect.

## Live test

I typed these in each client, connected to the production URL above, following `TEST-PLAN.md`. The screenshots `claude.png` and `chatgpt.png` show the two chats.

| Client | Prompt | What showed |
| --- | --- | --- |
| Claude | The six prompts in `TEST-PLAN.md`, one at a time, in one chat | The January–June 2026 report ran and finished: PKR 1,661,160 from 79 orders, held for an admin's approval, with its report ID. The discount answer cited the policy (10% on my own authority, more with the sales manager's written approval). `list_my_companies` showed one company, Lahore Distributors, with me as admin. |
| ChatGPT | The same six prompts, in a new chat with the app chip | The List orders widget opened for prompt 3. For prompt 4, the report status card showed revenue 1,661,160, 79 orders and 1,129 units by month, "Report generated successfully", awaiting approval. These are the same figures Claude got. |

## Skipped or done by hand

- **Set up by hand in GitHub** (the fork's Settings), before the first push to `main`:
  - **Repository secrets** (Secrets and variables > Actions):
    - `NEON_API_KEY`, `NEON_PROJECT_ID`, `APP_DB_PASSWORD`: already there from step 17.
    - `CLOUDFLARE_API_TOKEN` (new): a token for this account only, from the "Edit Cloudflare Workers" template, plus Account > D1 Edit, Queues Edit and Hyperdrive Edit.
    - `CLOUDFLARE_ACCOUNT_ID` (new): from `npx wrangler whoami`.
    - `ANTHROPIC_API_KEY` (new): ideally a dedicated key for the evals.
  - **Environments:** create `production` and add myself as a **required reviewer**. That is the manual approval. `staging` is created by the first run and needs no rule.
  - Until these exist, the deploy and gate jobs fail and name the missing secret.
- **First full pipeline run, 9 December 2026** (GitHub Actions run 48311071933, attempt 4, on the fork): checks, tests, deploy-staging, staging-gate and deploy-production all succeeded. Production went out only after I approved it under **Review deployments**.
  - Attempts 1 to 3 failed in the gate. The first ran before the secrets were set, and the next two stopped at the eval when the Anthropic API credit ran out. Topping up the credit was the only fix needed, with no code change.
  - The gate passed all 12 cross-tenant checks on staging, including "production refuses a staging token". The eval ran against staging's live `tools/list` and was at or above the 27-of-30 baseline. The visible misses were the known three: `best-customers`, `submit-draft` and `long-report-task`. The full results are in the run's `eval-results` artifact.
  - After the deploy, production's `/` reports v1.1.0 (production), and `/mcp` without a token gives 401.
  - The connector part still has no baseline (`"connector": null`). I'll record it in `evals/eval-baseline.json` on purpose, in its own commit.
  - **The release gate's live eval results** are committed in `evals/results-gate-staging.md`: the gate run of 10 December 2026, against staging's live `/mcp` with `claude-opus-5-5`, passed **27 of 30** by choice and **14 of 17** through the MCP connector. `evals/results-auto.md` is the earlier local run of 7 December, made before a test-user token was set, which is why its connector part says "Not run".
- **Staging's search data:** staging's and dev's databases have the sample sales data but no product embeddings or policy passages (`npm run embed` needs a Workers AI token). So `find_products` and `search_sales_policy` abstain there instead of answering. Production keeps its embeddings and policies.
- **Test users on staging:** each gate run leaves two small test accounts (`ci-a-…@stockroom-ci.test`, `ci-b-…`) and their empty personal companies in staging's D1. Their sales rows are deleted at the end of the run.
- **Dev is not deployed.** It runs locally with `npm run dev`. `npm run deploy:dev` would deploy it after its two secrets are set with `--env=""`.
- **No Neon branch `step-18`**, because the project has all 10 of the free plan's branches. Like steps 14 to 17, this step uses branch `step-13`, with a separate database per environment.
- **Done outside the code:**
  - created the resources above;
  - copied the sign-in accounts (user, account, organization, member and tenant tables) from `learn-mcp-step-17-auth` into the three new D1s, with `wrangler d1 export --no-schema` and `d1 execute --remote`, and deleted the dump file afterwards;
  - migrated and seeded the dev and staging Neon databases;
  - ran the practice rollback;
  - ran every Wrangler, Neon and npm command with `NODE_OPTIONS=--dns-result-order=ipv4first` (IPv6 to Cloudflare and Neon times out from my machine).
- **Leftover test databases:** branch `step-13` still has `test_*` databases that other test runs left behind:
  - `test_20261206122230` and `test_20261206180738`, each with its `test_dedicated_` twin, from interrupted runs on 6 December;
  - `test_20261207170019` and its twin, from the run that overlapped mine.
  
  They are safe to drop by hand in the Neon Console once no test run is going. I didn't drop them.
- After this release, connect the **production** URL as a new app in Claude and ChatGPT (it's a new URL, so new tokens), and start a new chat.

## Own databases (10 December 2026)

Until 10 December 2026, steps 13 to 18 all read the same two Neon databases, `neondb` and `tenant_enterprise` on branch `step-13` (the free plan's 10 branches were used up). Now this step has its own, `step18` and `step18_enterprise`, on the same branch:

- **Copied** with step 19's `scripts/copy-database.mjs`: it migrates the new database, then copies every table in foreign-key order and moves the sequences on. Afterwards every table's row count was compared with the source, and all matched.
- **Re-pointed** this step's two Hyperdrive configs (`learn-mcp-step-18`, `learn-mcp-step-18-enterprise`) at them with `wrangler hyperdrive update <id> --database step18`. Then I changed `scripts/environments.mjs`, so the pipeline's production migration now runs on `step18` and `step18_enterprise`.
- **Checked live:** `/` returns 200 and `/mcp` without a token returns 401; a new test user signed in through OAuth, and `list_orders` answered. Neon's `pg_stat_activity` showed the app role (`stockroom_app`) connected to `step18`, and no step connected to `neondb` any more.
- `neondb` and `tenant_enterprise` are kept, unused, as a backup.

So a migration or a test write in one step can no longer change another step's data.

The push of that change (`2ef6bcf`) started no pipeline run: GitHub had disabled Actions on the fork (its banner says it does this to forks to save compute), which is also why the re-run of run 48354475390 stayed queued. I re-enabled Actions on 10 December 2026, and the next push (`e71b027`) ran the whole pipeline, [run 48545804734](https://github.com/AlishbaFatima12/learn-mcp/actions/runs/48545804734): checks, tests, deploy-staging and the staging gate passed; I approved production, and deploy-production migrated `step18` and `step18_enterprise` and passed its smoke check. Afterwards `/` returned 200, `/mcp` without a token 401, a new test user's `list_orders` answered, and `pg_stat_activity` showed production connected to `step18`, with nothing connected to `neondb`.

**After grading (14 December 2026, tag `step-18-done-v2`).** The `step-18-done` tag (10 December) already had this change, but `RELEASE.md` and `.env.example` still named `neondb` and `tenant_enterprise`, so the tag read as if production still shared them. I corrected `RELEASE.md` and `.env.example`; no code, Hyperdrive ID or data changed. Checked again the same day:

- `wrangler hyperdrive list`: `learn-mcp-step-18` reaches `step18` and `learn-mcp-step-18-enterprise` reaches `step18_enterprise`, the IDs in `wrangler.jsonc`.
- In both databases (read-only queries as the owner): the copied data (859 orders across 4 companies in `step18`, 8 in `step18_enterprise`), all 14 migrations, row-level security forced on all 12 tables, and `stockroom_app` allowed to connect.
- Live: `/` returns 200 and `/mcp` without a token returns 401.

## Reflection

- **What I learned:** In step 18 we used 3 environments, dev, staging and production, each with its own database, sign-in and secrets, and a GitHub pipeline for deploying to staging and production. We tested the security of user A and user B.
- **What was hard, and how I got past it:** The hardest part was the pipeline: it failed 3 times because of missing secrets and security. I fixed it by putting the secrets and tokens in correctly and adding credit.
- **What I will learn next on my own:** Next I will learn to create a dashboard for orders and to manage security.
