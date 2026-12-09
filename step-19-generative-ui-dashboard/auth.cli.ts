/**
 * Used only by Better Auth's CLI to generate the D1 schema:
 *
 *   npx auth generate --config auth.cli.ts --output migrations/0001_auth.sql
 *
 * It loads the same plugins as the Worker (src/auth-config.ts), with an empty
 * in-memory SQLite database standing in for D1, so the CLI writes a complete
 * CREATE TABLE migration. It is never deployed.
 */
import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { authOptions } from "./src/auth-config";

export const auth = betterAuth(
  authOptions({
    baseURL: "http://localhost:8787",
    secret: "cli-only-placeholder-secret-not-used-at-runtime",
    database: new DatabaseSync(":memory:"),
    fetchClientMetadataResource: () => Promise.reject(new Error("not used by the CLI")),
    memberRole: async () => null,
    membershipCount: async () => 0,
  }),
);
