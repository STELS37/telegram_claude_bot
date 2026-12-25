#!/usr/bin/env bash
set -u -o pipefail

LOCK_DIR=/tmp/claude-oauth-sync.lock
BOT_ROOT=/a0/usr/projects/telegram_claude_bot
IMPORT=/usr/local/sbin/import-claude-code-oauth-to-omniroute.js
SYNC=/usr/local/sbin/sync-omniroute-claude-code-oauth.js
REPORT=/usr/local/sbin/claude-oauth-health-report.js
LONG_LIVED_LIMITS=/usr/local/sbin/claude-long-lived-limit-cache.js
NODE=/usr/bin/node

log_json() {
  printf '%s\n' "$1"
}

# A lock is stale if it is older than the TTL or its owner pid is gone. This
# reclaims locks left behind by a holder that was SIGKILLed (e.g. a job /stop).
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

seed_long_lived_limits() {
  case "${CLAUDE_ALLOW_ESTIMATED_LONG_LIVED_QUOTA:-}" in
    1|true|TRUE|yes|YES|on|ON) ;;
    *) return 0 ;;
  esac
  if [ -x "$NODE" ] && [ -f "$LONG_LIVED_LIMITS" ]; then
    "$NODE" "$LONG_LIVED_LIMITS" --quiet >/dev/null 2>&1 || true
  fi
}

if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  if lock_is_stale "$LOCK_DIR"; then
    rm -rf "$LOCK_DIR" 2>/dev/null || true
    if ! mkdir "$LOCK_DIR" 2>/dev/null; then
      log_json '{"ok":true,"skipped":true,"reason":"oauth lock busy"}'
      exit 0
    fi
  else
    log_json '{"ok":true,"skipped":true,"reason":"oauth lock busy"}'
    exit 0
  fi
fi
echo "$$" > "$LOCK_DIR/owner.pid" 2>/dev/null || true
trap 'rm -rf "$LOCK_DIR" 2>/dev/null || true' EXIT

# Token recovery from finished/crashed bot runs is handled by the sync script's
# recoverBotRunCredentials() (deduped, one import per account). The old bash loop
# here spawned an import for every one of 200+ run files and tripled the work that
# sync already does — removed to keep the lock hold short. claude-runner also imports
# on each job close, so recovery is well covered.

seed_long_lived_limits

if [ -x "$NODE" ] && [ -f "$REPORT" ]; then
  "$NODE" "$REPORT" || true
fi

# Do not consume rotating OAuth refresh tokens while Claude Code is running.
if pgrep -af '/usr/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe|/a0/usr/projects/telegram_claude_bot/claude-runner.js' >/dev/null 2>&1; then
  log_json '{"ok":true,"refreshSkipped":true,"reason":"active Claude Code job"}'
  exit 0
fi

if [ -x "$NODE" ] && [ -f "$SYNC" ]; then
  sync_out=$("$NODE" "$SYNC" --quiet 2>&1)
  rc=$?
  if [ -n "$sync_out" ]; then
    printf '%s\n' "$sync_out"
  fi
  if [ $rc -ne 0 ]; then
    if printf '%s' "$sync_out" | grep -q 'No quota-eligible OmniRoute Claude connection'; then
      log_json '{"ok":true,"noEligibleRoute":true,"reason":"no Claude account has fresh real quota above reserves"}'
      exit 0
    fi
    log_json "{\"ok\":false,\"syncExitCode\":$rc}"
    exit $rc
  fi
fi

seed_long_lived_limits

if [ -x "$NODE" ] && [ -f "$REPORT" ]; then
  "$NODE" "$REPORT" || true
fi
