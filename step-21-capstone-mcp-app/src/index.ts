import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import type { JWTPayload } from "jose";
import { MCP_RESOURCE, getAuth } from "./auth";
import { acceptInvitationPage, consentPage, loginPage, selectCompanyPage } from "./pages";
import { handleEventQueue } from "./events";
import { withSpan } from "./observability";
import { createServer } from "./server";
import { type TenantContext, resolveTenant } from "./tenant";
import { SERVER_VERSION } from "./version";

// The Durable Object class must be exported from the Worker's main module,
// so Cloudflare can create its objects (bound as USER_STATE in wrangler.jsonc).
export { UserState } from "./user-state";
// The purchase-order approval Workflow, bound as PO_APPROVAL in wrangler.jsonc:
// it runs here, in the same Worker that serves /mcp.
export { PurchaseOrderWorkflow } from "./po-workflow";

// Created once, when the Worker starts. For every request the factory builds
// a fresh McpServer for the tenant context resolved below (passed in as
// authInfo.extra), so nothing about one request is kept for the next.
const mcpHandler = createMcpHandler(({ authInfo }) => createServer(env, authInfo?.extra?.tenant as TenantContext, authInfo?.clientId), {
  route: "/mcp",
});

/** A JSON-RPC error for a valid token whose user may not act for the company. */
function forbidden(message: string): Response {
  return Response.json({ jsonrpc: "2.0", error: { code: -32003, message }, id: null }, { status: 403 });
}

/** Runs only after requireMcpAuth has verified the token. */
async function handleVerifiedMcpRequest(request: Request, claims: JWTPayload): Promise<Response> {
  // The tenant context, resolved ONCE for this request: company from the
  // verified token, membership and role from D1 right now (so removal or
  // demotion takes effect on the next call), tier from the tenant registry.
  const requestId = request.headers.get("cf-ray") ?? crypto.randomUUID();
  const resolved = await resolveTenant(env.DB, claims, requestId);
  if (!resolved.ok) {
    return forbidden(
      resolved.reason === "no-company"
        ? "This token has no company. Disconnect and reconnect the server to choose one."
        : "You are no longer a member of this company. Ask its admin, or reconnect and choose another company.",
    );
  }
  const tenant = resolved.tenant;
  const token = request.headers.get("authorization")?.replace(/^\S+\s+/, "") ?? "";
  const scopes = typeof claims.scope === "string" ? claims.scope.split(" ") : [];
  return mcpHandler.fetch(request, {
    authInfo: { token, clientId: String(claims.azp), scopes, extra: { tenant } },
  });
}

let protectedMcp: ((request: Request) => Promise<Response>) | undefined;

/**
 * /mcp requires a valid access token. requireMcpAuth checks its signature,
 * issuer, audience (this server's /mcp URL) and expiry; without one it
 * answers 401 with a WWW-Authenticate header that points clients at our
 * protected-resource metadata, which starts the OAuth sign-in.
 */
function getProtectedMcp() {
  protectedMcp ??= requireMcpAuth(getAuth(), handleVerifiedMcpRequest, { resource: MCP_RESOURCE });
  return protectedMcp;
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === "/mcp") return getProtectedMcp()(request);

    // Better Auth: sign-in and OAuth endpoints under /api/auth, plus the
    // discovery documents clients look for under /.well-known/.
    if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) {
      return getAuth().handler(request);
    }

    // The pages a person sees while connecting from Claude or ChatGPT.
    if (request.method === "GET") {
      if (pathname === "/login") return loginPage();
      if (pathname === "/select-company") return selectCompanyPage();
      if (pathname === "/consent") return consentPage();
      // Where an invited person accepts (invite_member returns this link).
      if (pathname === "/accept-invitation") return acceptInvitationPage();
    }

    if (pathname === "/") {
      // Step 18: the release and the environment first, so a smoke check (and a
      // person checking a rollback) can see which version is live where.
      return new Response(`learn-mcp-step-21 v${SERVER_VERSION} (${env.ENVIRONMENT}): Stockroom Inventory, a multi-tenant inventory and purchasing MCP app (stock table, reorder form, purchase-order card and KPI dashboard chosen from intent), with purchase-order approval and delivery reminders (Workflows), alerts (MCP Events: stock.low, po.approved, delivery.received, po.delivery_overdue), a weekly reorder review skill and per-company playbook (Skills over MCP), shared and dedicated tenant databases, hardened and observable, behind sign-in, at /mcp\n`, {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    return new Response("Not found", { status: 404 });
  },

  // The events queue (step 15) and its dead-letter queue.
  async queue(batch, env): Promise<void> {
    // Step 17: the consumer side of the queue in its own span, so a trace of an
    // event delivery shows each batch.
    await withSpan(`queue.consume ${batch.queue}`, { "queue.name": batch.queue, "queue.messages": batch.messages.length }, async () => {
      await handleEventQueue(batch, env);
    });
  },
} satisfies ExportedHandler<Env>;
