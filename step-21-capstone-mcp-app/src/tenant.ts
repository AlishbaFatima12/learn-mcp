/**
 * The tenant module (book lessons 18.10 and 18.12): who is calling, for which
 * company, with what role, on which tier, resolved ONCE per request, plus the
 * helpers every later step uses to name things after the company.
 *
 * Rules this module enforces:
 * - The company comes only from the verified access token (org_id, chosen
 *   when the user connected). A token speaks for one company for its whole
 *   life; no tool, resource or prompt takes a company or user ID as input.
 * - Membership and role are read from D1 on every request, so a removed
 *   member or a demoted admin loses access on their next call, even though
 *   their token is still valid.
 * - Membership decides WHICH company's data a call may touch; the role
 *   decides WHAT the call may do there.
 */

/**
 * Stockroom Inventory's two roles. Better Auth stores "owner", "admin" or
 * "member" on the membership; owner and admin are a MANAGER here (approves
 * purchase orders, changes products, suppliers, settings and members), member
 * is STAFF (checks stock, records sales and deliveries, raises purchase orders).
 */
export type Role = "manager" | "staff";
export type Tier = "shared" | "dedicated";

export interface TenantContext {
  orgId: string;
  userId: string;
  role: Role;
  tier: Tier;
  /** The Hyperdrive binding of a dedicated company's own database; null on the shared tier. Only the router reads it. */
  databaseBinding: string | null;
  /** One ID per MCP request, carried into logs and (later) background work. */
  requestId: string;
}

/** Better Auth roles that make a manager. */
const ADMIN_ROLES = new Set(["admin", "owner"]);

/** Better Auth stores several roles as "admin,member". */
export function roleFrom(raw: string): Role {
  return raw.split(",").some((r) => ADMIN_ROLES.has(r.trim())) ? "manager" : "staff";
}

export type ResolveResult = { ok: true; tenant: TenantContext } | { ok: false; reason: "no-company" | "not-a-member" };

/**
 * Builds the tenant context from the verified token's claims. One D1 query
 * reads the membership (and so the role) and the company's tier together.
 * A company with no tenant row is on the shared tier.
 */
export async function resolveTenant(db: D1Database, claims: { sub?: unknown; org_id?: unknown }, requestId: string): Promise<ResolveResult> {
  const userId = typeof claims.sub === "string" ? claims.sub : null;
  const orgId = typeof claims.org_id === "string" ? claims.org_id : null;
  if (!userId || !orgId) return { ok: false, reason: "no-company" };

  const row = await db
    .prepare(
      `SELECT m.role AS role, t.tier AS tier, t.databaseBinding AS databaseBinding
         FROM member m LEFT JOIN tenant t ON t.organizationId = m.organizationId
        WHERE m.organizationId = ? AND m.userId = ?`,
    )
    .bind(orgId, userId)
    .first<{ role: string; tier: Tier | null; databaseBinding: string | null }>();
  if (!row) return { ok: false, reason: "not-a-member" };

  const tier = row.tier ?? "shared";
  return {
    ok: true,
    tenant: { orgId, userId, role: roleFrom(row.role), tier, databaseBinding: tier === "dedicated" ? row.databaseBinding : null, requestId },
  };
}

/**
 * Which database a company uses, WITHOUT checking any membership. Only for
 * background work that records its own bookkeeping (a refusal, a dead
 * letter) and never writes business data for a user: the tenant router
 * still needs the company's tier to reach the right database.
 */
export async function tenantRoute(db: D1Database, orgId: string): Promise<Pick<TenantContext, "tier" | "databaseBinding">> {
  const row = await db
    .prepare("SELECT tier, databaseBinding FROM tenant WHERE organizationId = ?")
    .bind(orgId)
    .first<{ tier: Tier; databaseBinding: string | null }>();
  const tier = row?.tier ?? "shared";
  return { tier, databaseBinding: tier === "dedicated" ? (row?.databaseBinding ?? null) : null };
}

// ── Tenant-scoped names: everything the server stores or sends starts with the company ──

const SAFE_PART = /^[A-Za-z0-9_-]{1,128}$/;

function checkPart(part: string, what: string): string {
  // No ":" or other separators, so one part can never pose as another
  // company's key (e.g. a part "x:org:other").
  if (!SAFE_PART.test(part)) throw new Error(`${what} may only contain letters, digits, - and _`);
  return part;
}

/** A Workers KV key for this company: org:<orgId>:<part>:<part>… */
export function tenantKey(tenant: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (parts.length === 0) throw new Error("tenantKey needs at least one part");
  return ["org", checkPart(tenant.orgId, "orgId"), ...parts.map((p) => checkPart(p, "A key part"))].join(":");
}

/**
 * A Durable Object name (step 11): per user in a company by default, or for
 * company-wide state. Always built from the verified IDs, never tool input.
 */
export function tenantObjectName(tenant: Pick<TenantContext, "orgId" | "userId">, scope: "user" | "company" = "user"): string {
  const company = `org:${checkPart(tenant.orgId, "orgId")}`;
  return scope === "company" ? company : `${company}:user:${checkPart(tenant.userId, "userId")}`;
}

/**
 * What every queue message, Workflow run, task and event carries (steps 12
 * to 15). The handler re-checks the user's membership and role before acting,
 * because the work may run long after the request that started it.
 */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

export function tenantEnvelope(tenant: TenantContext): TenantEnvelope {
  return { orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId };
}

/** Reads an envelope back from untrusted storage (a queue message, Workflow params), or throws. */
export function parseEnvelope(value: unknown): TenantEnvelope {
  const v = value as Partial<TenantEnvelope> | null;
  if (!v || typeof v.orgId !== "string" || typeof v.userId !== "string" || typeof v.requestId !== "string") {
    throw new Error("Not a tenant envelope");
  }
  checkPart(v.orgId, "orgId");
  checkPart(v.userId, "userId");
  return { orgId: v.orgId, userId: v.userId, requestId: v.requestId };
}
