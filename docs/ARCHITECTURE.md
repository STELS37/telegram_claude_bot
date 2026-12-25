# telegram_claude_bot — Architecture

A fleet of Telegram bots where each user message spawns an isolated **Claude Code** (`claude.exe`)
session that has full server access and streams its thinking back to Telegram. Auth for those sessions
comes from a pooled set of Claude OAuth accounts managed by OmniRoute (see `OMNIROUTE-CLAUDE-INTEGRATION.md`).

## Fleet (instances)

| Instance | systemd service | config | id |
|---|---|---|---|
| base | `claude-telegram-bot.service` | `config-linux.json` | `linux` |
| parallel | `claude-telegram-bot-parallel.service` | `config-linux-parallel.json` | `linux2` |
| parallel-3 | `claude-telegram-bot-parallel-3.service` | `config-linux-parallel-3.json` | `linux3` |
| parallel-4 | `claude-telegram-bot-parallel-4.service` | `config-linux-parallel-4.json` | `linux4` |
| parallel-5 | `claude-telegram-bot-parallel-5.service` | `config-linux-parallel-5.json` | `linux5` |

Each service runs `node bot.js <config>.json`. Per-instance runtime state lives in JSON files suffixed by
id: `current-jobs-<id>.json`, `message-queue-<id>.json`, `sessions-<id>.json`, `pending-choices-<id>.json`.
Healthcheck timers (`*-healthcheck.timer`) watch liveness.

## Key files

- `bot.js` — the long-running service: Telegram polling, queue, job orchestration, message rendering,
  `[[ASK:…]]` choice buttons, `[[SEND_FILE:…]]` file sends. **Config is read once at startup** (`const config`).
- `claude-runner.js` — the per-job launcher (spawned fresh per message; **re-reads the config each time**).
  Sets up the isolated home, injects the leased Claude OAuth token, creates the route lease, and spawns Claude.
- `config-linux*.json` — per-instance config (telegram token, model, paths, workdir, access).
- `systemd/` — unit + healthcheck templates (mirror of the installed units).
- `runs-<id>/<job>/home/` — per-job isolated `$HOME` (ephemeral). Holds `.claude/` (creds, settings,
  `.omniroute-sync.json`).

## Message → Claude launch flow

1. `bot.js` receives a Telegram message → enqueues a job, writes `jobs/<id>.json` + `state/<id>.json`.
2. **Preferred:** `startRunnerWithSystemd(jobId, dir)` →
   `systemd-run --unit=… node claude-runner.js <dir> <configPath>` (transient scope, `Restart=no`).
   Fallback: `spawn(node, [claude-runner.js, dir, configPath], {detached})`.
3. `claude-runner.js`:
   - `loadConfig()` re-reads `<configPath>` (so config edits take effect on the NEXT job, no bot restart).
   - With `isolateClaudeHome:true`: creates `runs-<id>/<job>/home/.claude`, runs the OmniRoute OAuth sync
     (picks a Claude account, writes the token), copies `.credentials.json` / `settings.json` /
     `.omniroute-sync.json`, links `projects/`, creates a **route lease**
     (`/run/omniroute-claude-route-leases/<connId>.<pid>.<job>.json`).
   - Builds `childEnv` (deletes `ANTHROPIC_API_KEY`/`ANTHROPIC_BASE_URL`, sets `CLAUDE_CODE_OAUTH_TOKEN`,
     `CLAUDE_CODE_EFFORT_LEVEL=max`, `HOME=<isolated home>`).
   - `spawn(claudePath, args, {env: childEnv})` where `claudePath = config.claudeOfficialPath`.
4. The conversation streams as JSON events on the child's stdout; `claude-runner` parses and relays them.

> The currently-running process tree of a live session is:
> `systemd(1) → node(claude-runner.js) → claude.exe → bash(tool calls)`.
> The route-lease file is named with the claude-runner PID, which ties a session to its leased account.

### Two launch paths — only one is live for conversations
- **claude-runner path** (above): `config.claudeOfficialPath`, isolated home, per-account OAuth. This is
  what real conversations use (confirmed by isolated homes + active leases).
- **`callClaudeStream` path** (`bot.js`): `spawn(config.claudePath, …)` with `HOME=config.home` (no
  isolation). `config.claudePath = /usr/bin/claude` (an ELF launcher). Not used for live conversations.

## Model

All 5 configs set `"claudeModel": "claude-opus-4-8[1m]"` (Opus 4.8, 1M-context variant). Passed as
`--model` by both launchers. Overridable per-process via `CLAUDE_MODEL` env (no such override is set on the
units, so the config value is effective). To change the model fleet-wide, edit `claudeModel` in the configs
— the claude-runner path picks it up on the next job; `callClaudeStream`/`bot.js` would need a service restart.

## Paths in the configs (linux2 example)

```
claudePath:         /usr/bin/claude                              (callClaudeStream path)
claudeOfficialPath: /usr/local/sbin/claude-egress-wrap.js        (claude-runner path; wraps claude.exe
                                                                  for per-account IPv6 egress — see below)
workdir:            /root
home:               /root
isolateClaudeHome:  true
```
`claudeOfficialPath` used to point straight at `…/claude-code/bin/claude.exe`; it now points at the egress
wrapper. See `OMNIROUTE-CLAUDE-INTEGRATION.md` §"Per-account IPv6 egress".
