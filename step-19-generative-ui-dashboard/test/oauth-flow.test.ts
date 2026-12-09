import { afterEach, describe, expect, it, vi } from "vitest";
import { callTool, send } from "./helpers";

// The whole connector sign-in, as Claude or ChatGPT runs it, against the
// Worker: authorize → our /login page → create an account → consent →
// authorization code → token → a tool call on /mcp with that token.

const CLIENT_ID = "https://client.example.test/oauth/client.json";
const REDIRECT_URI = "https://client.example.test/callback";

// The AI app's Client ID Metadata Document. Our server fetches it from the
// client_id URL; the test answers that one fetch instead of the internet.
const clientMetadata = {
  client_id: CLIENT_ID,
  client_name: "Test AI app",
  redirect_uris: [REDIRECT_URI],
  token_endpoint_auth_method: "none",
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
};

afterEach(() => vi.restoreAllMocks());

function base64url(bytes: ArrayBuffer | Uint8Array): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Keeps the session cookie between requests, like a browser would. */
class CookieJar {
  private cookies = new Map<string, string>();
  store(response: Response) {
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const [name, ...rest] = pair!.split("=");
      this.cookies.set(name!.trim(), rest.join("="));
    }
  }
  header() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

describe("the OAuth connector flow", () => {
  it("signs a new user in and gives the app a token that works on /mcp", async () => {
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new Request(input, init).url;
      if (url === CLIENT_ID) {
        return Response.json(clientMetadata, { headers: { "cache-control": "max-age=300" } });
      }
      return realFetch(input, init);
    });

    // 1. The app starts the authorization request with PKCE and the resource.
    const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    const authorize = new URL("http://localhost/api/auth/oauth2/authorize");
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      scope: "openid profile email",
      state: "state-123",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: "http://localhost/mcp",
    }).toString();
    const toLogin = await send(new Request(authorize, { redirect: "manual" }));
    expect(toLogin.status).toBe(302);
    const loginUrl = new URL(toLogin.headers.get("location")!, "http://localhost");
    expect(loginUrl.pathname).toBe("/login");

    // 2. Our login page posts the new account with the signed OAuth request.
    const jar = new CookieJar();
    const signUp = await send(
      new Request("http://localhost/api/auth/sign-up/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost" },
        body: JSON.stringify({
          name: "Maryam",
          email: `maryam-${crypto.randomUUID().slice(0, 8)}@example.test`,
          password: `test-password-${crypto.randomUUID()}`,
          oauth_query: loginUrl.search.slice(1),
        }),
      }),
    );
    expect(signUp.status).toBe(200);
    jar.store(signUp);
    const afterSignUp: any = await signUp.json();
    // Her personal company was chosen automatically, so next is consent.
    const consentUrl = new URL(afterSignUp.url, "http://localhost");
    expect(consentUrl.pathname).toBe("/consent");

    // 3. She allows access on our consent page.
    const consent = await send(
      new Request("http://localhost/api/auth/oauth2/consent", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost", cookie: jar.header() },
        body: JSON.stringify({ accept: true, oauth_query: consentUrl.search.slice(1) }),
      }),
    );
    expect(consent.status).toBe(200);
    const callback = new URL(((await consent.json()) as any).url);
    expect(callback.origin + callback.pathname).toBe(REDIRECT_URI);
    expect(callback.searchParams.get("state")).toBe("state-123");
    const code = callback.searchParams.get("code")!;

    // 4. The app swaps the code (and its PKCE verifier) for an access token.
    const tokenResponse = await send(
      new Request("http://localhost/api/auth/oauth2/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: REDIRECT_URI,
          client_id: CLIENT_ID,
          code_verifier: verifier,
          resource: "http://localhost/mcp",
        }),
      }),
    );
    expect(tokenResponse.status).toBe(200);
    const { access_token } = (await tokenResponse.json()) as { access_token: string };
    const claims = JSON.parse(atob(access_token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));
    expect([claims.aud].flat()).toContain("http://localhost/mcp");
    expect(typeof claims.org_id).toBe("string");

    // 5. The token works on /mcp, as Maryam, in her own company.
    const schema = await callTool(access_token, "describe_schema");
    expect(schema.isError ?? false).toBe(false);
    expect(schema.structuredContent.tables).toHaveLength(5);
    const members = await callTool(access_token, "list_company_members");
    expect(members.structuredContent.members.map((m: any) => m.name)).toEqual(["Maryam"]);

    // 6. A code can be used only once.
    const replay = await send(
      new Request("http://localhost/api/auth/oauth2/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: REDIRECT_URI,
          client_id: CLIENT_ID,
          code_verifier: verifier,
          resource: "http://localhost/mcp",
        }),
      }),
    );
    expect(replay.status).toBe(400);
  });

  it("refuses a redirect URI the app's metadata doesn't list", async () => {
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) =>
      new Request(input, init).url === CLIENT_ID ? Response.json(clientMetadata) : realFetch(input, init),
    );
    const authorize = new URL("http://localhost/api/auth/oauth2/authorize");
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: "https://attacker.example.test/steal",
      scope: "openid",
      state: "s",
      code_challenge: "x".repeat(43),
      code_challenge_method: "S256",
    }).toString();
    const response = await send(new Request(authorize, { redirect: "manual" }));
    // Never sent to the unlisted URI: either an error, or our own error page.
    const location = response.headers.get("location") ?? "";
    expect(location).not.toContain("attacker");
    if (response.status < 400) expect(new URL(location, "http://localhost").origin).toBe("http://localhost");
  });
});
