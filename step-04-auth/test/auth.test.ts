import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createMetadataFetcher } from "../src/cimd-fetch";
import { addMember, callTool, rawMcp, send, signUp, tokenFor } from "./helpers";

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

  it("keeps each user's notes private, even with the exact note id", async () => {
    const ali = await signUp("Ali");
    const sara = await signUp("Sara");
    const aliToken = await tokenFor(ali);
    const saraToken = await tokenFor(sara);

    const created = await callTool(aliToken, "create_note", { title: "Ali's secret", body: "Only for Ali." });
    const id = created.structuredContent.note.id;

    const saraList = await callTool(saraToken, "list_notes");
    expect(saraList.structuredContent.notes).toEqual([]);
    expect((await callTool(saraToken, "get_note", { id })).isError).toBe(true);
    expect((await callTool(saraToken, "delete_note", { id })).isError).toBe(true);

    // Ali's note is untouched.
    expect((await callTool(aliToken, "get_note", { id })).structuredContent.note.title).toBe("Ali's secret");

    // And it is stored under Ali's company and user prefix.
    const keys = await env.NOTES.list({ prefix: `org:${ali.orgId}:user:${ali.userId}:note:` });
    expect(keys.keys.map((k) => k.name)).toContain(`org:${ali.orgId}:user:${ali.userId}:note:${id}`);
  });

  it("keeps a user's notes in one company apart from the same user's notes in another", async () => {
    const owner = await signUp("Hina");
    const worker = await signUp("Usman");
    await addMember(owner.orgId, worker.userId, "member");

    const inOwnCompany = await tokenFor(worker);
    const inHinasCompany = await tokenFor({ userId: worker.userId, orgId: owner.orgId });
    await callTool(inOwnCompany, "create_note", { title: "Personal", body: "In my own company." });

    expect((await callTool(inHinasCompany, "list_notes")).structuredContent.notes).toEqual([]);
  });

  it("lets an admin list company members and refuses a member with a 403-style error", async () => {
    const admin = await signUp("Zainab");
    const member = await signUp("Kamran");
    await addMember(admin.orgId, member.userId, "member");

    const adminResult = await callTool(await tokenFor(admin), "list_company_members");
    expect(adminResult.isError ?? false).toBe(false);
    expect(adminResult.structuredContent.members.map((m: any) => m.role).sort()).toEqual(["admin", "member"]);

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
