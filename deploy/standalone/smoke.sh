#!/usr/bin/env bash
# Standalone native-mode boot + authorization smoke for the Docmost fork.
#
# Proves, using ONLY this fork (no super-repo, no CCC platform, no SpiceDB), that:
#   1. the fork builds and boots with AUTHZ_MODE=native,
#   2. native credential auth works (first-run setup + native login),
#   3. native authorization is really ENFORCED, not allow-all: a second user is DENIED (403) a page in a
#      space they were never made a member of, while the owner reads it (200),
#   4. no CCC services (platform / spicedb) are present,
#   5. the SPA build is delivered precompressed (br / gzip negotiated on Accept-Encoding) with an immutable
#      Cache-Control on the content-hashed bundle (#309), and every SPA document (`/`, `/index.html`, a deep
#      route, a missing asset, a public share document) is the injected shell under the no-store document
#      policy (#409, #715),
#   6. the engine refuses a cross-site write in-process, with no WAF in front (wiki-v2 #655).
#
# Run from anywhere; the script cds to the fork root. Requires docker (compose v2), curl, jq.
#   docmost/deploy/standalone/smoke.sh
# Env: KEEP_UP=1 leaves the stack running for debugging; DOCMOST_PORT overrides the port (default 3000).
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
FORK_ROOT="$(cd "$HERE/../.." && pwd)"
cd "$FORK_ROOT"

# Use high, uncommon host ports (exported so compose interpolation and .env both see them) so the smoke
# never collides with a running dev stack on 3000 / 8025.
export DOCMOST_PORT="${DOCMOST_PORT:-13300}"
export MAILPIT_UI_PORT="${MAILPIT_UI_PORT:-18025}"
# A real (>=16-char) service secret, PRESENT in native mode on purpose: the east-west 404 assertion below
# proves RemoteOnlyGuard is mode-driven, not merely inert for lack of a secret (Phase C). openssl -> 64 hex.
export PLATFORM_AUTHZ_SERVICE_SECRET="${PLATFORM_AUTHZ_SERVICE_SECRET:-$(openssl rand -hex 32)}"
# Own compose project (-p) so the smoke's `down -v` can NEVER wipe a persistent `make standalone` stack
# (which uses the compose file's default project name `docmost-standalone`).
COMPOSE=(docker compose -p docmost-standalone-smoke -f deploy/standalone/docker-compose.yml)
PORT="$DOCMOST_PORT"
BASE="http://localhost:${PORT}"
TMP="$(mktemp -d)"
A_JAR="$TMP/a.cookies"
B_JAR="$TMP/b.cookies"
fail=0

log()  { printf '\n=== %s ===\n' "$*"; }
pass() { printf '  PASS: %s\n' "$*"; }
bad()  { printf '  FAIL: %s\n' "$*"; fail=1; }

cleanup() {
  if [ "${KEEP_UP:-}" = "1" ]; then
    printf '\n[smoke] KEEP_UP=1 -> leaving the stack running (%s). Tear down with:\n  %s down -v\n' "$BASE" "${COMPOSE[*]}"
  else
    "${COMPOSE[@]}" down -v >/dev/null 2>&1 || true
  fi
  rm -rf "$TMP"
}
trap cleanup EXIT

for bin in docker curl jq openssl; do command -v "$bin" >/dev/null || { echo "missing required tool: $bin"; exit 2; }; done

# Ensure an env file exists (self-contained run).
if [ ! -f deploy/standalone/.env ]; then
  log "creating deploy/standalone/.env (generated secret)"
  {
    echo "APP_SECRET=$(openssl rand -hex 32)"
    echo "POSTGRES_PASSWORD=docmost"
    echo "APP_URL=${BASE}"
    echo "DOCMOST_PORT=${PORT}"
  } > deploy/standalone/.env
fi

log "build + boot standalone stack (AUTHZ_MODE=native)"
"${COMPOSE[@]}" down -v >/dev/null 2>&1 || true   # clean slate (idempotent re-runs)
"${COMPOSE[@]}" up -d --build

log "wait for the app to serve"
ready=0
for i in $(seq 1 120); do
  if curl -fsS -o /dev/null "${BASE}/"; then ready=1; break; fi
  sleep 2
