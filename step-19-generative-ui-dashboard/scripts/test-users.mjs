// Step 18: a throwaway test user on a DEPLOYED Worker, with an
// access token for its /mcp, obtained exactly as Claude or ChatGPT gets one:
//
//   1. register a public OAuth client (Dynamic Client Registration; a script
//      has no Client ID Metadata Document URL of its own to offer)
//   2. start the authorization request with PKCE and the resource (/mcp)
//   3. create the account on our /login flow (sign-up), with the signed OAuth query
//   4. accept on the consent page
//   5. swap the authorization code (and PKCE verifier) for an access token
//
// Each call makes a NEW user with a random email and password that exist only
// in this process, so CI needs no stored test password. Better Auth gives the
// new user a personal company of their own (src/auth-config.ts), so two calls
// give two users in two different companies: what the cross-tenant check needs.
// Used by scripts/live-check.mjs. Step 19 has only a production Worker, so the
// check makes its two test users there, on purpose: each is alone in its own
// empty personal company, so it can see no real company's data.

import { createHash, randomBytes, randomUUID } from "node:crypto";

const REDIRECT_URI = "http://localhost:8976/callback"; // never opened: the code is read from the JSON reply
const b64url = (bytes) => Buffer.from(bytes).toString("base64url");

/** Keeps the session cookie between requests, like a browser would. */
class CookieJar {
  #cookies = new Map();
  store(response) {
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const at = pair.indexOf("=");
      this.#cookies.set(pair.slice(0, at).trim(), pair.slice(at + 1));
    }
  }
  header() {
    return [...this.#cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

/** fetch with a few retries on 429 (sign-up is rate limited per IP) and on network errors. */
async function call(url, init, attempts = 4) {
  for (let i = 1; ; i++) {
    try {
      const response = await fetch(url, init);
      if (response.status !== 429 || i >= attempts) return response;
      await new Promise((r) => setTimeout(r, 1000 * Number(response.headers.get("retry-after") ?? 10)));
    } catch (error) {
      if (i >= attempts) throw error;
      await new Promise((r) => setTimeout(r, 3000 * i));
    }
  }
}

async function expectOk(response, what) {
  if (response.ok) return response.json();
  throw new Error(`${what}: HTTP ${response.status} ${(await response.text()).slice(0, 300)}`);
}

/**
 * Creates a new user on `baseUrl` (e.g. https://learn-mcp-step-19.<you>.workers.dev)
 * and returns { token, orgId, userId, email }. The password is never returned or logged.
 */
export async function connectTestUser(baseUrl, label = "ci") {
  const origin = new URL(baseUrl).origin;
  const resource = `${origin}/mcp`;

  // 1. A public client (no secret), allowed only this redirect URI. A script
  // is a "native" app (RFC 8252): only native apps may use a loopback
  // redirect; web apps must use https on a real host.
  const client = await expectOk(
    await call(`${origin}/api/auth/oauth2/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Stockroom staging gate (CI)",
        application_type: "native",
        redirect_uris: [REDIRECT_URI],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code"],
        response_types: ["code"],
      }),
    }),
    "client registration",
  );

  // 2. The authorization request, which sends us to /login.
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const state = b64url(randomBytes(12));
  const authorize = new URL(`${origin}/api/auth/oauth2/authorize`);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: REDIRECT_URI,
    scope: "openid profile email",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource,
  }).toString();
  const toLogin = await call(authorize, { redirect: "manual" });
  // A browser gets a 302; a client that isn't asking for HTML gets the same
  // redirect as JSON ({ redirect: true, url }).
  const location = toLogin.status === 302 ? toLogin.headers.get("location") : (await toLogin.json().catch(() => ({}))).url;
  const loginUrl = new URL(location ?? "", origin);
  if (loginUrl.pathname !== "/login") throw new Error(`authorize: expected a redirect to /login, got ${toLogin.status} ${loginUrl.pathname}`);

  // 3. A new account. Its first session creates its personal company.
  const jar = new CookieJar();
  const email = `${label}-${randomUUID().slice(0, 8)}@stockroom-ci.test`;
  const signUp = await call(`${origin}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ name: `CI ${label}`, email, password: b64url(randomBytes(24)), oauth_query: loginUrl.search.slice(1) }),
  });
  jar.store(signUp);
  const afterSignUp = await expectOk(signUp, "sign-up");
  const consentUrl = new URL(afterSignUp.url, origin);
  if (consentUrl.pathname !== "/consent") throw new Error(`sign-up: expected /consent next, got ${consentUrl.pathname}`);

  // 4. Consent, which answers with the redirect carrying the code.
  const consent = await expectOk(
    await call(`${origin}/api/auth/oauth2/consent`, {
      method: "POST",
      headers: { "content-type": "application/json", origin, cookie: jar.header() },
      body: JSON.stringify({ accept: true, oauth_query: consentUrl.search.slice(1) }),
    }),
    "consent",
  );
  const callback = new URL(consent.url);
  if (callback.searchParams.get("state") !== state) throw new Error("consent: the state came back changed");

  // 5. The token, bound to this environment's /mcp.
  const tokens = await expectOk(
    await call(`${origin}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: callback.searchParams.get("code") ?? "",
        redirect_uri: REDIRECT_URI,
        client_id: client.client_id,
        code_verifier: verifier,
        resource,
      }),
    }),
    "token",
  );
  const claims = JSON.parse(Buffer.from(tokens.access_token.split(".")[1], "base64url").toString());
  if (typeof claims.org_id !== "string") throw new Error("token: no org_id claim");
  return { token: tokens.access_token, orgId: claims.org_id, userId: claims.sub, email };
}

/** One MCP tools/call over HTTP (2026-07-28, stateless). Returns the HTTP status and the tool result. */
export async function callTool(baseUrl, token, name, args = {}) {
  const response = await call(new URL("/mcp", baseUrl), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": name,
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} },
      },
    }),
  });
  const text = await response.text();
  if (!response.ok) return { status: response.status, result: null };
  const json = JSON.parse(text.startsWith("{") ? text : text.split("\n").filter((l) => l.startsWith("data:")).at(-1).slice(5));
  if (json.error) throw new Error(`${name}: JSON-RPC ${json.error.code} ${json.error.message}`);
  return { status: response.status, result: json.result };
}
