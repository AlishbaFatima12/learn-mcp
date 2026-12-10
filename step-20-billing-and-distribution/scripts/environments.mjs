// The Worker's public URL, read from BETTER_AUTH_URL in wrangler.jsonc, so the
// scripts never repeat (or drift from) the config. Step 20 is one production
// Worker (step 18 proved the dev -> staging -> production path).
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
  return { production: config.vars.BETTER_AUTH_URL };
}

export const packageVersion = () => JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;

/**
 * This step's OWN tenant databases on Neon branch step-13, by the Hyperdrive
 * binding that reaches them (wrangler.jsonc). Steps 13 to 18 use other
 * databases, so a migration here can't break an earlier step.
 */
export const NEON_BRANCH = "step-13";
export const NEON_DATABASES = {
  production: { HYPERDRIVE: "step20", HYPERDRIVE_ENTERPRISE: "step20_enterprise" },
};
