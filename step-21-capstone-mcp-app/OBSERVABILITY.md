# Observability: where to look when something breaks

The Workers `learn-mcp-step-21` (production) and `learn-mcp-step-21-staging` send logs and traces to Cloudflare Workers Observability (`observability` in `wrangler.jsonc`: logs and traces on, every request sampled). Open the Cloudflare dashboard, **Workers & Pages**, `learn-mcp-step-21` (or `-staging`), then **Observability**.

## What the server records

**One log line per tool call** (`src/security.ts`, in the tool gate every tool goes through), as a JSON object that Workers Logs indexes field by field:

| Field | Example | Meaning |
| --- | --- | --- |
| `event` | `tool_call` | Filter on this to see only tool calls |
| `tool`, `kind` | `list_stock`, `read` | Which tool, and read, write or destructive |
| `orgId`, `userId`, `role`, `tier` | (an ID), (an ID), `manager`, `shared` | Who called, for which company. IDs only: never an email or a name |
| `client` | the OAuth client's metadata URL | Claude, ChatGPT or another app |
| `outcome` | `ok`, `error`, `refused`, `rate_limited`, `confirm_asked`, `confirm_refused` | How it ended |
| `errorType` | `forbidden`, `rate_limited`, `confirmation_bind`, `confirmation_expired`, `exception_TypeError` | Why it didn't end `ok`, as a short code, never the error text |
| `durationMs` | `412` | Time in the server, including Neon |
| `requestId` | the `cf-ray` ID | Joins the log line to the request's trace and to the audit entry |

Never logged: tokens, secrets (redacted by `logInfo` / `logError` even if a message holds one), tool arguments, results, emails or names. Other log lines (`level: "error"`: a dropped Postgres connection, a queue send that failed, an audit write that failed) use the same `logError` and carry `orgId` and `requestId`.

**The audit log** is separate: each company's own record of who did what (`audit_log` in the company's Durable Object, step 16). Logs are for the team running the server; the audit log is for the company.

**Traces** (`src/observability.ts`, `withSpan`): every request is traced automatically (fetch, D1, Durable Object, queue and Workflow calls show as spans), and the server adds its own spans:

| Span | Where | Attributes |
| --- | --- | --- |
| `mcp.tool <name>` | every tool call (the tool gate) | `mcp.tool`, `mcp.tool.kind`, `mcp.outcome`, `error.type`, `tenant.org_id`, `tenant.tier`, `request.id` |
| `neon.transaction` | every `withTenantDb` call | `db.system`, `db.write`, `tenant.org_id`, `tenant.tier` |
| `neon.connect` | opening the connection through Hyperdrive | `db.system` |
| `queue.send events` | `publishEvent` (a sale crossing the reorder point, an approval, a delivery, a reminder) | `queue.binding`, `event.name`, `tenant.org_id` |
| `queue.consume <queue>` | the events consumer and its dead-letter queue | `queue.name`, `queue.messages` |
| `workflow.create po-approval` | `create_purchase_order` | `workflow.binding`, `workflow.instance` (`po-<orgId>-<poNumber>`), `tenant.org_id` |

**Metrics**: the Worker's **Metrics** tab shows requests, errors, CPU time and wall time; the Queues and Workflows pages show backlog, retries and runs.

## Where to look, by symptom

| A client reports… | Look at | What you are looking for |
| --- | --- | --- |
| "The tool failed" | Logs: `event = tool_call` and `outcome != ok`, filtered by `tool` (and `orgId` if they told you the company) | The `errorType`; then open the trace with that `requestId` |
| "It's slow" | Traces: filter by span name `mcp.tool <name>`, sort by duration | Time in `neon.connect` (Hyperdrive, or a sleeping Neon compute) versus `neon.transaction` (the query itself) |
| "The order was approved but never sent" / "no reminder came" | Logs `level = error`, message `purchase order workflow failed` (it names the `poNumber` and the `step`); then **Workflows > learn-mcp-step-21-po-approval**, instance `po-<orgId>-<poNumber>` | Which step failed or is waiting; an approval that was ignored logs `approver is not a manager now` |
| "ChatGPT's confirmation is always refused" | Logs: `outcome = confirm_refused` | `errorType`: `confirmation_bind` (the arguments or user differ from the first call), `confirmation_expired` (over 5 minutes), `confirmation_mac` (the token was changed while copied) or `confirmation_malformed` |
| "Too many requests" | Logs: `errorType = rate_limited`, by `userId` | One user or client hammering the server |
| "Staff could do a manager thing" (or couldn't) | Logs: `outcome = refused`, `errorType = forbidden`; the company's audit log | The role the server saw (`role`) |
| "Alerts never arrive" | **Queues** page (`learn-mcp-step-21-events` backlog and its DLQ), then logs `level = error` | Messages that ran out of retries; a user removed or demoted (the consumer drops them on purpose) |
| Errors with no tool call | Worker **Metrics** (errors by status), then logs `level = error` | A sign-in or discovery problem before `/mcp` |

## Locally

`npm run dev` prints the same JSON lines in the terminal. `npm test` exercises the log line itself (`test/observability.test.ts`): one line per call, the right fields, no token, email or arguments, and the refusal reason. Spans are no-ops in the test runtime; the helper still runs the work and rethrows its errors.
