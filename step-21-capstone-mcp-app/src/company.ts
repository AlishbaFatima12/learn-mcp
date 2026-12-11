import { getAuth } from "./auth";
import { type TenantContext, roleFrom } from "./tenant";

/** The Better Auth role an invitation gives: "admin" is a manager here, "member" is staff. */
export type AuthRole = "member" | "admin";

/**
 * Companies, members and invitations, in the auth database (D1). Every
 * query here is filtered by the caller's company from the tenant context,
 * except listMyCompanies, which is filtered by the caller's own user ID.
 * Writes go through Better Auth's database adapter, so they use the same
 * tables and rules as Better Auth's own organization endpoints.
 */

/** A mistake in the tool input, or a refused action, that the model can explain. */
export class CompanyInputError extends Error {}

export interface CompanyMember {
  name: string;
  email: string;
  role: string;
  joinedAt: string;
}

export async function listCompanyMembers(db: D1Database, orgId: string): Promise<CompanyMember[]> {
  const { results } = await db
    .prepare(
      `SELECT u.name AS name, u.email AS email, m.role AS role, m.createdAt AS joinedAt
         FROM member m JOIN user u ON u.id = m.userId
        WHERE m.organizationId = ?
        ORDER BY m.createdAt
        LIMIT 100`,
    )
    .bind(orgId)
    .all<{ name: string; email: string; role: string; joinedAt: string | number }>();
  return results.map((r) => ({ ...r, joinedAt: new Date(r.joinedAt).toISOString() }));
}

export async function companyName(db: D1Database, orgId: string): Promise<string | null> {
  const row = await db.prepare("SELECT name FROM organization WHERE id = ?").bind(orgId).first<{ name: string }>();
  return row?.name ?? null;
}

/**
 * The companies the caller belongs to, by name, with their role in each and
 * which one this connection speaks for. No IDs: the user switches company by
 * reconnecting and choosing it on the sign-in page, never through a tool.
 */
export async function listMyCompanies(db: D1Database, tenant: Pick<TenantContext, "userId" | "orgId">) {
  const { results } = await db
    .prepare(
      `SELECT o.id AS id, o.name AS name, m.role AS role
         FROM member m JOIN organization o ON o.id = m.organizationId
        WHERE m.userId = ?
        ORDER BY o.name`,
    )
    .bind(tenant.userId)
    .all<{ id: string; name: string; role: string }>();
  return results.map((r) => ({ name: r.name, role: roleFrom(r.role), current: r.id === tenant.orgId }));
}

const INVITATION_DAYS = 7;
const NOT_A_MEMBER = "No member with that email in your company.";

/**
 * Invites someone to the caller's company (the server checks the caller is
 * an admin before calling this). The server sends no email: the admin shares
 * the returned link, and only a signed-in user whose VERIFIED email matches
 * may accept it (requireEmailVerificationOnInvitation in auth-config.ts).
 * Inviting the same email again returns the same pending invitation.
 */
export async function inviteMember(env: Env, tenant: TenantContext, rawEmail: string, role: AuthRole) {
  const email = rawEmail.trim().toLowerCase();
  const already = await env.DB.prepare(
    "SELECT 1 FROM member m JOIN user u ON u.id = m.userId WHERE m.organizationId = ? AND lower(u.email) = ?",
  )
    .bind(tenant.orgId, email)
    .first();
  if (already) throw new CompanyInputError(`${email} is already a member of your company.`);

  const adapter = (await getAuth().$context).adapter;
  const pending = await adapter.findOne<{ id: string; role: string; expiresAt: Date }>({
    model: "invitation",
    where: [
      { field: "organizationId", value: tenant.orgId },
      { field: "email", value: email },
      { field: "status", value: "pending" },
    ],
  });
  const invitation =
    pending && new Date(pending.expiresAt) > new Date() && pending.role === role
      ? pending
      : await adapter.create<Record<string, unknown>, { id: string; role: string; expiresAt: Date }>({
          model: "invitation",
          data: {
            organizationId: tenant.orgId,
            email,
            role,
            status: "pending",
            inviterId: tenant.userId,
            expiresAt: new Date(Date.now() + INVITATION_DAYS * 24 * 60 * 60 * 1000),
            createdAt: new Date(),
          },
        });
  return {
    email,
    role: invitation.role as AuthRole,
    expiresAt: new Date(invitation.expiresAt).toISOString(),
    acceptUrl: new URL(`/accept-invitation?id=${encodeURIComponent(invitation.id)}`, env.BETTER_AUTH_URL).href,
  };
}

/**
 * Removes a member from the caller's company. Their token keeps verifying,
 * but the tenant module re-reads membership on every request, so their very
 * next call is refused. An admin can't remove themself, and the last admin
 * can't be removed, so a company is never left without one.
 */
export async function removeMember(env: Env, tenant: TenantContext, rawEmail: string) {
  const email = rawEmail.trim().toLowerCase();
  const target = await env.DB.prepare(
    `SELECT m.id AS memberId, m.userId AS userId, m.role AS role, u.name AS name
       FROM member m JOIN user u ON u.id = m.userId
      WHERE m.organizationId = ? AND lower(u.email) = ?`,
  )
    .bind(tenant.orgId, email)
    .first<{ memberId: string; userId: string; role: string; name: string }>();
  // Same answer whether the person doesn't exist or belongs to another company.
  if (!target) throw new CompanyInputError(NOT_A_MEMBER);
  if (target.userId === tenant.userId) {
    throw new CompanyInputError("You can't remove yourself. Ask another admin of your company to do it.");
  }
  if (roleFrom(target.role) === "manager") {
    const { results } = await env.DB.prepare("SELECT role FROM member WHERE organizationId = ?").bind(tenant.orgId).all<{ role: string }>();
    if (results.filter((r) => roleFrom(r.role) === "manager").length <= 1) {
      throw new CompanyInputError("That person is your company's only admin, so they can't be removed.");
    }
  }
  const adapter = (await getAuth().$context).adapter;
  await adapter.delete({
    model: "member",
    where: [
      { field: "id", value: target.memberId },
      { field: "organizationId", value: tenant.orgId },
    ],
  });
  return { removed: { name: target.name, email }, effective: "on their next request" };
}
