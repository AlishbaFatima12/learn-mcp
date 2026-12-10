import { withSpan } from "./observability";

/**
 * Stripe, in TEST MODE only (step 20). The only file that reads the Stripe
 * secrets (ARCHITECTURE.md rule A6) and the only one that talks to Stripe.
 *
 * Two jobs, both with plain fetch and Web Crypto (no SDK, nothing to hide):
 * - create a Checkout session for a plan's price, so payment happens on
 *   Stripe's own page, outside the chat;
 * - verify a webhook's Stripe-Signature on the RAW body before anything
 *   in it is believed.
 *
 * Nothing here decides which company or plan a payment is for: src/billing.ts
 * takes that from our own checkout record in Neon. We never send or read
 * Stripe metadata or client_reference_id (rule A15).
 */

const STRIPE_API = "https://api.stripe.com/v1";

/** A Stripe call failed or isn't set up. The message is safe to show (no key, no raw response). */
export class StripeError extends Error {}

/**
 * The secret key, only if it is a TEST-mode key. A live key (sk_live_,
 * rk_live_) is refused, so this server can't take real money by mistake.
 */
function testModeKey(env: Env): string {
  const key = env.STRIPE_SECRET_KEY ?? "";
  if (/^(sk|rk)_test_[A-Za-z0-9]+$/.test(key)) return key;
  if (/^(sk|rk)_live_/.test(key)) throw new StripeError("This server only runs Stripe in test mode, and a live key is configured. Replace STRIPE_SECRET_KEY with a test key (sk_test_…).");
  throw new StripeError("Stripe isn't set up on this server yet (STRIPE_SECRET_KEY is missing).");
}

/** Whether a test-mode secret key is configured (for get_my_plan's wording). */
export function stripeReady(env: Env): boolean {
  try {
    testModeKey(env);
    return true;
  } catch {
    return false;
  }
}

async function stripe(env: Env, method: "GET" | "POST", path: string, form?: URLSearchParams): Promise<Record<string, unknown>> {
  const key = testModeKey(env);
  const response = await withSpan(`stripe ${method} ${path.split("?")[0]}`, { "stripe.path": path.split("?")[0] }, () =>
    fetch(`${STRIPE_API}${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
      body: form,
    }),
  );
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    // Stripe's own error type and code only; the message may quote our request.
    const error = (body.error ?? {}) as { type?: string; code?: string };
    throw new StripeError(`Stripe refused the request (${response.status} ${error.type ?? "error"}${error.code ? `/${error.code}` : ""}).`);
  }
  return body;
}

/** The active price with this lookup key (made by npm run stripe:setup), or an error saying what to do. */
async function priceFor(env: Env, lookupKey: string): Promise<string> {
  const list = await stripe(env, "GET", `/prices?active=true&limit=1&lookup_keys[]=${encodeURIComponent(lookupKey)}`);
  const id = (list.data as { id?: unknown }[] | undefined)?.[0]?.id;
  if (typeof id !== "string") throw new StripeError(`No Stripe price with the lookup key ${lookupKey}. Run npm run stripe:setup once with your test key.`);
  return id;
}

export interface CheckoutRequest {
  /** The plan's price lookup key, from the plans table. */
  lookupKey: string;
  /** The company's Stripe customer from an earlier checkout, so one company stays one customer. */
  customerId: string | null;
  successUrl: string;
  cancelUrl: string;
}

/**
 * Creates a subscription Checkout session and returns its ID and the URL of
 * Stripe's hosted page. No metadata, no client_reference_id: the caller
 * records the session ID against the company in Neon, and that record is
 * the only thing the webhook believes.
 */
export async function createCheckoutSession(env: Env, req: CheckoutRequest): Promise<{ id: string; url: string }> {
  const price = await priceFor(env, req.lookupKey);
  const form = new URLSearchParams({
    mode: "subscription",
    "line_items[0][price]": price,
    "line_items[0][quantity]": "1",
    success_url: req.successUrl,
    cancel_url: req.cancelUrl,
  });
  if (req.customerId) form.set("customer", req.customerId);
  const session = await stripe(env, "POST", "/checkout/sessions", form);
  if (typeof session.id !== "string" || typeof session.url !== "string" || session.livemode !== false) {
    throw new StripeError("Stripe didn't return a test-mode Checkout page.");
  }
  return { id: session.id, url: session.url };
}

// ── Webhook signatures ──

/** How old a signed webhook may be: Stripe's own default tolerance. */
export const SIGNATURE_TOLERANCE_SECONDS = 300;

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function hmacHex(secret: string, text: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text)));
}

/** Equal strings, compared in constant time (Workers' timingSafeEqual). */
function sameText(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  return x.length === y.length && crypto.subtle.timingSafeEqual(x, y);
}

export type SignatureCheck = { ok: true } | { ok: false; reason: "not-configured" | "malformed" | "too-old" | "mismatch" };

/**
 * Stripe signs `${timestamp}.${raw body}` with HMAC-SHA256 and the endpoint's
 * signing secret, and sends `t=<timestamp>,v1=<hex>[,v1=…]`. This checks the
 * RAW bytes as received (parsing and re-serializing the JSON would change
 * them), rejects a timestamp outside the tolerance (a replayed old event),
 * and accepts any v1 that matches (Stripe sends two while a secret rolls).
 */
export async function verifyStripeSignature(rawBody: string, header: string | null, secret: string, nowSeconds = Math.floor(Date.now() / 1000)): Promise<SignatureCheck> {
  if (!/^whsec_[A-Za-z0-9+/=_-]+$/.test(secret)) return { ok: false, reason: "not-configured" };
  const parts = (header ?? "").split(",").map((p) => p.trim().split("=", 2) as [string, string | undefined]);
  const timestamp = Number(parts.find(([k]) => k === "t")?.[1]);
  const signatures = parts.filter(([k, v]) => k === "v1" && typeof v === "string").map(([, v]) => v!);
  if (!Number.isInteger(timestamp) || signatures.length === 0) return { ok: false, reason: "malformed" };
  if (Math.abs(nowSeconds - timestamp) > SIGNATURE_TOLERANCE_SECONDS) return { ok: false, reason: "too-old" };
  const expected = await hmacHex(secret, `${timestamp}.${rawBody}`);
  return signatures.some((s) => sameText(s, expected)) ? { ok: true } : { ok: false, reason: "mismatch" };
}

/** Verifies with this Worker's configured webhook secret. */
export function verifyWebhookRequest(env: Env, rawBody: string, header: string | null): Promise<SignatureCheck> {
  return verifyStripeSignature(rawBody, header, env.STRIPE_WEBHOOK_SECRET ?? "");
}

/** For tests and the setup script's self-check: a Stripe-Signature header for a body. */
export async function signStripePayload(rawBody: string, secret: string, timestamp = Math.floor(Date.now() / 1000)): Promise<string> {
  return `t=${timestamp},v1=${await hmacHex(secret, `${timestamp}.${rawBody}`)}`;
}
