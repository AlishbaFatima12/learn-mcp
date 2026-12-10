-- Step 20: row-level security doesn't apply to TRUNCATE, so, as for every
-- business table since 0007, nobody may truncate a billing table: not the app
-- role (0015 already revoked it) and not the owner that runs migrations either.
-- 0015 left the owner's own right in place; this closes it.
REVOKE TRUNCATE ON company_plans, checkout_sessions, stripe_events FROM PUBLIC, stockroom_app, CURRENT_USER;
