#!/usr/bin/env bash
# Architecture check (step 17; book lesson 15.10, "architecture is the control").
#
# Searches src/ and widgets/ for each boundary in ARCHITECTURE.md that a text
# search can check, and FAILS (exit 1), naming the rule, file and line, when it
# finds the thing outside the files the rule allows. CI runs it on every push
# (.github/workflows/step-20-ci.yml); run it yourself with
#   bash scripts/check-architecture.sh
#
# It fails closed:
# - a missing folder or allowed file, or a grep that errors, stops it (exit 2);
# - every rule also checks that its own allowed file still matches the search,
#   so a search that silently stopped matching (a typo, a moved helper) fails
#   instead of passing.
#
# What it CANNOT catch (tests and review cover these):
# - anything spelled indirectly: an alias (`const e = env; e.CACHE`), a
#   computed property (`env["CON" + "FIRM_STATE_KEY"]`), a dynamic
#   `import(name)` with a variable, or a re-export through another module;
# - wrong values passed through the right helper: the wrong company given to
#   forTenant or tenantObjectName, or a Durable Object name built from tool
#   input and then passed to tenantObjectName (the tenant module's own checks
#   and the cross-tenant tests cover these);
# - SQL that forgets a filter: row-level security and test/tenancy/ cover it;
# - a new tool missing from TOOL_POLICY (the server refuses to start, and
#   test/hardening.test.ts lists every tool), or wrong tool annotations;
# - code outside src/ and widgets/ (scripts/ and test/ may use the driver and
#   owner connection strings on purpose).
# Never change a rule and the code it governs in the same commit.

set -uo pipefail
cd "$(dirname "$0")/.."

violations=0

die() {
  echo "ERROR: $*" >&2
  exit 2
}

for dir in src widgets; do
  [ -d "$dir" ] || die "folder $dir/ is missing, so nothing in it can be checked"
done

# search PATTERN PATH...: matching lines as file:line:text (grep -E).
# A grep error (exit 2: unreadable file, bad pattern) stops the check.
search() {
  local pattern=$1
  shift
  local out rc=0
  # *.generated.ts is git-ignored build output (bundled widgets and skills), not code anyone writes.
  out=$(grep -rnE --include='*.ts' --include='*.tsx' --exclude='*.generated.ts' -e "$pattern" "$@" 2>&1) || rc=$?
  [ "$rc" -le 1 ] || die "the search for /$pattern/ failed: $out"
  printf '%s' "$out"
}

# rule ID ALLOWED_FILES_REGEX MUST_MATCH_FILE PATTERN [IGNORE_LINE_REGEX]
#   Every line matching PATTERN in src/ and widgets/ must be in a file whose
#   path matches ALLOWED_FILES_REGEX (use "^$" for "no file at all"), unless
#   the line matches IGNORE_LINE_REGEX. MUST_MATCH_FILE (or "-") must contain
#   at least one match, so the search is known to work.
rule() {
  local id=$1 allowed=$2 must=$3 pattern=$4 ignore=${5:-}
  local matches line file
  if [ "$must" != "-" ]; then
    [ -f "$must" ] || die "$id: its allowed file $must is missing (moved? then the rule must change first)"
    if [ -z "$(search "$pattern" "$must")" ]; then
      die "$id: the search found nothing in $must, where it must match: the pattern or the code changed, so this rule checks nothing"
    fi
  fi
  matches=$(search "$pattern" src widgets)
  [ -n "$matches" ] || return 0
  while IFS= read -r line; do
    file=${line%%:*}
    [[ "$file" =~ $allowed ]] && continue
    if [ -n "$ignore" ] && [[ "$line" =~ $ignore ]]; then continue; fi
    echo "FAIL [$id] ${line%%:*}:$(echo "$line" | cut -d: -f2): $(echo "$line" | cut -d: -f3- | sed 's/^[[:space:]]*//' | cut -c1-140)"
    violations=$((violations + 1))
  done <<< "$matches"
}

# A1: only the tenant module's database file loads the Postgres driver.
# `import type { Client } from "pg"` is allowed anywhere (it is erased at build).
rule "A1 only src/db.ts imports the database driver" \
  '^src/db\.ts$' src/db.ts \
  "(from[[:space:]]+[\"'](pg|postgres|@neondatabase/serverless)[\"']|require\([\"'](pg|postgres)[\"']\)|import\([\"'](pg|postgres)[\"']\))" \
  'import[[:space:]]+type[[:space:]]'

# A2: only src/db.ts opens a transaction and sets the company (set_config).
# SAVEPOINT and ROLLBACK TO SAVEPOINT are allowed elsewhere: they work INSIDE
# the transaction forTenant opened (src/imports.ts keeps one bad line from
# undoing a whole batch), so they can't start one without the tenant set.
rule "A2 only src/db.ts opens a transaction or sets the tenant" \
  '^src/db\.ts$' src/db.ts \
  "(set_config|app\.tenant_id|[\"'\`][[:space:]]*(BEGIN|START[[:space:]]+TRANSACTION|COMMIT|END|ROLLBACK)([[:space:]]|;|[\"'\`]))" \
  'ROLLBACK[[:space:]]+TO[[:space:]]+SAVEPOINT'

