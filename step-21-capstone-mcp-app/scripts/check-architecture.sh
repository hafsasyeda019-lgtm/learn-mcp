#!/usr/bin/env bash
# Step 17: checks the boundaries in ARCHITECTURE.md. CI runs it on every push
# (.github/workflows/step-21-ci.yml); run it yourself with
#   bash scripts/check-architecture.sh
# It prints every crossing as "RULE n: file:line: what", and exits 1 if there
# is any. It also FAILS (exit 2), rather than passing, if a folder it searches
# is missing or a search itself errors, because a check that silently looks
# at nothing would pass forever.
#
# What it cannot catch: it searches source TEXT, so it can't follow a value
# through the code. A key built in pieces ("or" + "g:"), a secret passed from
# its one allowed file and then logged elsewhere, a dynamic import(), or code
# that hides a name behind an alias all slip past. The tests cover those by
# behaviour (cross-tenant suite, audit-and-secrets, tool contract).
set -u
cd "$(dirname "$0")/.."

failures=0

for dir in src widgets/src; do
  if [ ! -d "$dir" ]; then
    echo "SETUP: folder $dir is missing, so nothing would be checked. Failing." >&2
    exit 2
  fi
done

# search RULE MESSAGE PATTERN ALLOWED_FILES... -- PATHS...
# Runs grep -rnE PATTERN over PATHS (.ts and .tsx files) and reports every
# match outside ALLOWED_FILES. grep exits 0 (found), 1 (none) or 2 (error).
search() {
  local rule="$1" message="$2" pattern="$3"
  shift 3
  local allowed=()
  while [ "$1" != "--" ]; do allowed+=("$1"); shift; done
  shift
  local out status
  out=$(grep -rnE --include='*.ts' --include='*.tsx' -- "$pattern" "$@")
  status=$?
  if [ "$status" -ge 2 ]; then
    echo "SETUP: the search for rule $rule failed (grep exit $status). Failing." >&2
    exit 2
  fi
  [ "$status" -eq 1 ] && return 0
  while IFS= read -r line; do
    local file="${line%%:*}" ok=0
    for a in "${allowed[@]+"${allowed[@]}"}"; do [ "$file" = "$a" ] && ok=1; done
    if [ "$ok" -eq 0 ]; then
      echo "RULE $rule: ${line%%:*}:$(echo "$line" | cut -d: -f2): $message"
      failures=$((failures + 1))
    fi
  done <<< "$out"
}

# 1. Only src/db.ts touches the database driver, transactions and the tenant setting.
search 1 "imports the database driver (only src/db.ts may)" "from ['\"]pg['\"]|require\(['\"]pg['\"]\)" src/db.ts -- src
search 1 "opens a transaction (only src/db.ts may)" "['\"\`]BEGIN" src/db.ts -- src
search 1 "calls set_config (only src/db.ts may)" "set_config" src/db.ts -- src

# 2. KV keys and Durable Object names come only from the tenant helpers.
search 2 "writes an \"org:\" key by hand (use tenantKey/userKey/tenantObjectName)" "['\"\`]org:" src/tenant.ts -- src
# Every idFromName( must take tenantObjectName( on the same line.
out=$(grep -rnE --include='*.ts' -- "idFromName\(" src)
status=$?
if [ "$status" -ge 2 ]; then echo "SETUP: the search for rule 2 failed. Failing." >&2; exit 2; fi
if [ "$status" -eq 0 ]; then
  while IFS= read -r line; do
    case "$line" in
      *"idFromName(tenantObjectName("*) ;;
      *) echo "RULE 2: ${line%%:*}:$(echo "$line" | cut -d: -f2): names a Durable Object without tenantObjectName()"; failures=$((failures + 1)) ;;
    esac
  done <<< "$out"
fi

# 3. Each secret is read in exactly one file.
search 3 "reads BETTER_AUTH_SECRET (only src/auth.ts may)" "BETTER_AUTH_SECRET" src/auth.ts -- src
search 3 "reads CONFIRM_STATE_KEY (only src/index.ts may)" "CONFIRM_STATE_KEY" src/index.ts -- src

# 4. Widgets are browser code: no server code, database driver or Workers runtime.
search 4 "widget imports server code, pg or cloudflare:workers" "from ['\"](\.\./)+src/|from ['\"]pg['\"]|from ['\"]cloudflare:workers['\"]" -- widgets/src

# 5. Only src/widgets.ts brings in widgets, and only as built HTML.
search 5 "imports widget code (only src/widgets.ts, from dist/widget-html)" "from ['\"](\.\./)+(widgets|dist)/" src/widgets.ts -- src
search 5 "src/widgets.ts imports widget source, not the built HTML" "from ['\"]\.\./widgets/" -- src/widgets.ts

# 6. No schema in src/ names a company or user ID, except the background-message schemas.
search 6 "a schema has a company or user ID field (they come only from the token)" "\b(orgId|org_id|organizationId|userId|user_id|companyId|company_id|tenantId|tenant_id)\s*:\s*z\." src/imports.ts src/po-workflow.ts -- src

if [ "$failures" -gt 0 ]; then
  echo ""
  echo "Architecture check FAILED: $failures crossing(s). See ARCHITECTURE.md for each rule."
  exit 1
fi
echo "Architecture check passed: 6 rules, no crossings."
