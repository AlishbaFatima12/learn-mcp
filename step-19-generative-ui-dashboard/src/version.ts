// Step 18: one version number for the whole release, read from package.json
// at build time (esbuild inlines it). The MCP server reports it to clients,
// and GET / shows it with the environment, so after a deploy or a rollback
// anyone can check which release is live. Bump it in package.json and add a
// CHANGELOG.md entry for every release (RELEASE.md).
import { version } from "../package.json";

export const SERVER_VERSION: string = version;