done
# On a boot timeout, dump recent container logs before exiting so a CI failure is diagnosable without a
# re-run (symmetric with contract-smoke.sh's wait_ready).
[ "$ready" = "1" ] && pass "app responding at ${BASE}" \
  || { bad "app never came up"; "${COMPOSE[@]}" logs docmost --tail 80 || true; exit 1; }

# psql helper against the bundled db
psql() { "${COMPOSE[@]}" exec -T postgres psql -U docmost -d docmost -tAc "$1"; }

# --- 1b. a fresh install has no workspace yet (wiki-v2 #858) ------------------------------------------
# The SPA sends a fresh native install to /setup/register on exactly this answer: the api-client redirects on a
# 404 whose message carries "Workspace not found" (client lib/api-client.ts, pinned by app-routes.test.tsx). The
# stack was just wiped (`down -v` above), so this runs before any workspace exists. Retry only while migrations
# settle (a 5xx, or 000 = no response), as the setup loop below does.
log "fresh install: POST /api/workspace/public -> 404 'Workspace not found' before setup"
public_code=""
for i in $(seq 1 30); do
  public_code="$(curl -s --max-redirs 0 -o "$TMP/public.json" -w '%{http_code}' -H 'content-type: application/json' \
    -d '{}' "${BASE}/api/workspace/public" || true)"
  case "$public_code" in
    5??|000) sleep 2 ;;
    *) break ;;
  esac
done
if [ "$public_code" = "404" ] && grep -q 'Workspace not found' "$TMP/public.json"; then
  pass "fresh install: /api/workspace/public -> 404 'Workspace not found' (the SPA's route to /setup/register)"
else
  bad "fresh install: /api/workspace/public -> HTTP $public_code (expected 404 'Workspace not found'): $(cat "$TMP/public.json" 2>/dev/null)"
fi

# --- 2. native credential auth: first-run setup (retry while migrations settle) --------------------
log "first-run setup (creates workspace + owner Alice) — native setup route"
setup_code=""
for i in $(seq 1 30); do
  setup_code="$(curl -s -o "$TMP/setup.json" -w '%{http_code}' -c "$A_JAR" \
    -H 'content-type: application/json' \
    -d '{"name":"Alice","email":"alice@example.com","password":"AlicePw123!","workspaceName":"Standalone"}' \
    "${BASE}/api/auth/setup" || true)"
  case "$setup_code" in
    200|201) break ;;
    400|409) break ;;  # already set up (idempotent re-run)
    *) sleep 2 ;;
  esac
done
if [ "$setup_code" = "200" ] || [ "$setup_code" = "201" ]; then
  pass "setup succeeded (native setup route live)"
elif [ "$setup_code" = "400" ] || [ "$setup_code" = "409" ]; then
  # already initialized on a KEEP_UP re-run: log Alice in instead
  curl -s -o /dev/null -c "$A_JAR" -H 'content-type: application/json' \
    -d '{"email":"alice@example.com","password":"AlicePw123!"}' "${BASE}/api/auth/login"
  pass "workspace already initialized; logged in as owner"
else
  bad "setup failed (HTTP $setup_code): $(cat "$TMP/setup.json" 2>/dev/null)"; exit 1
fi

# native credential route is LIVE (native mode): a wrong password is 401, NOT 404 (which is remote mode)
login_bad="$(curl -s -o /dev/null -w '%{http_code}' -H 'content-type: application/json' \
  -d '{"email":"alice@example.com","password":"wrong"}' "${BASE}/api/auth/login")"
[ "$login_bad" = "401" ] && pass "native login route live (bad password -> 401, not 404)" \
  || bad "native login route not behaving as native (bad password -> $login_bad, expected 401)"

