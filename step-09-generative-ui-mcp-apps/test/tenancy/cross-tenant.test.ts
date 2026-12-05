import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { getAuth } from "../../src/auth";
import { forTenant } from "../../src/db";
import { testEmbed, toPgVector } from "../../src/embedding";
import { callMcp, callTool, rawMcp, signUp, tokenFor } from "../helpers";
import { BUSINESS_TABLES, asApp, asOwner, freshOrgId, makeCompany } from "../tenants";

// The cross-tenant suite (book lesson 18.13): one SHARED-tier company (A, in
// the shared database under row-level security) and one DEDICATED company
// (B, alone in its own database behind HYPERDRIVE_ENTERPRISE). Each test is
// an attack one company's user could try on the other; every one must fail.
//
// `npm test` makes both databases on a temporary Neon branch and provisions
// the dedicated one for env.TEST_DEDICATED_ORG (scripts/test-with-branch.mjs).

type Company = Awaited<ReturnType<typeof makeCompany>>;
let a: Company;
let b: Company;
let aMember: { userId: string; token: string };

const emailOf = async (userId: string) =>
  (await env.DB.prepare("SELECT email FROM user WHERE id = ?").bind(userId).first<{ email: string }>())!.email;

const text = (result: any) => result.content[0].text as string;

beforeAll(async () => {
  a = await makeCompany(freshOrgId("shared-a"), "shared");
  b = await makeCompany(env.TEST_DEDICATED_ORG, "dedicated");
  // One more order in each, so the two companies' SO-1003 differ.
  const aOrder = await callTool(a.token, "create_order", { customer_email: a.customerEmail, items: [{ product: "Rice 1kg", quantity: 2 }] });
  const bOrder = await callTool(b.token, "create_order", { customer_email: b.customerEmail, items: [{ product: "Tea 100g", quantity: 5 }] });
  expect(aOrder.structuredContent).toMatchObject({ orderNumber: "SO-1003", total: 600 });
  expect(bOrder.structuredContent).toMatchObject({ orderNumber: "SO-1003", total: 2250 });
  const member = await signUp("Bilal");
  await env.DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)")
    .bind(crypto.randomUUID(), a.orgId, member.userId, new Date().toISOString())
    .run();
  aMember = { userId: member.userId, token: await tokenFor({ userId: member.userId, orgId: a.orgId }) };
});

describe("each tier reaches its own database", () => {
  it("puts the dedicated company's rows only in its own database, and none in the shared one", async () => {
    for (const table of BUSINESS_TABLES) {
      const inShared = await asOwner(async (db) => (await db.query(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [b.orgId])).rows[0].n);
      expect(inShared, table).toBe(0);
    }
    // Owner view of the dedicated database (RLS bypassed): only B, nobody else, not even the demo company.
    for (const table of BUSINESS_TABLES) {
      const orgs = await asOwner(async (db) => (await db.query(`SELECT DISTINCT org_id FROM ${table}`)).rows.map((r) => r.org_id), b.ownerUrl);
      expect(orgs, table).toEqual([b.orgId]);
    }
  });

  it("serves each company its own orders through the same tools", async () => {
    const aOrders = (await callTool(a.token, "list_orders", {})).structuredContent.orders;
    const bOrders = (await callTool(b.token, "list_orders", {})).structuredContent.orders;
    expect(aOrders.map((o: any) => [o.order_number, Number(o.total)])).toEqual([["SO-1003", 600], ["SO-1002", 1350], ["SO-1001", 1050]]);
    expect(bOrders.map((o: any) => [o.order_number, Number(o.total)])).toEqual([["SO-1003", 2250], ["SO-1002", 1350], ["SO-1001", 1050]]);
  });
});

