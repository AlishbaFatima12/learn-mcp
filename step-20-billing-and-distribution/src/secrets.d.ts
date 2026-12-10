// Secrets are set with `wrangler secret put` and kept in the git-ignored .dev.vars,
// so `wrangler types` only sees them on a machine that has that file. Declaring
// them here keeps a fresh clone type-checking. Their values never live in git.
interface StepSecrets {
  BETTER_AUTH_SECRET: string;
  /** Step 16: the HMAC key that seals confirmations (32+ random bytes). */
  CONFIRM_STATE_KEY: string;
  /** Step 20: Stripe TEST-mode secret key (sk_test_… or rk_test_…). Live keys are refused. */
  STRIPE_SECRET_KEY?: string;
  /** Step 20: the signing secret of this Worker's Stripe webhook endpoint (whsec_…). */
  STRIPE_WEBHOOK_SECRET?: string;
}
declare namespace Cloudflare {
  interface Env extends StepSecrets {}
}
interface Env extends StepSecrets {}