# --- 2b. the privileged east-west surface is 404 in native mode, even WITH the service secret set --------
# RemoteOnlyGuard 404s every /api/service/* for ALL callers unless AUTHZ_MODE=remote, and it never reads the
# secret — so a native box that HAS PLATFORM_AUTHZ_SERVICE_SECRET set (exported above) must STILL be 404
# (mode-driven, not secret-driven; Phase C). Send the correct secret header so a 404 can only be the guard,
# never a failed auth. This is the boundary invariant a native deployment relies on: the privileged CCC
# service surface is unreachable, not merely dormant.
svc_code="$(curl -s -o /dev/null -w '%{http_code}' -H 'content-type: application/json' \
  -H "x-authz-service-secret: ${PLATFORM_AUTHZ_SERVICE_SECRET}" \
  -d '{"externalId":"probe"}' "${BASE}/api/service/session")"
[ "$svc_code" = "404" ] \
  && pass "east-west /api/service/session -> 404 in native WITH the secret set (RemoteOnlyGuard is mode-driven)" \
  || bad "east-west surface NOT 404 in native (HTTP $svc_code) — a native box could expose the privileged CCC service surface"

# --- 3a. owner creates a private space + a page ----------------------------------------------------
log "owner creates a private space and a page in it"
curl -s -o "$TMP/space.json" -b "$A_JAR" -H 'content-type: application/json' \
  -d '{"name":"Alice Private","slug":"alice-private"}' "${BASE}/api/spaces/create"
SPACE_ID="$(jq -r '.id // .data.id // empty' "$TMP/space.json")"
[ -n "$SPACE_ID" ] && pass "space created ($SPACE_ID)" || { bad "space create failed: $(cat "$TMP/space.json")"; exit 1; }

curl -s -o "$TMP/page.json" -b "$A_JAR" -H 'content-type: application/json' \
  -d "{\"spaceId\":\"$SPACE_ID\",\"title\":\"Secret page\"}" "${BASE}/api/pages/create"
PAGE_ID="$(jq -r '.id // .data.id // empty' "$TMP/page.json")"
[ -n "$PAGE_ID" ] && pass "page created ($PAGE_ID)" || { bad "page create failed: $(cat "$TMP/page.json")"; exit 1; }

# owner can read it (positive)
owner_read="$(curl -s -o /dev/null -w '%{http_code}' -b "$A_JAR" -H 'content-type: application/json' \
  -d "{\"pageId\":\"$PAGE_ID\"}" "${BASE}/api/pages/info")"
[ "$owner_read" = "200" ] && pass "owner reads the page (200)" || bad "owner could not read own page ($owner_read)"

# --- 3b. invite + provision a SECOND user (Bob), not a member of the space -------------------------
log "invite a second user (Bob) as a plain workspace member"
curl -s -o "$TMP/invite.json" -b "$A_JAR" -H 'content-type: application/json' \
  -d '{"emails":["bob@example.com"],"role":"member","groupIds":[]}' "${BASE}/api/workspace/invites/create" >/dev/null || true
INV="$(psql "select id||' '||token from workspace_invitations where email='bob@example.com' order by created_at desc limit 1" | tr -d '\r')"
INV_ID="${INV%% *}"; INV_TOKEN="${INV##* }"
[ -n "$INV_ID" ] && [ -n "$INV_TOKEN" ] && pass "invitation created ($INV_ID)" || { bad "could not read invitation token from db"; exit 1; }

curl -s -o "$TMP/accept.json" -H 'content-type: application/json' \
  -d "{\"invitationId\":\"$INV_ID\",\"token\":\"$INV_TOKEN\",\"name\":\"Bob\",\"password\":\"BobPw123!\"}" \
  "${BASE}/api/workspace/invites/accept" >/dev/null || true

blogin="$(curl -s -o /dev/null -w '%{http_code}' -c "$B_JAR" -H 'content-type: application/json' \
  -d '{"email":"bob@example.com","password":"BobPw123!"}' "${BASE}/api/auth/login")"
[ "$blogin" = "200" ] && pass "Bob provisioned + logged in via native auth" || { bad "Bob login failed ($blogin)"; exit 1; }

