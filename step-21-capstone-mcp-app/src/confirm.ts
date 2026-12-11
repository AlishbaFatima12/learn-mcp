import { type ServerContext, acceptedContent, createRequestStateCodec, inputRequired } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "./tenant";

/**
 * Confirmations for destructive or irreversible tools (step 16).
 *
 * The server is stateless, so it can't remember "this user was asked to
 * confirm". Instead the question's context travels to the client and back:
 *
 * - **Elicitation** (clients that declare `elicitation`): the first call
 *   returns `input_required` with a form asking the user to type a word,
 *   plus a sealed `requestState`. The client retries the same call with the
 *   user's answer and the state.
 * - **Two-call fallback** (every other client): the first call returns a
 *   summary and a sealed `confirmation_token`; the second call must send it
 *   back as an argument, after the model has asked the user.
 *
 * Both are sealed by the SDK's createRequestStateCodec (HMAC-SHA256, expiry,
 * constant-time check) with the CONFIRM_STATE_KEY secret. The codec only
 * binds what our bind function gives it, so `bindingFor` below is the whole
 * story: company, user, tool and arguments. A retry whose state is missing,
 * changed, expired, or from another user or company is refused and nothing
 * runs.
 */

/** How long a confirmation stays valid. Short: the user is answering right now. */
export const CONFIRM_TTL_SECONDS = 300;

/** What the sealed state carries. Signed, not encrypted: never anything secret. */
export interface ConfirmPayload {
  tool: string;
  /** The word (or order number) the user must type in the form. */
  word: string;
  /** Which path minted it, so a form state can't be replayed as a fallback token or the other way round. */
  via: "elicitation" | "token";
}

/** The arguments in one fixed text form (keys sorted), so equal arguments always bind the same way. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * EXACTLY what a confirmation is bound to: the company and user from the
 * verified token, the tool's name and its arguments (without the
 * confirmation_token itself). The codec stores only an HMAC tag of this
 * text, so no ID is readable in the wire value.
 */
export function bindingFor(tenant: Pick<TenantContext, "orgId" | "userId">, tool: string, args: Record<string, unknown>): string {
  const { confirmation_token: _token, ...rest } = args;
  return ["learn-mcp/confirm/v1", tenant.orgId, tenant.userId, tool, canonical(rest)].join("\u0000");
}

function codecFor(env: Env, binding: string, ttlSeconds = CONFIRM_TTL_SECONDS) {
  return createRequestStateCodec<ConfirmPayload>({ key: env.CONFIRM_STATE_KEY, ttlSeconds, bind: () => binding });
}

/** The SDK's ctx is only passed through (our bind ignores it); tests and the fallback may have none. */
const NO_CTX = {} as ServerContext;

/** Seals a confirmation for this tenant, tool and arguments. Exported for tests (a negative TTL makes an expired one). */
export function sealConfirmation(
  env: Env,
  tenant: Pick<TenantContext, "orgId" | "userId">,
  tool: string,
  args: Record<string, unknown>,
  payload: ConfirmPayload,
  ttlSeconds = CONFIRM_TTL_SECONDS,
): Promise<string> {
  return codecFor(env, bindingFor(tenant, tool, args), ttlSeconds).mint(payload, NO_CTX);
}

/** Why a confirmation was refused, from the codec's fixed reason codes, in words a user understands. */
const REFUSALS: Record<string, string> = {
  malformed: "the confirmation isn't one this server issued",
  mac: "the confirmation was altered",
  expired: `the confirmation expired (they last ${CONFIRM_TTL_SECONDS / 60} minutes)`,
  bind: "the confirmation was issued for a different request (another user, company, tool or different arguments)",
  kind: "the confirmation was issued for a different way of confirming",
};

export interface ConfirmRequest {
  tool: string;
  /** The tool's arguments as the client sent them (the token is left out of the binding). */
  args: Record<string, unknown>;
  /** Exactly what will happen, shown to the user. */
  summary: string;
  /** The word or number the user types to confirm, e.g. "REMOVE" or an order number. */
  word: string;
  /** false for a change that can be reversed later (e.g. a stock count can be counted again). */
  irreversible?: boolean;
}

type ToolText = { type: "text"; text: string };
export type GateResult =
  | { isError?: boolean; content: ToolText[]; structuredContent?: Record<string, unknown> }
  | ReturnType<typeof inputRequired>;

