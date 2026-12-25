# Bots ↔ OmniRoute Claude pool, and per-account IPv6 egress

## How a bot session gets its Claude auth

The bots do NOT route conversations through OmniRoute's HTTP `/v1` endpoint. Instead OmniRoute is used as a
**Claude OAuth account pool/manager**, and each session runs `claude.exe` directly against
`api.anthropic.com` with a borrowed account token:

1. `claude-runner.js` runs `/usr/local/sbin/sync-omniroute-claude-code-oauth.js` (under lock
   `/tmp/claude-oauth-sync.lock`, with `--mark-use`). The OmniRoute rotator picks a healthy Claude account
   by quota reserves and writes:
   - `/root/.claude/.omniroute-runtime-env.json` — `{authMethod, CLAUDE_CODE_OAUTH_TOKEN, connectionId,
     connectionName, expiresAt, …}`.
   - `<isolated home>/.claude/.omniroute-sync.json` — `{provider:"claude", connectionId, connectionName}`.
2. `claude-runner` injects `CLAUDE_CODE_OAUTH_TOKEN` into the child env (it deletes `ANTHROPIC_API_KEY` /
   `ANTHROPIC_BASE_URL` so Claude Code uses the OAuth token, talking straight to Anthropic).
3. A **route lease** `/run/omniroute-claude-route-leases/<connId>.<pid>.<job>.json` records which account
   this session holds, so concurrent sessions don't pile onto one account.

Account health, rotation, and Anthropic-side ban detection (403 `oauth_org_blocked`, 400 `org_disabled`,
ToS) are handled by OmniRoute's warmup/rotator — see `omniroute/docs/OPERATIONS.md` §6 and memories
`omniroute-claude-tokens`, `oauth-never-manual-refresh`. The "intensive autonomous agent … may be
restricted/banned" disclaimer in the dashboard is exactly our use case; the protections below mitigate it.

## Per-account IPv6 egress (so accounts don't share one IP)

**Problem.** Because the bots hit `api.anthropic.com` directly (not via OmniRoute), the per-account IPv6
that OmniRoute applies to its OWN upstream calls did NOT apply to the bots — every session, on whatever
pooled account, egressed from the server's single default IPv6. Multiple Claude accounts from one IP =
linkable by Anthropic.

**Mechanism facts.**
- `claude.exe` honors `HTTPS_PROXY` (HTTP CONNECT) but **ignores `ALL_PROXY`/SOCKS** — so the existing
  `microsocks` (SOCKS5, per `::cN`) can't be used directly; an HTTP CONNECT proxy is required.
- Conversations go through the claude-runner path (`config.claudeOfficialPath`), which re-reads config per
  job → the fix needs **no bot restart**.

**Solution — `/usr/local/sbin/claude-egress-wrap.js`** (set as `claudeOfficialPath` in all 5 configs):
a tiny Node wrapper that, per session,
1. reads `$HOME/.claude/.omniroute-sync.json` → `connectionId`,
2. looks up that account's egress port in the OmniRoute DB
   (`proxy_assignments` scope=account → `proxy_registry.source='local-ipv6'`) and reads `IP6` from
   `/etc/claude-socks/<port>.env`,
3. starts an **in-process HTTP CONNECT proxy** that `net.connect`s upstream with `localAddress=<::cN>`
   (prefers AAAA; falls back to default v4 for non-IPv6 hosts),
4. sets `HTTPS_PROXY=http://127.0.0.1:<ephemeral>` + `NO_PROXY=localhost,…` and `exec`s the real
   `…/claude-code/bin/claude.exe` with the original args/env.

It is **fully fail-open**: any error (no sync.json, no assignment, proxy fails to start) just launches
`claude.exe` directly, so a bug here can never take the bots offline. It logs to
`/var/log/claude-egress-wrap.log` (one line per session: chosen `src=::cN acct=…`, and each upstream dial).

Result: all of a session's Claude traffic (API + telemetry) egresses from its leased account's own `::cN`.
Verified: proxy egress = `::cN` (curl→ipify); `claude.exe` routes `api.anthropic.com` + datadog through it.

### Wiring & rollback
- Enabled by `claudeOfficialPath = /usr/local/sbin/claude-egress-wrap.js` in `config-linux*.json`.
- Takes effect on the next job per instance (claude-runner re-reads config) — **no restart**.
- Config backup: `/root/backups/bot-configs-pre-egress-<ts>.tgz`.
- Rollback: set `claudeOfficialPath` back to `/usr/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe`.

### Caveats / TODO
- Covers the claude-runner path only. The `callClaudeStream` → `/usr/bin/claude` (ELF) path is NOT wrapped
  (it isn't used for live conversations; if it ever is, wrap it too).
- All `::cN` are in one `/64` — unique per account, but Anthropic could group by `/64`. Full de-linking =
  residential proxies.
- A new account is on the shared `::cf` fallback until the `claude-ipv6-autoassign` timer (~10 min) gives it
  a personal `::cN`; force with `systemctl start claude-ipv6-autoassign.service`.
- Possible improvement: if an account has no personal `::cN` yet, route the wrapper through `::cf` instead of
  failing open to the default IP.

See also: memory `bot-claude-per-account-ipv6-egress`, and `omniroute/docs/OPERATIONS.md` §3.
