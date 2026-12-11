import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createMetadataFetcher } from "../src/cimd-fetch";
import { addMember, callTool, rawMcp, send, signUp, tokenFor } from "./helpers";
import { freshOrgId, makeCompany } from "./tenants";

describe("discovery and the 401 challenge", () => {
  it("answers /mcp without a token with 401 and a pointer to the resource metadata", async () => {
    const response = await rawMcp("tools/list", {});
    expect(response.status).toBe(401);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain('resource_metadata="http://localhost/.well-known/oauth-protected-resource/mcp"');
  });

  it("rejects a token that isn't one of ours", async () => {
    const response = await rawMcp("tools/list", {}, "not-a-real-token");
    expect(response.status).toBe(401);
  });

  it("serves protected-resource metadata naming /mcp and our auth server", async () => {
    const response = await send(new Request("http://localhost/.well-known/oauth-protected-resource/mcp"));
    expect(response.status).toBe(200);
    const metadata: any = await response.json();
    expect(metadata.resource).toBe("http://localhost/mcp");
    expect(metadata.authorization_servers).toEqual(["http://localhost/api/auth"]);
  });

  it("serves authorization-server metadata with PKCE and Client ID Metadata Documents", async () => {
    const response = await send(new Request("http://localhost/.well-known/oauth-authorization-server/api/auth"));
    expect(response.status).toBe(200);
    const metadata: any = await response.json();
    expect(metadata.issuer).toBe("http://localhost/api/auth");
    expect(metadata.authorization_endpoint).toBe("http://localhost/api/auth/oauth2/authorize");
    expect(metadata.code_challenge_methods_supported).toContain("S256");
    expect(metadata.client_id_metadata_document_supported).toBe(true);
    // Dynamic Client Registration is kept only as the fallback the spec allows.
    expect(metadata.registration_endpoint).toBe("http://localhost/api/auth/oauth2/register");
  });
});

describe("tokens and tenants", () => {
  it("rejects a token for a different audience (another server's token)", async () => {
    const user = await signUp("Bilal");
    const token = await tokenFor(user, { aud: "https://other-server.example.test/mcp" });
    expect((await rawMcp("tools/list", {}, token)).status).toBe(401);
  });

  it("shows a company only its own stock: a new person's own company is empty", async () => {
    const co = await makeCompany(freshOrgId("auth-own"));
    const outsider = await signUp("Sara");
    const outsiderToken = await tokenFor(outsider);
    expect((await callTool(co.token, "list_stock")).structuredContent.items).toHaveLength(3);
    const theirs = await callTool(outsiderToken, "list_stock");
    expect(theirs.structuredContent.items).toEqual([]);
    expect(theirs.content[0].text).toContain("Your company has no products yet.");
    expect((await callTool(outsiderToken, "list_suppliers")).structuredContent.suppliers).toEqual([]);
    expect((await callTool(outsiderToken, "list_purchase_orders")).structuredContent.orders).toEqual([]);
    expect((await callTool(outsiderToken, "get_purchase_order", { po_number: "PO-1001" })).isError).toBe(true);
  });

  it("gives the same person each company's own data, chosen by the token", async () => {
    const co = await makeCompany(freshOrgId("auth-two"));
    const person = await signUp("Usman");
    await addMember(co.orgId, person.userId, "member");
    const inOwnCompany = await tokenFor(person);
    const inTheShop = await tokenFor({ userId: person.userId, orgId: co.orgId });
    expect((await callTool(inOwnCompany, "list_stock")).structuredContent.items).toHaveLength(0);
    expect((await callTool(inTheShop, "list_stock")).structuredContent.items).toHaveLength(3);
  });

  it("refuses a token for a company the user doesn't belong to", async () => {
    const co = await makeCompany(freshOrgId("auth-stranger"));
    const stranger = await signUp("Hina");
    const token = await tokenFor({ userId: stranger.userId, orgId: co.orgId });
    expect((await rawMcp("tools/list", {}, token)).status).toBe(403);
  });

  it("lets a manager list company members and refuses staff with a 403-style error", async () => {
    const admin = await signUp("Zainab");
    const member = await signUp("Kamran");
    await addMember(admin.orgId, member.userId, "member");

    const adminResult = await callTool(await tokenFor(admin), "list_company_members");
    expect(adminResult.isError ?? false).toBe(false);
    expect(adminResult.structuredContent.members.map((m: any) => m.role).sort()).toEqual(["manager", "staff"]);

    const memberResult = await callTool(await tokenFor({ userId: member.userId, orgId: admin.orgId }), "list_company_members");
    expect(memberResult.isError).toBe(true);
    expect(memberResult.content[0].text).toContain("Forbidden (403)");
  });

  it("refuses a valid token once the user is removed from the company", async () => {
    const admin = await signUp("Fatima");
    const member = await signUp("Omar");
    await addMember(admin.orgId, member.userId, "member");
    const token = await tokenFor({ userId: member.userId, orgId: admin.orgId });
    expect((await rawMcp("tools/list", {}, token)).status).toBe(200);

    await env.DB.prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?").bind(admin.orgId, member.userId).run();
    const after = await rawMcp("tools/list", {}, token);
    expect(after.status).toBe(403);
    expect(await after.text()).toContain("no longer a member");
  });

  it("applies a demotion on the next request", async () => {
    const admin = await signUp("Nadia");
    const token = await tokenFor(admin);
    expect((await callTool(token, "list_company_members")).isError ?? false).toBe(false);

    await env.DB.prepare("UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?").bind(admin.orgId, admin.userId).run();
    expect((await callTool(token, "list_company_members")).isError).toBe(true);
  });

  it("refuses a token without a company", async () => {
    const user = await signUp("Saad");
    const token = await tokenFor(user, { org_id: undefined });
    expect((await rawMcp("tools/list", {}, token)).status).toBe(403);
  });
});

describe("Client ID Metadata Document fetcher", () => {
  const fakeFetch = (status: number) => async () => new Response(status === 304 ? null : "{}", { status, headers: status >= 300 && status < 400 && status !== 304 ? { location: "https://evil.example/" } : {} });

  for (const status of [301, 302, 303, 307, 308]) {
    it(`refuses a ${status} redirect`, async () => {
      const fetcher = createMetadataFetcher(fakeFetch(status));
      await expect(fetcher("https://claude.ai/oauth/client.json")).rejects.toThrow(/redirect/);
    });
  }

  it("passes 304 Not Modified through, for cache revalidation", async () => {
    const fetcher = createMetadataFetcher(fakeFetch(304));
    const response = await fetcher("https://chatgpt.com/oauth/client.json", { headers: { "if-none-match": '"abc"' } });
    expect(response.status).toBe(304);
  });

  it("passes 200 through", async () => {
    expect((await createMetadataFetcher(fakeFetch(200))("https://chatgpt.com/oauth/client.json")).status).toBe(200);
  });

  it("refuses plain HTTP, IP addresses and local names", async () => {
    const fetcher = createMetadataFetcher(fakeFetch(200));
    await expect(fetcher("http://chatgpt.com/oauth/client.json")).rejects.toThrow(/HTTPS/);
    await expect(fetcher("https://169.254.169.254/latest")).rejects.toThrow(/public domain/);
    await expect(fetcher("https://[::1]/client.json")).rejects.toThrow(/public domain/);
    await expect(fetcher("https://printer.local/client.json")).rejects.toThrow(/public domain/);
    await expect(fetcher("https://localhost/client.json")).rejects.toThrow(/public domain/);
  });
});