/** The form the user fills in: one text field, never a password, token or card number. */
const ConfirmForm = z.object({ confirm: z.string().max(200) });

function refused(reason: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: `Refused: ${REFUSALS[reason] ?? REFUSALS.malformed}. Nothing was changed. Call the tool again without a confirmation to get a fresh one, and ask the user.` }],
    structuredContent: { error: "confirmation_refused", reason: REFUSALS[reason] ? reason : "malformed" },
  };
}

/** Whether this request's client declared form-mode elicitation. */
export function clientSupportsElicitation(ctx: ServerContext | undefined): boolean {
  const key = "io.modelcontextprotocol/clientCapabilities";
  const caps = ((ctx?.mcpReq.envelope as Record<string, unknown> | undefined)?.[key] ??
    (ctx?.mcpReq._meta as Record<string, unknown> | undefined)?.[key]) as { elicitation?: unknown } | undefined;
  return typeof caps?.elicitation === "object" && caps.elicitation !== null;
}

/**
 * The gate every destructive tool calls right before it acts. Returns null
 * when the call is confirmed and may run; otherwise the result to return
 * (the question, the fallback summary, or a refusal). Nothing has changed
 * in any of those cases.
 */
export async function confirmGate(env: Env, tenant: TenantContext, ctx: ServerContext | undefined, req: ConfirmRequest): Promise<GateResult | null> {
  const codec = codecFor(env, bindingFor(tenant, req.tool, req.args));
  const verify = async (state: string, via: ConfirmPayload["via"]): Promise<ConfirmPayload | string> => {
    try {
      const payload = await codec.verify(state, ctx ?? NO_CTX);
      if (payload.tool !== req.tool || payload.via !== via) return "kind";
      return payload;
    } catch (error) {
      return error instanceof Error ? error.message : "malformed";
    }
  };

  // 1. The elicitation retry: the client sends back our state and the user's answer.
  const state = ctx?.mcpReq.requestState<unknown>();
  if (typeof state === "string") {
    const payload = await verify(state, "elicitation");
    if (typeof payload === "string") return refused(payload);
    const answer = acceptedContent(ctx?.mcpReq.inputResponses, "confirm", ConfirmForm);
    if (!answer) {
      return { content: [{ type: "text", text: "Cancelled by the user. Nothing was changed." }], structuredContent: { confirmed: false } };
    }
    if (answer.confirm.trim().toUpperCase() !== payload.word.toUpperCase()) {
      return refused("bind");
    }
    return null;
  }

  // 2. The two-call fallback: the second call carries the token we gave.
  const token = req.args.confirmation_token;
  if (typeof token === "string" && token.length > 0) {
    const payload = await verify(token, "token");
    return typeof payload === "string" ? refused(payload) : null;
  }

  // 3. The first call: ask. Through a form if the client can show one...
  if (clientSupportsElicitation(ctx)) {
    return inputRequired({
      inputRequests: {
        confirm: inputRequired.elicit({
          message: `${req.summary}${req.irreversible === false ? "" : " This can't be undone."} To confirm, type ${req.word} below.`,
          requestedSchema: z.object({ confirm: z.string().max(200).describe(`Type ${req.word} to confirm`) }),
        }),
      },
      requestState: await codec.mint({ tool: req.tool, word: req.word, via: "elicitation" }, ctx ?? NO_CTX),
    });
  }
  // ...otherwise the two-call fallback.
  const confirmation_token = await codec.mint({ tool: req.tool, word: req.word, via: "token" }, ctx ?? NO_CTX);
  return {
    content: [
      {
        type: "text",
        text: `Confirmation needed, nothing has changed yet. ${req.summary}${req.irreversible === false ? "" : " This can't be undone."} Show this to the user and ask them to confirm. Only if they clearly say yes, call ${req.tool} again with exactly the same arguments plus confirmation_token (from this result's structured content). It works once for these arguments, for this user only, and expires in ${CONFIRM_TTL_SECONDS / 60} minutes.`,
      },
    ],
    structuredContent: { confirmationRequired: true, summary: req.summary, confirmation_token, expiresInSeconds: CONFIRM_TTL_SECONDS },
  };
}

/** The optional argument every confirmed tool accepts for the two-call fallback. */
export const confirmationTokenField = z
  .string()
  .max(2000)
  .optional()
  .describe("Only on the second call, after the user confirmed: the confirmation_token the first call returned. Never invent one.");
