import { env } from "cloudflare:workers";
import { betterAuth } from "better-auth";
import { authOptions, mcpResource } from "./auth-config";
import { fetchClientMetadataResource } from "./cimd-fetch";
import { type Role, roleFrom } from "./tenant";

/**
 * The caller's current role in a company, read from D1 on every call, so
 * removing someone (or demoting them) takes effect on their next request
 * even though their token is still valid.
 */
export async function memberRole(orgId: string, userId: string): Promise<Role | null> {
  const row = await env.DB.prepare("SELECT role FROM member WHERE organizationId = ? AND userId = ?")
    .bind(orgId, userId)
    .first<{ role: string }>();
  if (!row) return null;
  return roleFrom(row.role);
}

/** How many companies a user belongs to (the sign-in flow asks which one when it's more than one). */
export async function membershipCount(userId: string): Promise<number> {
  const row = await env.DB.prepare("SELECT count(*) AS n FROM member WHERE userId = ?").bind(userId).first<{ n: number }>();
  return row?.n ?? 0;
}

function createAuth() {
  return betterAuth(
    authOptions({
      baseURL: env.BETTER_AUTH_URL,
      secret: env.BETTER_AUTH_SECRET,
      database: env.DB,
      fetchClientMetadataResource,
      memberRole,
      membershipCount,
    }),
  );
}

let instance: ReturnType<typeof createAuth> | undefined;

/**
 * One Better Auth instance per copy of the Worker, created on the first
 * request rather than at startup: Better Auth does some setup work (reading
 * D1, random values) that Workers only allow inside a request. The instance
 * holds no request data; sessions and tokens live in D1, so any copy of the
 * Worker can serve any request.
 */
export function getAuth() {
  instance ??= createAuth();
  return instance;
}

export const MCP_RESOURCE = mcpResource(env.BETTER_AUTH_URL);
