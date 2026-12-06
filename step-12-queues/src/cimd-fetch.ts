/**
 * How the auth server downloads a client's Client ID Metadata Document.
 *
 * With CIMD, an AI app's client_id is a URL (ChatGPT's is
 * https://chatgpt.com/oauth/client.json). The first time it connects, our
 * auth server fetches that URL to learn the app's name and redirect URIs.
 * Fetching a URL that a stranger chose is a classic server-side request
 * forgery (SSRF) risk, so this fetcher is deliberately strict:
 *
 * - HTTPS only, GET or HEAD only.
 * - Domain names only: no IP addresses and no local names, so a client_id
 *   can't point us at an internal service. (A Worker's fetch also runs on
 *   Cloudflare's edge, which can't reach your machine or a private network;
 *   that is why the Node DNS-pinning transport Better Auth ships isn't
 *   needed, or usable, here.)
 * - Redirects are never followed. A 301/302/303/307/308 is refused, because
 *   a redirect could send us somewhere the client_id check never saw.
 * - 304 Not Modified is passed through untouched: Better Auth revalidates a
 *   cached document with If-None-Match, and 304 means "your copy is current".
 */

type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const LOCAL_NAME = /(^|\.)(localhost|local|internal|home|lan|corp|intranet)$/i;
const IP_LITERAL = /^\d{1,3}(\.\d{1,3}){3}$|^\[.*\]$|:/;

export function createMetadataFetcher(fetchImpl?: Fetch): Fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);

    if (url.protocol !== "https:") throw new TypeError("Client metadata must be fetched over HTTPS");
    if (request.method !== "GET" && request.method !== "HEAD") throw new TypeError("Only GET and HEAD are allowed");
    if (url.username || url.password) throw new TypeError("Client metadata URLs must not contain credentials");
    if (IP_LITERAL.test(url.hostname) || LOCAL_NAME.test(url.hostname) || !url.hostname.includes(".")) {
      throw new TypeError("Client metadata must be on a public domain name");
    }

    // redirect: "manual" hands any 3xx back to us instead of following it.
    // The global fetch is looked up per call, so a test can stand in for it.
    const response = await (fetchImpl ?? globalThis.fetch)(request, { redirect: "manual" });
    if (REDIRECT_STATUSES.has(response.status)) {
      throw new TypeError(`Client metadata answered with a redirect (${response.status}); redirects are not followed`);
    }
    return response;
  };
}

export const fetchClientMetadataResource = createMetadataFetcher();
