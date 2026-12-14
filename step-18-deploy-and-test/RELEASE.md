# Release checklist (step 18)

How a change gets from a commit to Stockroom's customers, and back out again if it's bad. Copy the checklist into the release's notes (or a GitHub issue) and tick it as you go.

Environments (all on workers.dev, no custom domain; see `wrangler.jsonc`):

| Environment | Worker | Deployed by | Data |
| --- | --- | --- | --- |
| dev | `learn-mcp-step-18-dev` | `npm run dev` locally (`npm run deploy:dev` if needed) | its own D1, KV, queues; Neon `step18_dev*` |
| staging | `learn-mcp-step-18-staging` | CI, on every push to `main` | its own D1, KV, queues; Neon `step18_staging*` |
| production | `learn-mcp-step-18` | CI, after the staging gate **and** a person's approval | its own D1, KV, queues; Neon `step18*` (until 10 Dec 2026 `neondb`, `tenant_enterprise`) |

## 1. Version and changelog (before you merge)

- [ ] **Pick the version** (semantic versioning, in `package.json`): MAJOR for a change that breaks clients (a tool or field removed or renamed, a required argument added), MINOR for a new tool, argument or field, PATCH for a fix with the same tool contract. The version is shown by `GET /` and reported as the MCP server's version (`src/version.ts`), and CI tags the Cloudflare version with it.
- [ ] **A breaking change keeps the old way for a while.** Keep the old field or tool working beside the new one for at least one release, say so in the changelog, and remove it in a later MAJOR release.
- [ ] **`CHANGELOG.md`**: add the version, the date, and what changed for users (Added, Changed, Fixed, Removed), plus any migration.
- [ ] **Tool contract**: if a tool's name, description or schema changed, `evals/tools.snapshot.json` was updated on purpose (the contract test fails otherwise), and the eval baseline still holds.
- [ ] **Migrations are backward compatible**: the old code still works on the new schema (add columns, don't rename or drop them in the same release). Rollback undoes code, never data.
- [ ] `npm run typecheck`, `npm run check:architecture`, `npm run evals:check` and `npm test` pass locally (or in the pull request's CI run).

## 2. Staging (automatic on push to `main`)

CI (`.github/workflows/step-18-ci.yml`) runs `checks` and `tests` (the whole suite, cross-tenant suite included), then:

- [ ] `deploy-staging`: D1 and Neon migrations for staging, `wrangler deploy --env staging --tag v<version>`, then `npm run smoke -- staging` (`/` 200 with the version, `/mcp` 401, discovery documents 200).
- [ ] `staging-gate` (`npm run gate:staging`): the **cross-tenant check against staging** (two new users in two companies over the real `/mcp`; production refuses a staging token) and the **evals against staging**. Production stays blocked if fewer cases pass than `evals/eval-baseline.json`. The results are kept as the run's `step-18-eval-results` artifact.
- [ ] Read the gate's output before approving, not just its colour: which eval cases failed, and are they the known ones?

## 3. Production (manual approval)

- [ ] In the workflow run, **Review deployments > production > Approve**. Only the environment's required reviewer can.
- [ ] `deploy-production` runs the same migrations, deploy and smoke check for production.
- [ ] Note the new **version ID** (`npx wrangler deployments list --env production`) and the **previous** one: the previous ID is your rollback target.

### Gradual rollout (for a risky release)

Instead of approving the all-at-once deploy, release to a share of traffic by hand:

```bash
npm run build
npx wrangler versions upload --env production --tag v<version> --message "v<version>"   # uploads, serves no traffic yet
npx wrangler versions deploy <new-id>@10% <old-id>@90% --env production               # 10% of requests get the new version
# watch section 4 for 15 to 30 minutes, then
npx wrangler versions deploy <new-id>@100% --env production
```

- [ ] Both versions run at once during a split, so both must work with the same D1 and Neon schema (see "backward compatible" above).
- [ ] A version that adds a Durable Object migration can't be split: deploy it at 100%. Check the [gradual deployments page](https://developers.cloudflare.com/workers/versions-and-deployments/gradual-deployments/) for what else can't.
- [ ] One user may hit different versions on different requests during a split, which is fine here: every request is stateless and the state lives in D1, Neon and Durable Objects.

## 4. Watch after the release (the first hour)

In the Cloudflare dashboard, **Workers & Pages > learn-mcp-step-18 > Observability** (OBSERVABILITY.md has the field list):

- [ ] **Errors.** Logs: `event = tool_call` and `outcome = error`. Compare with the hour before the release. Any `errorType = exception_*` is a bug.
- [ ] **Refusals that shouldn't happen.** `outcome = refused` with `errorType = forbidden` going up means a role check changed; `outcome = confirm_refused` going up means confirmations broke (look at `errorType`: `confirmation_bind`, `confirmation_expired`, `confirmation_mac`).
- [ ] **Speed.** Traces: span `mcp.tool <name>` by duration, for the tools you changed. Slow `neon.connect` is Hyperdrive or a sleeping compute; slow `neon.transaction` is the query.
- [ ] **Background work.** Spans `queue.consume …` and `workflow.create sales-report`; the dead-letter queues (`learn-mcp-step-18-*-dlq`) should stay empty.
- [ ] **Metrics.** Requests, errors (5xx) and CPU time on the Worker's Metrics tab, against the previous version.
- [ ] **Clients.** Run the cross-client test plan (TEST-PLAN.md) in claude.ai, Claude Desktop and ChatGPT. At minimum, sections A and B and every row the release touched.
- [ ] **Decide.** Errors up, or a client broken: roll back now (section 5), fix later through the pipeline. Quiet after an hour: the release stays.

## 5. Rollback (one step, about 10 seconds)

```bash
npx wrangler deployments list --env production          # find the last good version ID
npx wrangler rollback <last-good-version-id> --env production --message "Rollback: <why>"
npm run smoke -- production --any-version                # GET / now shows the older version
```

- [ ] `GET /` shows the old version number, and the smoke check passes.
- [ ] Rollback restores **the Worker version only** (its code and configuration). D1 rows, Neon rows and schema, KV, queue messages and Durable Object storage stay as they are ([rollbacks](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)), so a release whose migration broke data needs a fix forward (a new migration), not a rollback.
- [ ] A rollback skips CI. Afterwards, fix the bug on a branch, and let the fix go through staging, the gate and the approval like any release.
- [ ] Write the rollback in `CHANGELOG.md` (version, why, when) and tell affected customers.

**Practised on staging** on 7 December 2026: practice release `v1.1.1-practice` (version `1e26adf1`) rolled back to `v1.1.0` (version `5898b1f4`) in about 11 seconds; the smoke check passed on the old version. Details in NOTES.md.

## 6. Secrets and access

- [ ] Secrets differ per environment and live only in Cloudflare: `npx wrangler secret put BETTER_AUTH_SECRET --env staging|production` (and `CONFIRM_STATE_KEY`). Never in `wrangler.jsonc`, never in git (`.dev.vars` and `.env` are git-ignored; `.dev.vars.example` has placeholders only).
- [ ] CI's secrets are repository secrets (NOTES.md lists them). The Cloudflare token is scoped to this account's Workers, D1, KV, Queues and Hyperdrive; the Anthropic key is a dedicated key for the evals, rotated if it leaks.
- [ ] Rotating `BETTER_AUTH_SECRET` signs everyone out of that environment; rotating `CONFIRM_STATE_KEY` voids confirmations in flight (5 minutes at most). Do either right after a release, not during one.
