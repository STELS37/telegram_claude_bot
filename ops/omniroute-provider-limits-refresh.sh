#!/usr/bin/env bash
set -euo pipefail

OMNIROUTE_DIR="${OMNIROUTE_DIR:-/a0/usr/projects/omniroute}"
URL="${OMNIROUTE_LIMITS_URL:-http://127.0.0.1:20128/api/usage/provider-limits}"
LOGIN_URL="${OMNIROUTE_LOGIN_URL:-http://127.0.0.1:20128/api/auth/login}"
TIMEOUT="${OMNIROUTE_LIMITS_TIMEOUT:-90}"

log() { logger -t omniroute-provider-limits-refresh -- "$*"; echo "$*"; }

lock_is_stale() {
  local d="$1"
  [ -d "$d" ] || return 1
  local mt now age
  mt=$(stat -c %Y "$d" 2>/dev/null || echo 0)
  now=$(date +%s)
  age=$(( now - mt ))
  [ "$age" -gt 300 ] && return 0
  local pid
  pid=$(cat "$d/owner.pid" 2>/dev/null || true)
  if [ -z "$pid" ]; then
    [ "$age" -gt 30 ] && return 0 || return 1
  fi
  if kill -0 "$pid" 2>/dev/null; then return 1; else return 0; fi
}

if ! command -v curl >/dev/null 2>&1; then
  log "ERROR: curl not found"
  exit 1
fi
if [ ! -d "$OMNIROUTE_DIR" ]; then
  log "ERROR: OmniRoute dir not found: $OMNIROUTE_DIR"
  exit 1
fi

# OmniRoute 3.8.7 broke CLI-token auth for /api/usage/* (the token requires the
# request URL hostname to be localhost, but the server binds HOSTNAME=0.0.0.0).
# Authenticate with the management session instead: log in with INITIAL_PASSWORD
# from the OmniRoute .env to obtain the auth_token cookie.
LOGIN_BODY_JSON=$(node -e 'const fs=require("fs");const m=/^INITIAL_PASSWORD=(.*)$/m.exec(fs.readFileSync(process.argv[1],"utf8"));let v=m?m[1].trim():"";if(v.length>1){const q=v.charCodeAt(0);if((q===34||q===39)&&v.charCodeAt(v.length-1)===q)v=v.slice(1,-1);}if(!v)process.exit(3);process.stdout.write(JSON.stringify({password:v}));' "$OMNIROUTE_DIR/.env") || { log "ERROR: INITIAL_PASSWORD not found in $OMNIROUTE_DIR/.env"; exit 1; }

TMP=$(mktemp)
COOKIE=$(mktemp); chmod 600 "$COOKIE" 2>/dev/null || true
LOGIN_BODY=$(mktemp); chmod 600 "$LOGIN_BODY" 2>/dev/null || true
printf '%s' "$LOGIN_BODY_JSON" > "$LOGIN_BODY"
LOCK_DIR=/tmp/claude-oauth-sync.lock
LOCK_HELD=0
cleanup() {
  rm -f "$TMP" "$COOKIE" "$LOGIN_BODY"
  if [ "$LOCK_HELD" = "1" ]; then rm -rf "$LOCK_DIR" 2>/dev/null || true; fi
}
trap cleanup EXIT

acquire_lock() {
  if mkdir "$LOCK_DIR" 2>/dev/null; then return 0; fi
  if lock_is_stale "$LOCK_DIR"; then
    rm -rf "$LOCK_DIR" 2>/dev/null || true
    mkdir "$LOCK_DIR" 2>/dev/null && return 0
  fi
  return 1
}

# Keep Claude OAuth tokens fresh before OmniRoute reads provider limits; same lock
# as the steward so two refreshers never rotate one refresh_token in parallel.
if [ -x /usr/bin/node ] && [ -f /usr/local/sbin/sync-omniroute-claude-code-oauth.js ]; then
  if acquire_lock; then
    LOCK_HELD=1
    echo "$$" > "$LOCK_DIR/owner.pid" 2>/dev/null || true
    CLAUDE_SYNC_SKIP_PROVIDER_LIMITS_REFRESH=1 /usr/bin/node /usr/local/sbin/sync-omniroute-claude-code-oauth.js --refresh-all --quiet --skip-provider-limits >/dev/null 2>&1 || true
    rm -rf "$LOCK_DIR" 2>/dev/null || true
    LOCK_HELD=0
  else
    log "skip token refresh: claude-oauth-sync lock busy"
  fi
fi

# Management login -> auth_token cookie, then refresh provider limits with it.
LOGIN_CODE=$(curl -sS --max-time 15 -c "$COOKIE" -o /dev/null -w '%{http_code}' -X POST -H "Content-Type: application/json" --data-binary @"$LOGIN_BODY" "$LOGIN_URL" || true)
rm -f "$LOGIN_BODY"
if [ "$LOGIN_CODE" != "200" ]; then
  log "ERROR: management login failed http=$LOGIN_CODE"
  exit 1
fi

HTTP_CODE=$(curl -sS --max-time "$TIMEOUT" -o "$TMP" -w '%{http_code}' -X POST -b "$COOKIE" "$URL" || true)
if [ "$HTTP_CODE" != "200" ]; then
  BODY=$(head -c 500 "$TMP" | tr '\n' ' ')
  log "ERROR: refresh failed http=$HTTP_CODE body=$BODY"
  exit 1
fi

SUMMARY=$(node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{try{const j=JSON.parse(s);const count=j.caches?Object.keys(j.caches).length:0;const failed=j.failed??0;const succeeded=j.succeeded??0;const total=j.total??count;const errors=j.errors?Object.keys(j.errors).length:0;console.log("ok total="+total+" succeeded="+succeeded+" failed="+failed+" caches="+count+" errors="+errors);}catch(e){console.log("ok unparsed");}});' < "$TMP" 2>/dev/null || echo "ok")
log "$SUMMARY"
