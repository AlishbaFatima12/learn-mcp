/**
 * Company (tenant) data from the auth database. Every query is filtered by
 * the caller's company, which comes from the verified token.
 */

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
