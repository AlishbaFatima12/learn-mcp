// The Worker's public URLs and this step's Neon databases, read in one place
// so the scripts never repeat (or drift from) wrangler.jsonc.
//
// Step 21 has three environments, as step 18 set up:
//   dev         `npm run dev` on your machine only (never deployed), against step21_dev*
//   staging     learn-mcp-step-21-staging, against step21_staging*
//   production  learn-mcp-step-21, against step21 and step21_enterprise
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function config() {
  // wrangler.jsonc is JSON with // comments (and maybe a byte-order mark):
  // drop both, then parse. No URL in it contains " // ".
  const text = readFileSync(join(root, "wrangler.jsonc"), "utf8")
    .replace(/^﻿/, "")
    .split("\n")
    .filter((line) => !/^\s*\/\//.test(line))
    .join("\n")
    .replace(/\s\/\/ .*$/gm, "");
  return JSON.parse(text);
}

export function environmentUrls() {
  const c = config();
  return { production: c.env.production.vars.BETTER_AUTH_URL, staging: c.env.staging.vars.BETTER_AUTH_URL };
}

export const packageVersion = () => JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;

/**
 * This step's OWN tenant databases on Neon branch step-13 (the free plan's 10
 * branches are all used, so each step gets databases, not a branch), by the
 * Hyperdrive binding that reaches them. No other step uses them.
 */
export const NEON_BRANCH = "step-13";
export const NEON_DATABASES = {
  dev: { HYPERDRIVE: "step21_dev", HYPERDRIVE_ENTERPRISE: "step21_dev_enterprise" },
  staging: { HYPERDRIVE: "step21_staging", HYPERDRIVE_ENTERPRISE: "step21_staging_enterprise" },
  production: { HYPERDRIVE: "step21", HYPERDRIVE_ENTERPRISE: "step21_enterprise" },
};

/**
 * The owner's direct connection string for one of this step's databases,
 * from the Neon CLI (NEON_API_KEY in CI, or `npx neon auth` locally) and
 * NEON_PROJECT_ID. Never printed or written to a file.
 */
export function neonOwnerUrl(database) {
  if (!Object.values(NEON_DATABASES).some((d) => Object.values(d).includes(database))) {
    throw new Error(`${database} is not one of this step's databases`);
  }
  if (!process.env.NEON_PROJECT_ID) throw new Error("NEON_PROJECT_ID is not set (put it in .env)");
  const require = createRequire(import.meta.url);
  const cli = join(dirname(require.resolve("neon/package.json")), "dist", "cli.js");
  const r = spawnSync(process.execPath, [cli, "connection-string", NEON_BRANCH, "--database-name", database, "--project-id", process.env.NEON_PROJECT_ID], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`Neon connection string for ${database}: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
  const url = new URL(r.stdout.trim());
  url.searchParams.delete("channel_binding");
  url.searchParams.set("sslmode", "verify-full");
  return url.href;
}
