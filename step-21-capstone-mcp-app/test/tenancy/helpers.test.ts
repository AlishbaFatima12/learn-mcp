import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { shouldPickCompany } from "../../src/auth-config";
import { TenantRoutingError, tenantDatabase } from "../../src/db";
import { type TenantContext, parseEnvelope, roleFrom, tenantEnvelope, tenantKey, tenantObjectName } from "../../src/tenant";

// Unit tests for the tenant helpers every later step uses to name things
// after the company, for the tenant router, and for the company picker.

const tenant = (over: Partial<TenantContext> = {}): TenantContext => ({
  orgId: "org-a",
  userId: "user-1",
  role: "staff",
  tier: "shared",
  databaseBinding: null,
  requestId: "req-1",
  ...over,
});

describe("tenantKey", () => {
  it("starts every key with the company", () => {
    expect(tenantKey(tenant(), "settings")).toBe("org:org-a:settings");
    expect(tenantKey(tenant(), "cache", "orders_page_2")).toBe("org:org-a:cache:orders_page_2");
  });

  it("refuses a part that could pose as another company's key", () => {
    expect(() => tenantKey(tenant(), "x:org:org-b:settings")).toThrow();
    expect(() => tenantKey(tenant(), "../org-b")).toThrow();
    expect(() => tenantKey(tenant(), "")).toThrow();
    expect(() => tenantKey(tenant())).toThrow(/at least one part/);
    expect(() => tenantKey(tenant({ orgId: "org-a:evil" }), "settings")).toThrow();
  });

  it("gives two companies different keys for the same thing", () => {
    expect(tenantKey(tenant({ orgId: "org-a" }), "settings")).not.toBe(tenantKey(tenant({ orgId: "org-b" }), "settings"));
  });
});

describe("tenantObjectName", () => {
  it("names per-user state by company and user, and company state by company", () => {
    expect(tenantObjectName(tenant())).toBe("org:org-a:user:user-1");
    expect(tenantObjectName(tenant(), "company")).toBe("org:org-a");
  });

  it("refuses IDs with separators", () => {
    expect(() => tenantObjectName(tenant({ userId: "u:org:org-b" }))).toThrow();
  });
});

describe("TenantEnvelope", () => {
  it("carries exactly orgId, userId and requestId, and nothing else (no role)", () => {
    expect(tenantEnvelope(tenant({ role: "manager" }))).toEqual({ orgId: "org-a", userId: "user-1", requestId: "req-1" });
  });

  it("round-trips through untrusted storage", () => {
    const envelope = tenantEnvelope(tenant());
    expect(parseEnvelope(JSON.parse(JSON.stringify(envelope)))).toEqual(envelope);
  });

  it("rejects anything that isn't a well-formed envelope", () => {
    expect(() => parseEnvelope(null)).toThrow();
    expect(() => parseEnvelope({ orgId: "org-a", userId: "user-1" })).toThrow();
    expect(() => parseEnvelope({ orgId: 1, userId: "user-1", requestId: "r" })).toThrow();
    expect(() => parseEnvelope({ orgId: "org:a", userId: "user-1", requestId: "r" })).toThrow();
  });

  it("drops extra fields, so a message can't smuggle in a role", () => {
    expect(parseEnvelope({ orgId: "org-a", userId: "user-1", requestId: "r", role: "admin" })).toEqual({
      orgId: "org-a",
      userId: "user-1",
      requestId: "r",
    });
  });
});

describe("roleFrom", () => {
  it("maps Better Auth's admin and owner to manager, anything else to staff", () => {
    expect(roleFrom("admin")).toBe("manager");
    expect(roleFrom("owner")).toBe("manager");
    expect(roleFrom("member,admin")).toBe("manager");
    expect(roleFrom("member")).toBe("staff");
    expect(roleFrom("superuser")).toBe("staff");
  });
});

describe("the tenant router", () => {
  it("sends the shared tier to the shared database and a dedicated company to its own", () => {
    expect(tenantDatabase(env, tenant())).toBe(env.HYPERDRIVE.connectionString);
    expect(tenantDatabase(env, tenant({ tier: "dedicated", databaseBinding: "HYPERDRIVE_ENTERPRISE" }))).toBe(
      env.HYPERDRIVE_ENTERPRISE.connectionString,
    );
    expect(env.HYPERDRIVE_ENTERPRISE.connectionString).not.toBe(env.HYPERDRIVE.connectionString);
  });

  it("fails closed: a dedicated company never falls back to the shared database", () => {
    for (const databaseBinding of [null, "", "HYPERDRIVE_MISSING", "HYPERDRIVE", "DB", "CACHE", "hyperdrive_enterprise"]) {
      expect(() => tenantDatabase(env, tenant({ tier: "dedicated", databaseBinding })), String(databaseBinding)).toThrow(TenantRoutingError);
    }
  });
});

describe("the company picker (no loop)", () => {
  const setup = (roles: Record<string, string>) => ({
    memberRole: async (orgId: string) => roles[orgId] ?? null,
    membershipCount: async () => Object.keys(roles).length,
  });

  it("always asks when no company (or one the user left) is chosen", async () => {
    expect(await shouldPickCompany(setup({ a: "admin" }), { orgId: null, userId: "u", isContinuation: false })).toBe(true);
    expect(await shouldPickCompany(setup({ a: "admin" }), { orgId: "gone", userId: "u", isContinuation: true })).toBe(true);
  });

  it("asks a user in several companies on every new connection, so reconnecting switches company", async () => {
    expect(await shouldPickCompany(setup({ a: "admin", b: "member" }), { orgId: "a", userId: "u", isContinuation: false })).toBe(true);
  });

  it("doesn't ask again right after they chose, so the picker can't loop", async () => {
    expect(await shouldPickCompany(setup({ a: "admin", b: "member" }), { orgId: "b", userId: "u", isContinuation: true })).toBe(false);
  });

  it("never asks a user with one company who already has it", async () => {
    expect(await shouldPickCompany(setup({ a: "admin" }), { orgId: "a", userId: "u", isContinuation: false })).toBe(false);
  });
});
