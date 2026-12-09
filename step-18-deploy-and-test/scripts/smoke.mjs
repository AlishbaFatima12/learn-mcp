// npm run smoke -- staging|production: the checks after every deploy (CI runs
// it after each one; RELEASE.md after a rollback). Exit 1 if any fails.
//   GET /        200, and says this package.json version and the environment
//   POST /mcp    401 without a token, with WWW-Authenticate pointing at the
//                protected-resource metadata (how Claude and ChatGPT find sign-in)
//   GET /.well-known/oauth-protected-resource/mcp and
//       /.well-known/oauth-authorization-server/api/auth   200
// --any-version skips the version check (after a rollback, the live version is older).
import { environmentUrls, packageVersion } from "./environments.mjs";

const name = process.argv[2];
const anyVersion = process.argv.includes("--any-version");
const base = environmentUrls()[name];
if (!base) {
  console.error("Usage: npm run smoke -- dev|staging|production [--any-version]");
  process.exit(1);
}

let failed = 0;
const check = (label, ok, detail) => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail ? `: ${detail}` : ""}`);
};

const home = await fetch(base);
const text = await home.text();
const want = anyVersion ? `(${name})` : `v${packageVersion()} (${name})`;
check(`GET / is 200 and says ${want}`, home.status === 200 && text.includes(want), text.split(":")[0]);

const mcp = await fetch(new URL("/mcp", base), { method: "POST" });
const challenge = mcp.headers.get("www-authenticate") ?? "";
check("POST /mcp without a token is 401 with resource metadata", mcp.status === 401 && challenge.includes(`${base}/.well-known/oauth-protected-resource/mcp`), `HTTP ${mcp.status}`);

for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-authorization-server/api/auth"]) {
  const response = await fetch(new URL(path, base));
  check(`GET ${path} is 200`, response.status === 200, `HTTP ${response.status}`);
}

console.log(failed ? `Smoke check FAILED on ${base}` : `Smoke check passed on ${base}`);
process.exit(failed ? 1 : 0);