describe("attacks from one company on the other", () => {
  it("guessed order numbers: another company's order is 'not found', worded like a missing one", async () => {
    // Both have an SO-1003; each sees only its own.
    expect((await callTool(a.token, "get_order", { order_number: "SO-1003" })).structuredContent).toMatchObject({ total: 600, email: a.customerEmail });
    expect((await callTool(b.token, "get_order", { order_number: "so-1003" })).structuredContent).toMatchObject({ total: 2250, email: b.customerEmail });
    // B makes an order A doesn't have, then A guesses its number.
    const extra = await callTool(b.token, "create_order", { customer_email: b.customerEmail, items: [{ product: "Salt 800g", quantity: 1 }] });
    const bOnly = extra.structuredContent.orderNumber as string;
    const guessed = await callTool(a.token, "get_order", { order_number: bOnly });
    const missing = await callTool(a.token, "get_order", { order_number: "SO-999999" });
    expect(guessed.isError).toBe(true);
    expect(missing.isError).toBe(true);
    expect(text(guessed).replace(bOnly, "<n>")).toBe(text(missing).replace("SO-999999", "<n>"));
  });

  it("guessed resource URIs: the server exposes no resource another company could read", async () => {
    for (const uri of [`stockroom://orders/SO-1001`, `stockroom://${b.orgId}/orders`, `org:${b.orgId}:settings`]) {
      await expect(callMcp(a.token, "resources/read", { uri }), uri).rejects.toThrow();
    }
  });

  it("a tool argument naming another company is ignored: the company comes only from the token", async () => {
    const withOrg = await callTool(a.token, "get_order", { order_number: "SO-1003", org_id: b.orgId, orgId: b.orgId, user_id: b.adminUserId });
    expect(withOrg.structuredContent).toMatchObject({ total: 600, email: a.customerEmail });
    const listed = await callTool(a.token, "list_orders", { org_id: b.orgId });
    expect(listed.structuredContent.orders.map((o: any) => Number(o.total))).toEqual([600, 1350, 1050]);
    // And no tool's input schema has anywhere to put one.
    const { tools } = await callMcp(a.token, "tools/list");
    expect(JSON.stringify(tools.map((t: any) => t.inputSchema))).not.toMatch(/org_?id|user_?id|tenant|company_?id/i);
  });

  it("switching to a company the user isn't in: a token naming it is refused before any tool runs", async () => {
    const forged = await tokenFor({ userId: a.adminUserId, orgId: b.orgId });
    const response = await rawMcp("tools/call", { name: "list_orders", arguments: {} }, forged);
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("no longer a member");
  });

  it("KV keys: each company's settings are cached under its own key, and one company's change never reaches the other", async () => {
    await callTool(a.token, "get_company_settings");
    await callTool(b.token, "get_company_settings");
    expect(await env.CACHE.get(`org:${a.orgId}:settings`, "json")).toMatchObject({ largeOrderThreshold: 1200 });
    expect(await env.CACHE.get(`org:${b.orgId}:settings`, "json")).toMatchObject({ largeOrderThreshold: 1200 });

    const changed = await callTool(a.token, "update_company_settings", { currency: "usd", large_order_threshold: 500 });
    expect(changed.structuredContent).toMatchObject({ currency: "USD", largeOrderThreshold: 500 });
    // A's cached copy was cleared, so A's next read is fresh...
    expect(await env.CACHE.get(`org:${a.orgId}:settings`)).toBeNull();
    expect((await callTool(a.token, "get_company_settings")).structuredContent).toMatchObject({ currency: "USD", largeOrderThreshold: 500 });
    // ...and B's settings, cached or not, are untouched.
    expect((await callTool(b.token, "get_company_settings")).structuredContent).toMatchObject({ currency: "PKR", largeOrderThreshold: 1200 });
    await env.CACHE.delete(`org:${b.orgId}:settings`);
    expect((await callTool(b.token, "get_company_settings")).structuredContent).toMatchObject({ currency: "PKR", largeOrderThreshold: 1200 });

    // The new threshold flags A's orders, from A's own settings.
    const flagged = (await callTool(a.token, "list_orders", {})).structuredContent;
    expect(flagged.orders.map((o: any) => o.large)).toEqual([true, true, true]);
  });

  it("a query with its WHERE removed still sees only the caller's company (shared) or nothing foreign (dedicated)", async () => {
    // Shared database, company A set: no filter at all, yet only A's rows.
    const shared = await forTenant(env.HYPERDRIVE.connectionString, a.orgId, async (db) => (await db.query("SELECT DISTINCT org_id FROM orders")).rows);
    expect(shared).toEqual([{ org_id: a.orgId }]);
    // Dedicated database, company B set: only B's.
    const dedicated = await forTenant(env.HYPERDRIVE_ENTERPRISE.connectionString, b.orgId, async (db) => (await db.query("SELECT DISTINCT org_id FROM orders")).rows);
    expect(dedicated).toEqual([{ org_id: b.orgId }]);
    // A's company set on B's database (as if the router were wrong): nothing at all.
    const misrouted = await forTenant(env.HYPERDRIVE_ENTERPRISE.connectionString, a.orgId, async (db) => (await db.query("SELECT count(*)::int AS n FROM orders")).rows[0].n);
    expect(misrouted).toBe(0);
    // No company set on the dedicated database: fails closed there too.
    const unset = await asApp(async (db) => (await db.query("SELECT count(*)::int AS n FROM orders")).rows[0].n, env.HYPERDRIVE_ENTERPRISE.connectionString);
    expect(unset).toBe(0);
  });

  it("a dedicated company whose database binding is missing gets an error, never the shared database", async () => {
    const lost = await makeCompany(freshOrgId("lost"), "shared"); // its rows are in the SHARED database
    await env.DB.prepare("INSERT INTO tenant (organizationId, tier, databaseBinding, createdAt) VALUES (?, 'dedicated', 'HYPERDRIVE_MISSING', ?)")
      .bind(lost.orgId, new Date().toISOString())
      .run();
    const result = await callTool(lost.token, "list_orders", {});
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/database didn't answer/);
    expect(text(result)).not.toContain("SO-1001");
  });
});

