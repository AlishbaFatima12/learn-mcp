import type { Client } from "pg";
import { withTenantDb } from "./db";
import { type TenantContext, tenantKey } from "./tenant";

/**
 * Each company's own settings (book lesson 19.11): per-company rules without
 * per-company code. Stored in Neon (company_settings, under row-level
 * security, in the company's own tenant database) and cached in Workers KV
 * under org:<orgId>:settings.
 */
export interface CompanySettings {
  currency: string;
  fiscalYearStartMonth: number;
  largeOrderThreshold: number;
  updatedAt: string | null;
}

export type SettingsPatch = Partial<Omit<CompanySettings, "updatedAt">>;

/** What a company gets before an admin changes anything (also the column defaults in 0008). */
export const DEFAULT_SETTINGS: CompanySettings = { currency: "PKR", fiscalYearStartMonth: 7, largeOrderThreshold: 0, updatedAt: null };

const COLUMNS = `currency, fiscal_year_start_month::int AS "fiscalYearStartMonth",
  large_order_threshold::float8 AS "largeOrderThreshold", updated_at::text AS "updatedAt"`;

export async function readSettings(db: Client, orgId: string): Promise<CompanySettings> {
  const { rows } = await db.query(`SELECT ${COLUMNS} FROM company_settings WHERE org_id = $1`, [orgId]);
  return (rows[0] as CompanySettings | undefined) ?? DEFAULT_SETTINGS;
}

/** Upserts only the fields given; the others keep their current (or default) value. */
export async function writeSettings(db: Client, orgId: string, userId: string, patch: SettingsPatch): Promise<CompanySettings> {
  const { rows } = await db.query(
    `INSERT INTO company_settings AS s (org_id, currency, fiscal_year_start_month, large_order_threshold, updated_by)
     VALUES ($1, coalesce($2, 'PKR'), coalesce($3::smallint, 7), coalesce($4::numeric, 0), $5)
     ON CONFLICT (org_id) DO UPDATE SET
       currency = coalesce($2, s.currency),
       fiscal_year_start_month = coalesce($3::smallint, s.fiscal_year_start_month),
       large_order_threshold = coalesce($4::numeric, s.large_order_threshold),
       updated_by = $5, updated_at = now()
     WHERE s.org_id = $1
     RETURNING ${COLUMNS}`,
    [orgId, patch.currency ?? null, patch.fiscalYearStartMonth ?? null, patch.largeOrderThreshold ?? null, userId],
  );
  return rows[0] as CompanySettings;
}

/** How long a company's settings may be served from the cache. */
const CACHE_SECONDS = 300;

/** Settings for this caller's company: from the cache, else from its database (then cached). */
export async function getCompanySettings(env: Env, tenant: TenantContext): Promise<CompanySettings> {
  const key = tenantKey(tenant, "settings");
  const cached = await env.CACHE.get<CompanySettings>(key, "json");
  if (cached) return cached;
  const settings = await withTenantDb(env, tenant, (db) => readSettings(db, tenant.orgId));
  await env.CACHE.put(key, JSON.stringify(settings), { expirationTtl: CACHE_SECONDS });
  return settings;
}

/**
 * Saves the change in the database first, then clears the cached copy, so
 * the next read loads the new values. (KV is eventually consistent: another
 * location may serve the old copy for up to about a minute; see TENANCY.md.)
 */
export async function updateCompanySettings(env: Env, tenant: TenantContext, patch: SettingsPatch): Promise<CompanySettings> {
  const saved = await withTenantDb(env, tenant, (db) => writeSettings(db, tenant.orgId, tenant.userId, patch), { write: true });
  await env.CACHE.delete(tenantKey(tenant, "settings"));
  return saved;
}
