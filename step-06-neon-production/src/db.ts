import { Client } from "pg";

export interface TenantOptions {
  /** Read-only by default; create_order passes true. */
  write?: boolean;
}

/**
 * The ONE way the tools reach Neon (book lesson 19.9).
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
    if (!closing) console.error("Postgres connection error:", error.message);
  });
  await client.connect();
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