# Positive control: Bob's session is REAL and discriminating. An authenticated user can read their own
# profile (POST /api/users/me -> 200); a broken/unauthenticated session would 401 here. Without this, the
# denial below could pass for the WRONG reason (a silently-broken Bob session), not "authenticated
# non-member is denied".
bob_me="$(curl -s -o /dev/null -w '%{http_code}' -b "$B_JAR" -H 'content-type: application/json' -d '{}' "${BASE}/api/users/me")"
[ "$bob_me" = "200" ] && pass "Bob's session is authenticated (POST /api/users/me -> 200)" \
  || bad "Bob positive control failed (/api/users/me -> $bob_me); the denial below would be inconclusive"

# --- 3c. THE native-ACL assertion: Bob is DENIED Alice's page -------------------------------------
log "native authorization enforcement: authenticated Bob (non-member) must be denied Alice's page"
bob_read="$(curl -s -o "$TMP/bobread.json" -w '%{http_code}' -b "$B_JAR" -H 'content-type: application/json' \
  -d "{\"pageId\":\"$PAGE_ID\"}" "${BASE}/api/pages/info")"
if [ "$bob_read" = "403" ] || [ "$bob_read" = "404" ]; then
  pass "Bob is DENIED the page ($bob_read) — native ACLs are enforced, not allow-all"
else
  bad "Bob was NOT denied (HTTP $bob_read) — native authorization is not enforcing! body: $(cat "$TMP/bobread.json")"
fi

# --- 3d. in-process origin check (wiki-v2 #655): a cross-site write is refused with no WAF in front ------
# The booted engine decides every unsafe request on Sec-Fetch-Site / Origin / Referer. Alice's signed-in
# POST /api/users/me is 200 with no browser signal (curl, as above) and from our own origin, and 403 from a
# foreign origin, from `Origin: null`, and from a same-site sibling. The native login is decided too, with no
# cookie (login CSRF). Our origin is the scheme://host[:port] part of BASE, never BASE itself.
log "in-process origin check (#655): cross-site writes refused, same-origin and signal-less writes pass"
OWN_ORIGIN="$(printf '%s' "$BASE" | sed -E 's#^([A-Za-z][A-Za-z0-9+.-]*://[^/?#]+).*#\1#')"
# me_with <header...>: Alice's POST /api/users/me with the given extra headers; prints the status code
me_with() {
  curl -s -o /dev/null -w '%{http_code}' -b "$A_JAR" -H 'content-type: application/json' "$@" \
    -d '{}' "${BASE}/api/users/me" || true
}
c_own="$(me_with -H "Origin: ${OWN_ORIGIN}" -H 'Sec-Fetch-Site: same-origin')"
[ "$c_own" = "200" ] && pass "same-origin write (Origin ${OWN_ORIGIN}) -> 200" \
  || bad "same-origin write (Origin ${OWN_ORIGIN}) -> $c_own (expected 200)"
c_none="$(me_with)"
[ "$c_none" = "200" ] && pass "write with no browser signal -> 200" || bad "write with no browser signal -> $c_none (expected 200)"
c_evil="$(me_with -H 'Origin: https://evil.example')"
[ "$c_evil" = "403" ] && pass "cross-origin write (Origin https://evil.example) -> 403" \
  || bad "cross-origin write (Origin https://evil.example) -> $c_evil (expected 403)"
c_null="$(me_with -H 'Origin: null')"
[ "$c_null" = "403" ] && pass "write with Origin: null -> 403" || bad "write with Origin: null -> $c_null (expected 403)"
c_sib="$(me_with -H 'Origin: https://sibling.example.edu' -H 'Sec-Fetch-Site: same-site')"
[ "$c_sib" = "403" ] && pass "same-site sibling write -> 403" || bad "same-site sibling write -> $c_sib (expected 403)"
c_login="$(curl -s -o /dev/null -w '%{http_code}' -H 'content-type: application/json' -H 'Origin: https://evil.example' \
  -d '{"email":"alice@example.com","password":"AlicePw123!"}' "${BASE}/api/auth/login" || true)"
[ "$c_login" = "403" ] && pass "cross-origin native login (no cookie) -> 403" \
  || bad "cross-origin native login (no cookie) -> $c_login (expected 403)"

# --- 4. no CCC services present --------------------------------------------------------------------
log "assert no CCC services (platform / spicedb) in the stack"
services="$("${COMPOSE[@]}" config --services | sort | tr '\n' ' ')"
printf '  services: %s\n' "$services"
if echo "$services" | grep -qiE 'platform|spicedb'; then
  bad "a CCC service is present in the standalone stack: $services"