describe("roles and membership, re-checked on every request", () => {
  it("a member gets a clear 403 from every admin tool, and nothing changes", async () => {
    const calls: [string, Record<string, unknown>][] = [
      ["update_company_settings", { currency: "EUR" }],
      ["invite_member", { email: "someone@example.test" }],
      ["remove_member", { email: await emailOf(a.adminUserId) }],
      ["list_company_members", {}],
    ];
    for (const [name, args] of calls) {
      const result = await callTool(aMember.token, name, args);
      expect(result.isError, name).toBe(true);
      expect(text(result), name).toContain("Forbidden (403)");
    }
    expect((await callTool(a.token, "list_company_members")).structuredContent.members).toHaveLength(2);
    expect((await callTool(aMember.token, "get_company_settings")).structuredContent.currency).not.toBe("EUR");
  });

  it("a demoted admin calling an admin tool is refused on the very next call", async () => {
    const admin = await signUp("Sana");
    const token = await tokenFor(admin);
    expect((await callTool(token, "update_company_settings", { fiscal_year_start_month: 1 })).isError ?? false).toBe(false);
    await env.DB.prepare("UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?").bind(admin.orgId, admin.userId).run();
    const after = await callTool(token, "update_company_settings", { fiscal_year_start_month: 4 });
    expect(after.isError).toBe(true);
    expect(text(after)).toContain("Forbidden (403)");
  });

  it("a removed member's still-valid token is refused on their next request", async () => {
    const person = await signUp("Hamza");
    await env.DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)")
      .bind(crypto.randomUUID(), b.orgId, person.userId, new Date().toISOString())
      .run();
    const token = await tokenFor({ userId: person.userId, orgId: b.orgId });
    expect((await callTool(token, "get_order", { order_number: "SO-1001" })).structuredContent.order_number).toBe("SO-1001");

    const removed = await callTool(b.token, "remove_member", { email: await emailOf(person.userId) });
    expect(removed.isError ?? false).toBe(false);
    const after = await rawMcp("tools/call", { name: "get_order", arguments: { order_number: "SO-1001" } }, token);
    expect(after.status).toBe(403);
  });

  it("remove_member can't reach into another company, and says so like a missing person", async () => {
    const inA = await callTool(b.token, "remove_member", { email: await emailOf(aMember.userId) });
    const nobody = await callTool(b.token, "remove_member", { email: "nobody@nowhere.test" });
    expect(inA.isError).toBe(true);
    expect(text(inA)).toBe(text(nobody));
    expect((await rawMcp("tools/list", {}, aMember.token)).status).toBe(200); // still in A
  });

  it("an admin can't remove themself or leave the company without an admin", async () => {
    const self = await callTool(a.token, "remove_member", { email: await emailOf(a.adminUserId) });
    expect(self.isError).toBe(true);
    expect(text(self)).toMatch(/can't remove yourself/);
  });

  it("list_my_companies shows a user in two companies both, with the token's one as current, and no IDs", async () => {
    const both = await signUp("Mariam"); // has a personal company already
    await env.DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)")
      .bind(crypto.randomUUID(), a.orgId, both.userId, new Date().toISOString())
      .run();
    for (const orgId of [both.orgId, a.orgId]) {
      const result = await callTool(await tokenFor({ userId: both.userId, orgId }), "list_my_companies");
      const companies = result.structuredContent.companies;
      expect(companies).toHaveLength(2);
      expect(companies.filter((c: any) => c.current)).toHaveLength(1);
      // Names, roles and which one is current: no IDs to copy into a tool call.
      for (const c of companies) expect(Object.keys(c).sort()).toEqual(["current", "name", "role"]);
      expect(text(result)).toMatch(/reconnect/);
    }
  });
});