# A3: only src/db.ts (the tenant router) reaches a Hyperdrive binding.
rule "A3 only src/db.ts reaches Neon through Hyperdrive" \
  '^src/db\.ts$' src/db.ts \
  "(HYPERDRIVE|connectionString)"

# A4: only the settings module touches the KV cache (its keys come from tenantKey).
rule "A4 only src/settings.ts uses the KV cache" \
  '^src/settings\.ts$' src/settings.ts \
  "\bCACHE\."

# A5: every Durable Object is named by tenantObjectName, on the same line.
rule "A5 Durable Object names come only from tenantObjectName()" \
  '^$' src/user-state.ts \
  "USER_STATE\.(getByName|idFromName|idFromString|newUniqueId|get)\(" \
  'tenantObjectName\('
# ...and the rule's search does match somewhere (in a line that is allowed).
[ -n "$(search "USER_STATE\.getByName\(tenantObjectName\(" src)" ] || die "A5: no getByName(tenantObjectName(...)) found: the pattern or the code changed"

# A6: secrets are read from env only where they are used.
rule "A6 BETTER_AUTH_SECRET is read only in src/auth.ts" \
  '^src/auth\.ts$' src/auth.ts \
  "env\.BETTER_AUTH_SECRET"
rule "A6 CONFIRM_STATE_KEY is read only in src/confirm.ts" \
  '^src/confirm\.ts$' src/confirm.ts \
  "env\.CONFIRM_STATE_KEY"
# Step 20: the Stripe test-mode keys are read only where Stripe is called.
rule "A6 STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET are read only in src/stripe.ts" \
  '^src/stripe\.ts$' src/stripe.ts \
  "env\.STRIPE_(SECRET_KEY|WEBHOOK_SECRET)"
rule "A6 no other secret-shaped env value is read in src/" \
  '^$' - \
  "env\.[A-Z0-9_]*(SECRET|PASSWORD|TOKEN|API_KEY|PRIVATE)[A-Z0-9_]*" \
  'env\.(BETTER_AUTH_SECRET|STRIPE_SECRET_KEY|STRIPE_WEBHOOK_SECRET)'

# A7: no tool input schema takes a company or user ID (they come from the token).
# The one allowed line is the Workflow's internal confirmation event payload
# (src/reports.ts ConfirmationSchema), which a tool never receives as input.
rule "A7 no company or user ID field in a tool input schema" \
  '^$' - \
  "[\"']?\b(orgId|org_id|userId|user_id|organizationId|organization_id|companyId|company_id|tenantId|tenant_id)[\"']?[[:space:]]*:[[:space:]]*(z\.|\{[[:space:]]*type)" \
  'const ConfirmationSchema = '

# A8: every log line goes through logInfo/logError in src/security.ts, which redact secrets.
rule "A8 only src/security.ts writes to the console" \
  '^src/security\.ts$' src/security.ts \
  "console\.(log|info|warn|error|debug)\("

# A9: folders import only what they may.
rule "A9 widgets/ never imports server code from src/" \
  '^$' - \
  "from[[:space:]]+[\"'](\.\./)+src/"
rule "A9 src/ never imports test/ or scripts/" \
  '^$' - \
  "from[[:space:]]+[\"'](\.\./)+(test|scripts)/"

# A13 (step 19): widgets render text from the data as text. Names, cities and
# import reasons are written by outsiders, so no widget may set raw HTML
# (book lesson 20.7); React escapes everything else.
rule "A13 no widget sets raw HTML" \
  '^$' - \
  "(dangerouslySetInnerHTML|\.innerHTML|\.outerHTML|insertAdjacentHTML|document\.write)"

# A14 (step 19): widgets reach the server only through the host
# (app.callServerTool in widgets/shared.tsx), which sends the user's own token,
# so the server resolves the company again. No widget fetches on its own.
rule "A14 widgets call the server only through the host" \
  '^src/' - \
  "(\bfetch\(|XMLHttpRequest|new WebSocket|new EventSource|navigator\.sendBeacon)"
[ -n "$(search "callServerTool" widgets/shared.tsx)" ] || die "A14: widgets/shared.tsx no longer calls callServerTool: the pattern or the code changed"

# A15 (step 20): the webhook believes only OUR checkout record. No code reads
# (or sends) Stripe metadata or client_reference_id, which whoever creates a
# checkout can fill with any company or plan. Comment lines are skipped.
rule "A15 no Stripe metadata or client_reference_id in src/" \
  '^$' - \
  "(\.metadata\b|\[[\"']metadata[\"']\]|metadata\[|client_reference_id)" \
  '^[^:]+:[0-9]+:[[:space:]]*(\*|/\*|//)'
# ...and the search does work (src/stripe.ts names the field in a comment).
[ -n "$(search "client_reference_id" src/stripe.ts)" ] || die "A15: src/stripe.ts no longer mentions client_reference_id: the pattern or the code changed"

if [ "$violations" -gt 0 ]; then
  echo "Architecture check FAILED: $violations line(s) cross a boundary in ARCHITECTURE.md."
  echo "Move the code behind the module the rule allows. If the rule itself is wrong, change ARCHITECTURE.md and this script in a separate commit, reviewed on its own."
  exit 1
fi
echo "Architecture check passed: 17 searches, 0 lines cross a boundary in ARCHITECTURE.md."
