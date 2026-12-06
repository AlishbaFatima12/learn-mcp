import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import type { BetterAuthOptions } from "better-auth";
import { APIError } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";

/** What the auth setup needs from its surroundings (the Worker, or the schema CLI). */
export interface AuthSetup {
  /** The Worker's public origin, e.g. https://learn-mcp-step-12.<you>.workers.dev */
  baseURL: string;
  /** Signs cookies and OAuth state. A secret: from `wrangler secret put` or .dev.vars. */
  secret: string;
  /** D1 in the Worker; an in-memory SQLite database when the CLI generates the schema. */
  database: BetterAuthOptions["database"];
  /** Downloads Client ID Metadata Documents (see cimd-fetch.ts). */
  fetchClientMetadataResource: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  /** The user's current role in a company, or null if they aren't a member. */
  memberRole: (orgId: string, userId: string) => Promise<string | null>;
  /** How many companies the user belongs to. */
  membershipCount: (userId: string) => Promise<number>;
}

/** The MCP endpoint is the protected resource; every token is bound to this URL. */
export function mcpResource(baseURL: string): string {
  return new URL("/mcp", baseURL).href;
}

/**
 * Whether to show the company picker after sign-in (Better Auth's postLogin
 * hook). A user in several companies is asked EVERY time they connect, so
 * reconnecting is how they switch company. It must not ask again on the
 * continuation right after they chose (isContinuation), or the picker would
 * loop: their browser session already holds a company by then.
 */
export async function shouldPickCompany(
  setup: Pick<AuthSetup, "memberRole" | "membershipCount">,
  { orgId, userId, isContinuation }: { orgId: string | null | undefined; userId: string; isContinuation: boolean },
): Promise<boolean> {
  const chosen = !!orgId && (await setup.memberRole(orgId, userId)) !== null;
  if (!chosen) return true;
  if (isContinuation) return false;
  return (await setup.membershipCount(userId)) > 1;
}

/**
 * Better Auth's options, kept free of Cloudflare imports so the schema CLI
 * (auth.cli.ts) can load exactly the same plugins and generate matching tables.
 */
export function authOptions(setup: AuthSetup) {
  return {
    baseURL: setup.baseURL,
    // Better Auth's own routes (sign-in, OAuth, JWKS) live under /api/auth,
    // so the OAuth issuer is <origin>/api/auth.
    basePath: "/api/auth",
    secret: setup.secret,
    database: setup.database,

    // People sign in with an email and password on our own /login page.
    emailAndPassword: { enabled: true, minPasswordLength: 10 },

    // Brute-force protection on sign-in. Stored in D1, because a Worker's
    // memory isn't shared between requests or locations.
    rateLimit: { enabled: true, storage: "database" },
    // Cloudflare puts the visitor's real IP in cf-connecting-ip (and a
    // visitor can't set it themselves), so rate limits count per person.
    advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } },

    plugins: [
      // Signs access tokens as JWTs and publishes the public keys (JWKS), so
      // /mcp can verify a token without a database lookup.
      jwt(),

      // Companies (tenants), members and roles. Whoever creates a company is
      // its admin; everyone added later starts as a member.
      // Invitations are created by the invite_member tool. The server sends
      // no email, so whoever holds the link could try it: only a signed-in
      // user whose VERIFIED email matches the invitation may accept it.
      organization({ creatorRole: "admin", allowUserToCreateOrganization: true, requireEmailVerificationOnInvitation: true }),

      // The OAuth 2.1 authorization server for MCP clients. It also serves
      // the protected-resource metadata clients read after a 401.
      mcp({
        resource: mcpResource(setup.baseURL),
        loginPage: "/login",
        consentPage: "/consent",
        // After signing in, the user must have a company selected. Its ID is
        // stored with their consent and written into every access token, so
        // the company comes from the verified token, never from a tool argument.
        postLogin: {
          page: "/select-company",
          shouldRedirect: ({ session, user, isContinuation }) =>
            shouldPickCompany(setup, {
              orgId: session.activeOrganizationId as string | null | undefined,
              userId: user.id,
              isContinuation: !!isContinuation,
            }),
          consentReferenceId: async ({ session, user }) => {
            const orgId = session.activeOrganizationId as string | null | undefined;
            if (!orgId || (await setup.memberRole(orgId, user.id)) === null) {
              throw new APIError("FORBIDDEN", { message: "Choose a company you belong to first." });
            }
            return orgId;
          },
        },
        // referenceId is the company chosen above.
        customAccessTokenClaims: ({ referenceId }) => (referenceId ? { org_id: referenceId } : {}),
        // Fallback for apps that don't use Client ID Metadata Documents yet:
        // Dynamic Client Registration (deprecated in the 2026-07-28 spec but
        // still allowed). Such clients are public (no secret) and still need
        // PKCE, exact redirect URIs and the user's sign-in and consent.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
      }),

      // Client ID Metadata Documents, the preferred way: an AI app's
      // client_id is a URL to its own description, so it needs no
      // registration step and its identity is proven by its domain.
      cimd({
        fetchClientMetadataResource: setup.fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],

    databaseHooks: {
      session: {
        create: {
          // Every user belongs to at least one company. On a first sign-in we
          // create a personal company with the user as its admin. If the user
          // belongs to exactly one company, it is selected automatically;
          // with several, the /select-company page asks.
          before: async (session, ctx) => {
            if (!ctx) return;
            const adapter = ctx.context.adapter;
            const memberships = await adapter.findMany<{ organizationId: string }>({
              model: "member",
              where: [{ field: "userId", value: session.userId }],
            });

            if (memberships.length === 0) {
              const now = new Date();
              const company = await adapter.create<{ name: string; slug: string; createdAt: Date }, { id: string }>({
                model: "organization",
                data: { name: "My company", slug: `personal-${session.userId.toLowerCase()}`, createdAt: now },
              });
              await adapter.create({
                model: "member",
                data: { organizationId: company.id, userId: session.userId, role: "admin", createdAt: now },
              });
              return { data: { ...session, activeOrganizationId: company.id } };
            }

            if (memberships.length === 1) {
              return { data: { ...session, activeOrganizationId: memberships[0]!.organizationId } };
            }
          },
        },
      },
    },
  } satisfies BetterAuthOptions;
}