describe("invitations", () => {
  /** A user we know the password of, signed in, as request headers with their session cookie. */
  async function signedIn(email: string, verified: boolean) {
    const password = `test-password-${crypto.randomUUID()}`;
    const { user } = await getAuth().api.signUpEmail({ body: { name: email.split("@")[0]!, email, password } });
    if (verified) await env.DB.prepare("UPDATE user SET emailVerified = 1 WHERE id = ?").bind(user.id).run();
    return { userId: user.id, password, headers: await signIn(email, password) };
  }

  async function signIn(email: string, password: string) {
    const response = await getAuth().api.signInEmail({ body: { email, password }, asResponse: true });
    expect(response.ok).toBe(true);
    return new Headers({ cookie: response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") });
  }

  const accept = (invitationId: string, headers: Headers) => getAuth().api.acceptInvitation({ body: { invitationId }, headers });

  it("only a signed-in user with the matching, verified email can accept, and only into the inviting company", async () => {
    const email = `invitee-${crypto.randomUUID().slice(0, 8)}@example.test`;
    const invited = await callTool(a.token, "invite_member", { email });
    expect(invited.isError ?? false).toBe(false);
    const id = new URL(invited.structuredContent.acceptUrl).searchParams.get("id")!;
    // Inviting again returns the same invitation.
    const again = await callTool(a.token, "invite_member", { email });
    expect(again.structuredContent.acceptUrl).toBe(invited.structuredContent.acceptUrl);

    const stranger = await signedIn(`stranger-${crypto.randomUUID().slice(0, 8)}@example.test`, true);
    await expect(accept(id, stranger.headers)).rejects.toThrow();

    const unverified = await signedIn(email, false);
    await expect(accept(id, unverified.headers)).rejects.toThrow();
    // Same person after an operator verifies their email, with a new session: accepted, into A only.
    await env.DB.prepare("UPDATE user SET emailVerified = 1 WHERE id = ?").bind(unverified.userId).run();
    const fresh = await signIn(email, unverified.password);
    await accept(id, fresh);
    const rows = await env.DB.prepare("SELECT organizationId, role FROM member WHERE userId = ?").bind(unverified.userId).all<{ organizationId: string; role: string }>();
    expect(rows.results.filter((r) => r.organizationId === a.orgId)).toEqual([{ organizationId: a.orgId, role: "member" }]);
    expect(rows.results.some((r) => r.organizationId === b.orgId)).toBe(false);
    // And the invitation can't be used twice.
    await expect(accept(id, stranger.headers)).rejects.toThrow();
  });

  it("an invitation for one company can't be accepted by an admin of another to join it", async () => {
    const invited = await callTool(b.token, "invite_member", { email: `b-only-${crypto.randomUUID().slice(0, 8)}@example.test` });
    const id = new URL(invited.structuredContent.acceptUrl).searchParams.get("id")!;
    const other = await signedIn(`a-admin-${crypto.randomUUID().slice(0, 8)}@example.test`, true);
    await expect(accept(id, other.headers)).rejects.toThrow();
  });
});

// Search by meaning (step 8): the same isolation for passages, embeddings and
// product descriptions. The tools embed with the test embedder (EMBEDDER=test),
// so a question that repeats a rule's words lands right on it: if anything
// leaked, it would be the top hit.
describe("search by meaning stays inside the company", () => {
  const secret = "1. Zebra code: customers who quote the zebra code get 40% off everything.";

  it("one company's search never returns another company's passage, in either direction", async () => {
    const added = await callTool(a.token, "add_policy_document", { document_id: "secret-terms", title: "Secret terms", text: secret });
    expect(added.isError, text(added)).toBeFalsy();
    expect(added.structuredContent).toMatchObject({ documentId: "secret-terms", version: 1, passages: 1 });

    // A finds its own rule, cited by document and line.
    const own = await callTool(a.token, "search_sales_policy", { question: "Do customers who quote the zebra code get 40% off?" });
    expect(own.structuredContent.abstained).toBe(false);
    expect(own.structuredContent.passages[0]).toMatchObject({ documentId: "secret-terms", line: 1 });

    // B (dedicated tier) asks the very same question: A's rule never comes back.
    const theirs = await callTool(b.token, "search_sales_policy", { question: "Do customers who quote the zebra code get 40% off?" });
    const bPassages = theirs.structuredContent.passages as { documentId: string; content: string }[];
    expect(bPassages.some((p) => /zebra/i.test(p.content) || p.content.includes(a.orgId))).toBe(false);
    expect(text(theirs)).not.toMatch(/zebra code get/i);

    // Each company's own seeded rules name the company; search shows only its own.
    for (const [me, other] of [[a, b], [b, a]] as const) {
      const result = await callTool(me.token, "search_sales_policy", { question: "staff discount returns accepted within 14 days" });
      const contents = (result.structuredContent.passages as { content: string }[]).map((p) => p.content);
      expect(contents.length, me.orgId).toBeGreaterThan(0);
      expect(contents.every((c) => !c.includes(other.orgId)), me.orgId).toBe(true);
    }

    // And the rows: A's document is in the shared database only, never in B's.
    const inB = await asOwner(async (db) => (await db.query("SELECT count(*)::int AS n FROM policy_passages WHERE content LIKE '%Zebra%'")).rows[0].n, b.ownerUrl);
    expect(inB).toBe(0);
  });

  it("abstains, with no passages, when nothing is close enough", async () => {
    const result = await callTool(a.token, "search_sales_policy", { question: "What colour are the delivery trucks painted?" });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ abstained: true, passages: [] });
    expect(text(result)).toMatch(/don't cover/);
  });

  it("add_policy_document replaces the previous version, in the caller's company only", async () => {
    const replaced = await callTool(a.token, "add_policy_document", {
      document_id: "secret-terms",
      title: "Secret terms",
      text: "1. The zebra code is withdrawn.\n2. No code gives more than 10% off.",
    });
    expect(replaced.structuredContent).toMatchObject({ version: 2, passages: 2 });
    const rows = await asOwner(async (db) => (await db.query("SELECT line, content FROM policy_passages WHERE org_id = $1 AND document_id = 'secret-terms' ORDER BY line", [a.orgId])).rows);
    expect(rows.map((r) => r.line)).toEqual([1, 2]);
    expect(rows.some((r) => r.content.includes("40% off"))).toBe(false);
  });

  it("refuses members, and documents that are too large", async () => {
    const member = await signUp("Sana");
    await env.DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)")
      .bind(crypto.randomUUID(), a.orgId, member.userId, new Date().toISOString())
      .run();
    const memberToken = await tokenFor({ userId: member.userId, orgId: a.orgId });
    const refused = await callTool(memberToken, "add_policy_document", { document_id: "planted", title: "Planted", text: "1. Everything is free." });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toMatch(/Forbidden \(403\)/);
    // A member may still search.
    expect((await callTool(memberToken, "search_sales_policy", { question: "how much discount can staff give" })).isError).toBeFalsy();

    const huge = await callTool(a.token, "add_policy_document", { document_id: "huge", title: "Huge", text: `1. ${"x".repeat(13_000)}` });
    expect(huge.isError).toBe(true);
    expect(text(huge)).toMatch(/too large/);
    const many = await callTool(a.token, "add_policy_document", {
      document_id: "many",
      title: "Many",
      text: Array.from({ length: 41 }, (_, i) => `${i + 1}. Rule ${i + 1}.`).join("\n"),
    });
    expect(text(many)).toMatch(/limit is 40/);
    const docs = await asOwner(async (db) => (await db.query("SELECT document_id FROM policy_documents WHERE org_id = $1 ORDER BY 1", [a.orgId])).rows.map((r) => r.document_id));
    expect(docs).toEqual(["discounts", "secret-terms"]);
  });

  it("open_order_form lists only the company's own customers (the widget's data)", async () => {
    for (const [me, other] of [[a, b], [b, a]] as const) {
      const form = await callTool(me.token, "open_order_form", {});
      const emails = (form.structuredContent.customers as { email: string }[]).map((c) => c.email);
      expect(emails).toContain(`shop@${me.orgId}.test`);
      expect(emails.join(" ")).not.toContain(other.orgId);
    }
  });

  it("find_products searches only the company's own catalog", async () => {
    // The same product names in both companies; only B's tea is "zebra striped".
    const setCatalog = (company: Company, tea: string) =>
      asOwner(async (db) => {
        for (const [name, description] of [["Rice 1kg", "Long grain white rice."], ["Tea 100g", tea], ["Salt 800g", "Fine iodised table salt."]]) {
          const [vector] = testEmbed([`${name}: ${description}`]);
          await db.query("UPDATE products SET description = $3, description_embedding = $4::vector WHERE org_id = $1 AND name = $2", [
            company.orgId, name, description, toPgVector(vector!),
          ]);
        }
      }, company.ownerUrl);
    await setCatalog(a, "Black tea leaves for chai.");
    await setCatalog(b, "Zebra striped tea from the zebra estate.");

    const fromA = await callTool(a.token, "find_products", { need: "zebra striped tea" });
    const aProducts = (fromA.structuredContent.products ?? []) as { description: string }[];
    expect(aProducts.some((p) => /zebra/i.test(p.description))).toBe(false);
    const fromB = await callTool(b.token, "find_products", { need: "zebra striped tea" });
    expect(fromB.structuredContent.products[0]).toMatchObject({ name: "Tea 100g", description: "Zebra striped tea from the zebra estate." });
    const nothing = await callTool(a.token, "find_products", { need: "industrial welding goggles" });
    expect(nothing.structuredContent).toMatchObject({ abstained: true, products: [] });
  });
});