else
  pass "only OSS services present ($services)"
fi

# --- 5. SPA asset delivery: negotiated precompression + cache policy (#309) -------------------------
# Curl-only. Every probe reads the STATUS CODE and lower-cased headers explicitly: never `curl -f`, always
# `--max-redirs 0`, so a 3xx can never pass for a 200 (AGENTS.md: a redirect is never a pass). curl prints
# its own `000` on a transport failure, so the `|| true` only keeps `set -e` from aborting the run.
log "SPA asset delivery: precompressed siblings + immutable hashed bundle (#309)"
# hdr <dump-file> <name>: the value of that response header, lower-cased, CR stripped ("" when absent)
hdr() { tr -d '\r' < "$1" | tr 'A-Z' 'a-z' | awk -v h="$2:" 'index($0, h)==1 {sub(/^[^:]*:[ \t]*/, ""); v=$0} END{print v}'; }
# probe <url> <accept-encoding|-> <dump-prefix>: writes <prefix>.h / <prefix>.body, prints the status code
probe() {
  if [ "$2" = "-" ]; then
    curl -sS --max-redirs 0 -o "$3.body" -D "$3.h" -w '%{http_code}' "$1" || true
  else
    curl -sS --max-redirs 0 -o "$3.body" -D "$3.h" -w '%{http_code}' -H "Accept-Encoding: $2" "$1" || true
  fi
}

# discover the entry script from the SPA shell (identity fetch so the HTML is greppable as-is)
shell_code="$(probe "${BASE}/" - "$TMP/shell")"
asset_path="$(grep -o '<script[^>]*src="/assets/[^"]*"' "$TMP/shell.body" | head -1 | sed 's/.*src="\([^"]*\)".*/\1/' || true)"
if [ "$shell_code" = "200" ] && [ -n "$asset_path" ]; then
  pass "SPA shell served (200) and names its entry script (${asset_path})"
  ASSET="${BASE}${asset_path}"

  br_code="$(probe "$ASSET" 'gzip, deflate, br' "$TMP/asset_br")"
  [ "$br_code" = "200" ] && [ "$(hdr "$TMP/asset_br.h" content-encoding)" = "br" ] \
    && pass "entry script with br accepted -> 200 content-encoding: br" \
    || bad "entry script with br accepted: HTTP $br_code content-encoding='$(hdr "$TMP/asset_br.h" content-encoding)' (expected 200 + br)"

  gz_code="$(probe "$ASSET" 'gzip' "$TMP/asset_gz")"
  [ "$gz_code" = "200" ] && [ "$(hdr "$TMP/asset_gz.h" content-encoding)" = "gzip" ] \
    && pass "entry script with gzip accepted -> 200 content-encoding: gzip" \
    || bad "entry script with gzip accepted: HTTP $gz_code content-encoding='$(hdr "$TMP/asset_gz.h" content-encoding)' (expected 200 + gzip)"

  id_code="$(probe "$ASSET" - "$TMP/asset_id")"
  [ "$id_code" = "200" ] && [ -z "$(hdr "$TMP/asset_id.h" content-encoding)" ] \
    && pass "entry script with no Accept-Encoding -> 200 identity (no content-encoding)" \
    || bad "entry script with no Accept-Encoding: HTTP $id_code content-encoding='$(hdr "$TMP/asset_id.h" content-encoding)' (expected 200, none)"

  cc="$(hdr "$TMP/asset_br.h" cache-control)"
  [ "$cc" = "public, max-age=31536000, immutable" ] \
    && pass "entry script cache-control is exactly 'public, max-age=31536000, immutable'" \
    || bad "entry script cache-control='$cc' (expected exactly 'public, max-age=31536000, immutable')"

  vary="$(hdr "$TMP/asset_br.h" vary)"
  case "$vary" in
    *accept-encoding*) pass "entry script vary contains accept-encoding ('$vary')" ;;
    *) bad "entry script vary='$vary' does not contain accept-encoding" ;;
  esac

  [ -n "$(hdr "$TMP/asset_br.h" etag)" ] && pass "entry script carries an etag" || bad "entry script has no etag"
