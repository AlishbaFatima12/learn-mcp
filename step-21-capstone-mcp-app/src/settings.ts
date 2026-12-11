import type { Client } from "pg";

/**
 * Each company's own settings (book lesson 19.11): per-company rules without
 * per-company code. One row per company in Neon (company_settings, under
 * row-level security, in the company's own tenant database), read inside the
 * same transaction as the work that uses it, so a purchase order is always
 * judged against the threshold that was current when it was raised.
 *
 * Not cached in Workers KV: it is one indexed row read in a transaction that
 * is open anyway, so a cache would add a binding and a staleness window and
 * save nothing the client would notice.
 */
export interface CompanySettings {
  currency: string;
  /** Purchase orders at or above this total wait for a manager; 0 = every order waits. */
  approvalThreshold: number;
  updatedAt: string | null;
}

export type SettingsPatch = Partial<Omit<CompanySettings, "updatedAt">>;

/** What a company gets before a manager changes anything (also the column defaults in 0001). */
export const DEFAULT_SETTINGS: CompanySettings = { currency: "PKR", approvalThreshold: 0, updatedAt: null };

const COLUMNS = `currency, approval_threshold::float8 AS "approvalThreshold", updated_at::text AS "updatedAt"`;

export async function readSettings(db: Client, orgId: string): Promise<CompanySettings> {
  const { rows } = await db.query(`SELECT ${COLUMNS} FROM company_settings WHERE org_id = $1`, [orgId]);
  return (rows[0] as CompanySettings | undefined) ?? DEFAULT_SETTINGS;
}

/** Upserts only the fields given; the others keep their current (or default) value. */
export async function writeSettings(db: Client, orgId: string, userId: string, patch: SettingsPatch): Promise<CompanySettings> {
  const { rows } = await db.query(
    `INSERT INTO company_settings AS s (org_id, currency, approval_threshold, updated_by)
     VALUES ($1, coalesce($2, 'PKR'), coalesce($3::numeric, 0), $4)
     ON CONFLICT (org_id) DO UPDATE SET
       currency = coalesce($2, s.currency),
       approval_threshold = coalesce($3::numeric, s.approval_threshold),
       updated_by = $4, updated_at = now()
     WHERE s.org_id = $1
     RETURNING ${COLUMNS}`,
    [orgId, patch.currency ?? null, patch.approvalThreshold ?? null, userId],
  );
  return rows[0] as CompanySettings;
}
