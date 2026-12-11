// Sets the password of the Worker's database role (stockroom_app) in one
// database. Migration 0002 creates the role without one, because a password
// must never be in git.
//
//   APP_DB_PASSWORD=<long random> npm run db:app-password
//
// Runs as the owner (DATABASE_OWNER_URL). ALTER ROLE can't take a bind
// parameter, so the password is quoted with pg's escapeLiteral.

import { pathToFileURL } from "node:url";
import pg from "pg";

export async function setAppPassword(ownerUrl, password) {
  if (!ownerUrl) throw new Error("DATABASE_OWNER_URL is not set.");
  if (!password || password.length < 24) throw new Error("APP_DB_PASSWORD must be at least 24 random characters.");
  const client = new pg.Client({ connectionString: ownerUrl });
  client.on("error", (error) => console.error(`Postgres connection error: ${error.message}`));
  await client.connect();
  try {
    await client.query(`ALTER ROLE stockroom_app WITH PASSWORD ${client.escapeLiteral(password)}`);
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  setAppPassword(process.env.DATABASE_OWNER_URL, process.env.APP_DB_PASSWORD)
    .then(() => console.log("Set the password for stockroom_app."))
    .catch((error) => {
      console.error(error.message);
      process.exit(1);
    });
}
