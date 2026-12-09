# Changelog

What changed for the people and AI apps that use Stockroom's sales assistant, one entry per release. The version is in `package.json`; RELEASE.md says how to pick it. Newest first.

## 1.1.0 (7 December 2026)

The first release through staging and production.

### Added
- Three environments, each with its own sign-in database, settings cache, queues, report Workflow, per-user state and Neon databases: dev, staging (`learn-mcp-step-18-staging`) and production (`learn-mcp-step-18`).
- `GET /` shows the release and the environment, for example `learn-mcp-step-18 v1.1.0 (production)`, and the MCP server reports the same version to clients.
- A release pipeline: tests on every push; staging on every push to `main`; a release gate on staging (a cross-tenant check and the evals); production only after a person approves.

### Changed
- Nothing in the tools: the 32 tools, their arguments and their four widgets are the same as in 1.0.0, so no app needs to reconnect for this release beyond adding the new production URL.

### Rollbacks
- 7 December 2026, staging only: practice rollback from `v1.1.1-practice` to `v1.1.0` (a drill, no fault).

## 1.0.0 (steps 1 to 17)

The server as built in steps 1 to 17, deployed by hand from a laptop, one Worker per step.
