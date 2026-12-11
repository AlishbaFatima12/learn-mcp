# Release checklist (Stockroom Inventory, step 21)

How a change gets from a commit to A&U EnergyDynamics' staff, and back out again if it's bad. Copy the checklist into the release's notes (or a GitHub issue) and tick it as you go.

| Environment | Worker | Deployed by | Data |
| --- | --- | --- | --- |
| dev | `npm run dev` on your machine only | never deployed | local D1; Neon `step21_dev`, `step21_dev_enterprise` |
| staging | `learn-mcp-step-21-staging` | CI on every push to `main`, after checks and tests (or `npm run deploy:staging`) | D1 `learn-mcp-step-21-staging-auth`, its own queue, DLQ and Workflow; Neon `step21_staging`, `step21_staging_enterprise` |
| production | `learn-mcp-step-21` | CI after staging passes **and** a person approves (or `npm run deploy` by hand) | D1 `learn-mcp-step-21-auth`, its own queue, DLQ and Workflow; Neon `step21`, `step21_enterprise` |

Every environment has its own secrets, Hyperdrive configs, rate-limit namespace and databases, all on Neon branch `step-13`; nothing is shared with another environment or another step.

## 1. Version and changelog (before you merge)

- [ ] **Pick the version** in `package.json` (semantic versioning): MAJOR when a tool or field is removed or renamed or a required argument is added, MINOR for a new tool, argument or field, PATCH for a fix with the same contract. `GET /` and the MCP server info report it (`src/version.ts`), and CI tags the Cloudflare version with it.
- [ ] **A breaking change keeps the old way for one release**, and says so in the changelog.
- [ ] **`CHANGELOG.md`**: the version, the date, and what changed for users.
- [ ] **Tool contract**: if a tool's name, description or schema changed, `evals/tools.snapshot.json` was updated on purpose (`test/tools-contract.test.ts` fails otherwise), and `npm run evals:check` passes.
- [ ] **Migrations are backward compatible**: the old code still works on the new schema (add columns; don't rename or drop them in the same release). Rollback undoes code, never data.
- [ ] `npm run typecheck`, `npm run check:architecture`, `npm run evals:check` and `npm test` pass (in the pull request's CI run).

## 2. Staging (automatic)

`.github/workflows/step-21-ci.yml`, job `deploy-staging`, after `checks` and `tests`:

- [ ] Migrates staging's D1 (`npm run db:auth:migrate -- --env staging`) and Neon databases (`npm run db:migrate:env -- staging`).
- [ ] Deploys `learn-mcp-step-21-staging`, then `npm run smoke -- staging`: `/` is 200 with the version, `/mcp` is 401 with the resource metadata pointer, the discovery documents are 200.
- [ ] Runs `npm run check:live -- staging`: two new test users sign in through the real OAuth flow, each alone in a new company; A gets the solar sample catalogue; B sees none of A's stock, orders, SKUs, dashboard numbers, members or alerts, and B's write naming A's SKU changes nothing.
- [ ] For a release that changes tool descriptions: `npm run check:live -- staging --evals` by hand (costs a little Claude API credit), and compare with the baseline in NOTES.md.

## 3. Production (manual approval)

- [ ] In the workflow run, **Review deployments > production > Approve**. Only the environment's required reviewer can.
- [ ] `deploy-production` migrates production's D1 and both Neon databases, runs `wrangler deploy --env production --tag v<version>`, then `npm run smoke -- production`.
- [ ] Note the new **version ID** (`npx wrangler deployments list --env production`) and the **previous** one: the previous ID is your rollback target.

## 4. Watch after the release (the first hour)

In the Cloudflare dashboard, **Workers & Pages > learn-mcp-step-21 > Observability** (OBSERVABILITY.md has the fields):

- [ ] **Errors**: `event = tool_call` and `outcome = error`, against the hour before. Any `errorType = exception_*` is a bug.
- [ ] **Refusals that shouldn't happen**: `errorType = forbidden` going up means a role check changed; `outcome = confirm_refused` going up means confirmations broke.
- [ ] **Purchase orders**: `purchase order workflow failed` log lines; **Workflows > learn-mcp-step-21-po-approval** for runs stuck or errored.
- [ ] **Alerts**: the `learn-mcp-step-21-events-dlq` dead-letter queue should stay empty.
- [ ] **Clients**: TEST-PLAN.md in claude.ai, Claude Desktop and ChatGPT; at least sections A and B and every row the release touched.
- [ ] **Decide**: errors up, or a client broken: roll back now (section 5). Quiet after an hour: the release stays.

## 5. Rollback (one step, about 10 seconds)

```bash
npx wrangler deployments list --env production                                  # find the last good version ID
npx wrangler rollback <last-good-version-id> --env production --message "Rollback: <why>"
npm run smoke -- production --any-version                                       # GET / now shows the older version
```

- [ ] `GET /` shows the old version number, and the smoke check passes.
- [ ] Rollback restores **the Worker's code and configuration only**. D1 and Neon rows and schema, queue messages, Durable Object storage and **Workflow runs already in flight** stay as they are, so purchase orders waiting for approval keep waiting and the older code must still understand them (another reason migrations stay backward compatible). A release whose migration broke data needs a fix forward (a new migration), not a rollback.
- [ ] A rollback skips CI. Fix the bug on a branch and let the fix go through checks, tests, staging and the approval like any release.
- [ ] Write the rollback in `CHANGELOG.md` (version, why, when) and tell A&U.

The rollback was practised on staging in step 18 (7 Dec 2026, about 11 seconds); step 21 uses the same commands with `--env`.

## 6. Secrets and access

- [ ] Each environment's secrets are its own and live only in Cloudflare: `npx wrangler secret put BETTER_AUTH_SECRET --env staging` (and `--env production`), the same for `CONFIRM_STATE_KEY`. Never in `wrangler.jsonc`, never in git.
- [ ] CI's secrets are repository secrets: `NEON_API_KEY`, `NEON_PROJECT_ID`, `APP_DB_PASSWORD`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`. No Anthropic key in CI (the connector eval runs by hand).
- [ ] Rotating `BETTER_AUTH_SECRET` signs everyone out of that environment; rotating `CONFIRM_STATE_KEY` voids confirmations in flight (5 minutes at most). Do either right after a release, not during one.