else
  bad "could not discover the entry script from GET / (HTTP $shell_code, asset='${asset_path}'); asset probes skipped"
fi

# Documents (#409): every route that renders the SPA — `/`, `/index.html` and a deep client-side route
# through the `*` fallback — is the injected shell (an encoded body would be a stale pre-injection sibling)
# under ONE no-store policy: a signed-in page must never be stored or bfcache-restored outside Chrome's safe
# no-store rules (authz/http-headers/client-static.ts DOCUMENT_CACHE_CONTROL), and never immutable — a
# deploy must not leave users on the old shell.
DOC_CC="no-cache, no-store, must-revalidate"
# doc_check <label> <path> <dump-prefix>: 200 text/html, exact document policy, identity body with window.CONFIG
doc_check() {
  local code cc ct
  code="$(probe "${BASE}$2" 'gzip, deflate, br' "$3")"
  cc="$(hdr "$3.h" cache-control)"
  ct="$(hdr "$3.h" content-type)"
  if [ "$code" != "200" ]; then
    bad "GET $2 ($1) -> HTTP $code (expected 200)"
    return
  fi
  case "$ct" in
    text/html*) pass "$1 -> 200 text/html" ;;
    *) bad "$1 content-type='$ct' (expected text/html)" ;;
  esac
  [ "$cc" = "$DOC_CC" ] \
    && pass "$1 cache-control is exactly '$DOC_CC'" \
    || bad "$1 cache-control='$cc' (expected exactly '$DOC_CC')"
  [ -z "$(hdr "$3.h" content-encoding)" ] && grep -q 'window.CONFIG=' "$3.body" \
    && pass "$1 is the injected shell (identity body carries window.CONFIG, no stale precompressed sibling)" \
    || bad "$1 content-encoding='$(hdr "$3.h" content-encoding)' / window.CONFIG present: $(grep -c 'window.CONFIG=' "$3.body" || true) (expected identity + injected)"
}
doc_check "/" "/" "$TMP/doc_root"
doc_check "/index.html" "/index.html" "$TMP/doc_index"
doc_check "a deep SPA route" "/s/smoke-space/p/smoke-page-abc123" "$TMP/doc_deep"
# The public share document (upstream ShareSeoController) sets no Cache-Control of its own; the fork's
# response-header hook gives any such HTML response the document policy (#715). An unknown share slug streams
# the injected index.html, so the same shell checks hold.
doc_check "a public share document" "/share/smoke/p/smoke-page-abc123" "$TMP/doc_share"

# A MISSING hashed asset (a stale chunk URL after a deploy) falls through to the shell and must carry the
# document policy, never immutable — or the browser caches HTML under a .js URL for a year.
miss_code="$(probe "${BASE}/assets/does-not-exist.js" 'gzip, deflate, br' "$TMP/missing")"
miss_cc="$(hdr "$TMP/missing.h" cache-control)"
# The `*` fallback answers 200 with the shell; any other status (an unreachable probe included) is a failure.
[ "$miss_code" = "200" ] \
  && pass "missing /assets/does-not-exist.js -> HTTP 200 (the shell fallback)" \
  || bad "missing /assets/does-not-exist.js -> HTTP $miss_code (expected 200, the shell fallback)"
case "$miss_cc" in
  *immutable*) bad "missing /assets/does-not-exist.js cache-control='$miss_cc' contains immutable" ;;
  "$DOC_CC") pass "missing /assets/does-not-exist.js -> HTTP $miss_code with the document policy (not immutable)" ;;
  *) bad "missing /assets/does-not-exist.js -> HTTP $miss_code cache-control='$miss_cc' (expected exactly '$DOC_CC')" ;;
esac

log "RESULT"
if [ "$fail" = "0" ]; then
  echo "  ALL CHECKS PASSED — the fork boots and enforces authorization standalone (AUTHZ_MODE=native)."
  exit 0
else
  echo "  ONE OR MORE CHECKS FAILED."
  exit 1
fi
