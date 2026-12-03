import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import type { JWTPayload } from "jose";
import { MCP_RESOURCE, getAuth, memberRole } from "./auth";
import { consentPage, loginPage, selectCompanyPage } from "./pages";
import { createServer, type Caller } from "./server";

// Created once, when the Worker starts. For every request the factory builds
// a fresh McpServer for the caller that was verified below (passed in as
// authInfo.extra), so nothing about one request is kept for the next.
const mcpHandler = createMcpHandler(
  ({ authInfo }) => createServer(env, mcpHandler.notify, authInfo?.extra?.caller as Caller),
  { route: "/mcp" },
);

/** A JSON-RPC error for a valid token whose user may not act for the company. */
function forbidden(message: string): Response {
  return Response.json({ jsonrpc: "2.0", error: { code: -32003, message }, id: null }, { status: 403 });
}

/** Runs only after requireMcpAuth has verified the token. */
async function handleVerifiedMcpRequest(request: Request, claims: JWTPayload): Promise<Response> {
  const userId = typeof claims.sub === "string" ? claims.sub : null;
  // The company the user chose while connecting, sealed into the token.
  const orgId = typeof claims.org_id === "string" ? claims.org_id : null;
  if (!userId || !orgId) return forbidden("This token has no company. Disconnect and reconnect the server to choose one.");

  // The role is looked up now, not taken from the token, so removing or
  // demoting someone takes effect on their very next request.
  const role = await memberRole(orgId, userId);
  if (!role) return forbidden("You are no longer a member of this company. Ask its admin, or reconnect and choose another company.");

  const caller: Caller = { userId, orgId, role };
  const token = request.headers.get("authorization")?.replace(/^\S+\s+/, "") ?? "";
  const scopes = typeof claims.scope === "string" ? claims.scope.split(" ") : [];
  return mcpHandler.fetch(request, {
    authInfo: { token, clientId: String(claims.azp), scopes, extra: { caller } },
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
    }

    if (pathname === "/") {
      return new Response("learn-mcp-step-04: notes MCP server behind sign-in, at /mcp\n", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
