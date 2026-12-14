import { env } from "cloudflare:workers";
import { createExecutionContext, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import worker from "../src/index";
import { MCP_RESOURCE, getAuth } from "../src/auth";
import { type UserState, userStateFor } from "../src/user-state";

const PROTOCOL_VERSION = "2026-07-28";
const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;
let nextId = 1;

/** Sends any request to the Worker, as the runtime would. */
export async function send(request: Request): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(new IncomingRequest(request), env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

/** Sends one MCP request to /mcp as its own HTTP request, with an optional bearer token. */
/** What a client that supports MCP Tasks declares on each request (step 14). */
export const TASKS_CLIENT = { extensions: { "io.modelcontextprotocol/tasks": {} } };

export async function rawMcp(method: string, params: Record<string, unknown>, token?: string, capabilities: Record<string, unknown> = {}): Promise<Response> {
  return send(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        host: "localhost",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": PROTOCOL_VERSION,
        "mcp-method": method,
        // Mcp-Name carries the tool or prompt name, or the resource URI.
        ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
        ...(typeof params.uri === "string" ? { "mcp-name": params.uri } : {}),
        ...(typeof params.taskId === "string" ? { "mcp-name": params.taskId } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: nextId++,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": capabilities,
          },
        },
      }),
    }),
  );
}

/** Sends one MCP request and returns its JSON-RPC result, or throws its error. */
export async function callMcp(token: string, method: string, params: Record<string, unknown> = {}, capabilities: Record<string, unknown> = {}): Promise<any> {
  const response = await rawMcp(method, params, token, capabilities);
  if (response.status !== 200) throw new Error(`${response.status}: ${await response.text()}`);
  const text = await response.text();
  let reply: any;
  if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const data = text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).at(-1);
    reply = JSON.parse(data ?? "null");
  } else {
    reply = JSON.parse(text);
  }
  if (reply?.error) throw new Error(`JSON-RPC ${reply.error.code}: ${reply.error.message}`);
  return reply.result;
}

export const callTool = (token: string, name: string, args: Record<string, unknown> = {}) =>
  callMcp(token, "tools/call", { name, arguments: args });

export interface TestUser {
  userId: string;
  /** The personal company Better Auth created on the first sign-in. */
  orgId: string;
}

/** Creates a user through Better Auth itself, so the first-sign-in hook runs. */
export async function signUp(name: string): Promise<TestUser> {
  const email = `${name.toLowerCase()}-${crypto.randomUUID().slice(0, 8)}@example.test`;
  const { user } = await getAuth().api.signUpEmail({
    body: { name, email, password: `test-password-${crypto.randomUUID()}` },
  });
  const member = await env.DB.prepare("SELECT organizationId FROM member WHERE userId = ?")
    .bind(user.id)
    .first<{ organizationId: string }>();
  if (!member) throw new Error("sign-up did not create a personal company");
  return { userId: user.id, orgId: member.organizationId };
}

/** The company the sample sales data belongs to (loaded by the migrations). */
export const DEMO_ORG = "demo-stockroom";

/** Makes the demo company exist in the sign-in database too, and adds the user to it. */
export async function joinDemoCompany(userId: string, role: "admin" | "member"): Promise<TestUser> {
  await env.DB.prepare("INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)")
    .bind(DEMO_ORG, "Stockroom demo", DEMO_ORG, new Date().toISOString())
    .run();
  await addMember(DEMO_ORG, userId, role);
  return { userId, orgId: DEMO_ORG };
}

/** Adds a user to a company with a role, as a company admin would. */
export async function addMember(orgId: string, userId: string, role: "admin" | "member"): Promise<void> {
  await env.DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
    .run();
}

/**
 * Signs an access token with the server's own JWT keys, shaped like the ones
 * the OAuth flow issues: subject = user, audience = this /mcp URL, the client
 * in azp, and the chosen company in org_id.
 */
export async function tokenFor(user: { userId: string; orgId: string }, overrides: Record<string, unknown> = {}): Promise<string> {
  // Real OAuth tokens are issued by <origin>/api/auth (Better Auth's base
  // URL); signJWT on its own would write just the origin.
  const issuer = (await getAuth().$context).baseURL;
  const { token } = await getAuth().api.signJWT({
    body: {
      payload: {
        iss: issuer,
        sub: user.userId,
        aud: MCP_RESOURCE,
        azp: "https://client.example.test/oauth/client.json",
        org_id: user.orgId,
        scope: "openid profile email",
        ...overrides,
      },
    },
  });
  return token;
}

/**
 * Step 16: calls a destructive tool the way a client without elicitation
 * does after the user said yes: the first call returns a confirmation
 * token, the second sends it back with the same arguments. Any other first
 * result (a 403, a rate limit, a bad input) is returned as it is.
 */
export async function callConfirmed(token: string, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const first = await callTool(token, name, args);
  const confirmation = first?.structuredContent?.confirmation_token;
  if (first?.structuredContent?.confirmationRequired !== true || typeof confirmation !== "string") return first;
  return callTool(token, name, { ...args, confirmation_token: confirmation });
}

/**
 * Empties one user's write-limit window in one company, as if a minute had
 * passed. A suite that makes many writes as the same user calls it before
 * each test, so whether a test passes never depends on how fast the database
 * answered the tests before it (20 writes a minute is a real limit, and a
 * fast local Postgres can reach it within one suite). The tests of the limit
 * itself (drafts.test.ts) use their own users and never call this.
 */
export async function resetWriteLimit(tenant: { orgId: string; userId: string }): Promise<void> {
  await runInDurableObject(userStateFor(env, tenant), (_instance: UserState, state) => {
    state.storage.kv.delete("writes");
  });
}
