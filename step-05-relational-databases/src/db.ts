import { Client } from "pg";

/**
 * Runs some read-only queries against Neon, on one connection opened for
 * this call and closed after it. Nothing is kept between requests (a
 * Worker's memory isn't shared); step 6 puts Hyperdrive in front to pool
 * connections.
 *
 * Three layers keep it read-only and bounded:
 * - the connection string is for stockroom_reader, a role that can only read;
 * - the work runs in a READ ONLY transaction, so even the owner role
 *   couldn't write through it;
 * - a statement timeout stops a slow query from holding the request.
 */
export async function withReadOnlyDb<T>(databaseUrl: string, work: (db: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: databaseUrl });
  let closing = false;
  // Without a listener, a dropped connection is an unhandled error event
  // that crashes the request; with one, it is logged and the query fails.
  // On Workers the socket also reports "closed" after our own end(), which
  // isn't a problem, so that one isn't logged.
  client.on("error", (error) => {
    if (!closing) console.error("Postgres connection error:", error.message);
  });
  await client.connect();
  try {
    await client.query("BEGIN READ ONLY");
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
