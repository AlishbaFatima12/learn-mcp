// Step 18: each environment's public URL, read from BETTER_AUTH_URL in
// wrangler.jsonc, so the scripts never repeat (or drift from) the config.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

export function environmentUrls() {
  // wrangler.jsonc is JSON with // comments (and maybe a byte-order mark):
  // drop both, then parse. No URL in it contains " // ".
  const text = readFileSync(join(root, "wrangler.jsonc"), "utf8")
    .replace(/^﻿/, "")
    .split("\n")
    .filter((line) => !/^\s*\/\//.test(line))
    .join("\n")
    .replace(/\s\/\/ .*$/gm, "");
  const config = JSON.parse(text);
  return {
    dev: config.vars.BETTER_AUTH_URL,
    staging: config.env.staging.vars.BETTER_AUTH_URL,
    production: config.env.production.vars.BETTER_AUTH_URL,
  };
}

export const packageVersion = () => JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;

/**
 * Each environment's tenant databases on Neon branch step-13, by the
 * Hyperdrive binding that reaches them (wrangler.jsonc). No environment
 * shares one, so no company's data or settings cross between them.
 */
export const NEON_BRANCH = "step-13";
export const NEON_DATABASES = {
  dev: { HYPERDRIVE: "step18_dev", HYPERDRIVE_ENTERPRISE: "step18_dev_enterprise" },
  staging: { HYPERDRIVE: "step18_staging", HYPERDRIVE_ENTERPRISE: "step18_staging_enterprise" },
  production: { HYPERDRIVE: "neondb", HYPERDRIVE_ENTERPRISE: "tenant_enterprise" },
};
