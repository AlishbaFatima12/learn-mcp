import { Client } from "pg";
import type { TenantContext } from "./tenant";
import { logError } from "./security";
import { withSpan } from "./observability";

/** A company's tier points at a database this Worker can't reach. */
export class TenantRoutingError extends Error {}

/**
 * The tenant router (book lesson 19.7): the ONE place that turns a tenant
 * context into a database. Shared-tier companies use the shared Hyperdrive
 * config (tables shared with other companies, kept apart by row-level
 * security). A dedicated company uses the Hyperdrive binding named in the
 * tenant registry, which reaches its own Neon database.
 *
 * It fails closed: a dedicated company whose binding is missing gets an
 * error, never the shared database.
 */
export function tenantDatabase(env: Env, tenant: Pick<TenantContext, "tier" | "databaseBinding" | "orgId">): string {
  if (tenant.tier === "shared") return env.HYPERDRIVE.connectionString;
  const binding = tenant.databaseBinding ?? "";
  // Only HYPERDRIVE_* bindings, and never the shared one.
  const target = /^HYPERDRIVE_[A-Z0-9_]+$/.test(binding)
    ? (env as unknown as Record<string, { connectionString?: unknown } | undefined>)[binding]
    : undefined;
  if (typeof target?.connectionString !== "string") {
    throw new TenantRoutingError(`Company ${tenant.orgId} is dedicated, but its database binding "${binding}" isn't configured`);
  }
  return target.connectionString;
}

/** forTenant on the right database for this tenant: what every tool uses. */
export function withTenantDb<T>(env: Env, tenant: TenantContext, work: (db: Client) => Promise<T>, options: TenantOptions = {}): Promise<T> {
  // Step 17: one span per tenant transaction, so a trace shows how long a
  // tool spent in Neon (and, in "neon.connect" below, waiting for a connection).
  return withSpan("neon.transaction", { "db.system": "postgresql", "tenant.org_id": tenant.orgId, "tenant.tier": tenant.tier, "db.write": options.write === true }, () =>
    forTenant(tenantDatabase(env, tenant), tenant.orgId, work, options),
  );
}

/**
 * Step 20: billing (plans, Checkout records, Stripe events) is Stockroom's
 * own record about its customers, kept in the SHARED database for every
 * company, dedicated ones included, so one webhook handler finds every
 * company's checkout. Same forTenant as the tools: company set per
 * transaction, row-level security on.
 */
export function withBillingDb<T>(env: Env, orgId: string, work: (db: Client) => Promise<T>, options: TenantOptions = {}): Promise<T> {
  return withSpan("neon.transaction billing", { "db.system": "postgresql", "tenant.org_id": orgId, "db.write": options.write === true }, () =>
    forTenant(env.HYPERDRIVE.connectionString, orgId, work, options),
  );
}

/** The two narrow lookups the webhook may make before it knows the company (migration 0015). */
const BILLING_LOOKUPS = {
  checkout: "SELECT billing_company_for_checkout($1) AS org_id",
  subscription: "SELECT billing_company_for_subscription($1) AS org_id",
} as const;

/**
 * Which company OUR record holds for one Stripe ID (a Checkout session or a
 * subscription), or null. The Stripe webhook comes with no signed-in user,
 * so no company is set and row-level security hides every row: this calls
 * one SECURITY DEFINER function that returns only the company for that ID.
 * No transaction, no tenant set, no other query possible from here.
 */
export async function lookupBillingCompany(env: Env, kind: keyof typeof BILLING_LOOKUPS, stripeId: string): Promise<string | null> {
  const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
  let closing = false;
  client.on("error", (error) => {
    if (!closing) logError("Postgres connection error", { error: error.message });
  });
  await withSpan("neon.connect", { "db.system": "postgresql" }, () => client.connect());
  try {
    const { rows } = await client.query(BILLING_LOOKUPS[kind], [stripeId]);
    const orgId = rows[0]?.org_id;
    return typeof orgId === "string" ? orgId : null;
  } finally {
    closing = true;
    await client.end().catch(() => {});
  }
}

export interface TenantOptions {
  /** Read-only by default; create_order passes true. */
  write?: boolean;
}

/**
 * The ONE way to run queries for a company (book lesson 19.9), in whichever
 * tenant database the router chose: the same rules in shared and dedicated
 * databases, so the dedicated tier is a second wall, not a different code path.
 *
 * Opens a connection through Hyperdrive (which pools them near Neon), starts
 * a transaction, sets the company for that transaction only, runs the tool's
 * queries and commits. The company comes from the verified token (the
 * caller's orgId), never from tool input, and is passed as a bind parameter.
 *
 * Row-level security on every business table then shows and accepts only
 * that company's rows. Outside forTenant no company is set, so the same
 * queries see nothing (they fail closed).
 *
 * The Worker connects as stockroom_app: no BYPASSRLS, can't change the
 * schema, may only read and add orders. Reads also run READ ONLY, and every
 * statement has a 5-second timeout.
 */
export async function forTenant<T>(
  connectionString: string,
  orgId: string,
  work: (db: Client) => Promise<T>,
  options: TenantOptions = {},
): Promise<T> {
  if (!orgId) throw new Error("forTenant needs a company");
  const client = new Client({ connectionString });
  let closing = false;
  // Without a listener, a dropped connection is an unhandled error event
  // that crashes the request. The socket also reports "closed" after our own
  // end(), which isn't a problem, so that one isn't logged.
  client.on("error", (error) => {
    if (!closing) logError("Postgres connection error", { error: error.message });
  });
  // A slow connect means Hyperdrive or a sleeping Neon compute, not a slow query.
  await withSpan("neon.connect", { "db.system": "postgresql" }, () => client.connect());
  try {
    await client.query(options.write ? "BEGIN" : "BEGIN READ ONLY");
    // `true` = local to this transaction, so a pooled connection never
    // carries one company's setting into the next request.
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await client.query("SET LOCAL statement_timeout = '5s'");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    closing = true;
    await client.end().catch(() => {});
  }
}
