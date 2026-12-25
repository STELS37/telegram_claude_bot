#!/usr/bin/env node
'use strict';

// Probe idle Claude OAuth accounts. Two jobs in one pass, because a single probe
// gives both signals:
//   1) LIVENESS — a real account that Anthropic has revoked answers 401. Without a
//      proactive probe such a "silent corpse" keeps showing as active in OmniRoute
//      until something happens to route to it. We probe, and if access is 401 and a
//      refresh also fails with invalid_grant, we mark it dead (is_active=0/expired)
//      so the dashboard reflects reality.
//   2) FRESHNESS — Anthropic returns rate-limit headers only on real requests; an
//      idle account's quota snapshot goes stale and the rotator drops it
//      (requireRealQuota + freshQuotaMaxAgeMinutes). The probe refreshes the snapshot.
//
// Safety contract (learned the hard way: never split refresh from save):
//   - A bare access probe never touches the refresh_token — it is always safe.
//   - Any OAuth refresh is followed by an immediate atomic UPDATE in the same
//     transaction. We never hold a fresh refresh_token outside the DB.
//   - Same lock as the steward/runner; same stale-detection protocol.
//   - Skip while Claude Code jobs are running (they refresh on their own).
//   - Skip accounts currently leased by a live route (live traffic checks them).
//   - Skip accounts whose snapshot is still fresh (no busywork).
//   - 429 (rate-limited) is alive, not dead — never mark it.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const PROJECT = '/a0/usr/projects/omniroute';
const DB_PATH = '/var/lib/omniroute/storage.sqlite';
const LOCK_DIR = '/tmp/claude-oauth-sync.lock';
const ROUTE_LEASE_DIR = process.env.CLAUDE_ROUTE_LEASE_DIR || '/run/omniroute-claude-route-leases';

const LOCK_TTL_MS = 5 * 60 * 1000;
const STALE_QUOTA_THRESHOLD_MS = 10 * 60 * 1000;     // probe idle accounts staler than ~one timer cycle (12min); tightened to shrink the post-5h-reset "estimate" window so good accounts re-enter rotation faster
const REFRESH_BEFORE_MS = 2 * 60 * 60 * 1000;        // refresh access only when this near expiry
const MAX_WARMUPS_PER_RUN = 10;                      // cover the whole pool; still bounded
const PROBE_MODEL = 'claude-haiku-4-5';
const PROBE_TIMEOUT_MS = 30 * 1000;

const QUIET = process.argv.includes('--quiet');
const DRY = process.argv.includes('--dry-run');

function log(obj) { if (!QUIET) console.log(JSON.stringify(obj)); }

// ---------- lock (same protocol as steward / claude-runner withFileLock) ----------
function lockIsStale() {
  let st;
  try { st = fs.statSync(LOCK_DIR); } catch { return false; }
  const ageMs = Date.now() - st.mtimeMs;
  if (ageMs > LOCK_TTL_MS) return true;
  let pidRaw = '';
  try { pidRaw = fs.readFileSync(path.join(LOCK_DIR, 'owner.pid'), 'utf8').trim(); } catch {}
  if (!pidRaw) return ageMs > 30 * 1000;
  const pid = parseInt(pidRaw, 10);
  if (!Number.isInteger(pid) || pid <= 0) return ageMs > 30 * 1000;
  try { process.kill(pid, 0); return false; }
  catch (e) { return e.code === 'ESRCH'; }
}
function acquireLock() {
  const tryMk = () => {
    try {
      fs.mkdirSync(LOCK_DIR, { mode: 0o700 });
      try { fs.writeFileSync(path.join(LOCK_DIR, 'owner.pid'), String(process.pid)); } catch {}
      return true;
    } catch { return false; }
  };
  if (tryMk()) return true;
  if (lockIsStale()) {
    try { fs.rmSync(LOCK_DIR, { recursive: true, force: true }); } catch {}
    return tryMk();
  }
  return false;
}
function releaseLock() {
  try { fs.rmSync(LOCK_DIR, { recursive: true, force: true }); } catch {}
}

// ---------- env + encryption ----------
function parseEnv(p) {
  const out = {};
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}
const env = parseEnv(path.join(PROJECT, '.env'));
if (!env.STORAGE_ENCRYPTION_KEY) throw new Error('STORAGE_ENCRYPTION_KEY missing in OmniRoute .env');
const KEY = crypto.scryptSync(env.STORAGE_ENCRYPTION_KEY, 'omniroute-field-encryption-v1', 32);
const PREFIX = 'enc:v1:';
function decrypt(value) {
  if (!value || !String(value).startsWith(PREFIX)) return value;
  const [ivHex, encHex, tagHex] = String(value).slice(PREFIX.length).split(':');
  const d = crypto.createDecipheriv('aes-256-gcm', KEY, Buffer.from(ivHex, 'hex'));
  d.setAuthTag(Buffer.from(tagHex, 'hex'));
  let out = d.update(encHex, 'hex', 'utf8');
  out += d.final('utf8');
  return out;
}
function encrypt(value) {
  if (!value) return value;
  if (String(value).startsWith(PREFIX)) return value;
  const iv = crypto.randomBytes(16);
  const c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  let e = c.update(String(value), 'utf8', 'hex');
  e += c.final('hex');
  return PREFIX + iv.toString('hex') + ':' + e + ':' + c.getAuthTag().toString('hex');
}

// ---------- DB ----------
const Database = require(path.join(PROJECT, 'node_modules/better-sqlite3'));
const db = new Database(DB_PATH);

// ---------- guards ----------
function claudeCodeJobsActive() {
  try {
    const r = spawnSync('pgrep', ['-af', '/usr/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe|/a0/usr/projects/telegram_claude_bot/claude-runner.js'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    });
    return r.status === 0 && Boolean((r.stdout || '').toString('utf8').trim());
  } catch { return false; }
}
function liveLeases() {
  const ids = new Set();
  let entries = [];
  try { entries = fs.readdirSync(ROUTE_LEASE_DIR, { withFileTypes: true }); } catch { return ids; }
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith('.json')) continue;
    let lease = null;
    try { lease = JSON.parse(fs.readFileSync(path.join(ROUTE_LEASE_DIR, e.name), 'utf8')); } catch { continue; }
    if (!lease || lease.provider !== 'claude' || !lease.connectionId) continue;
    const pid = Number(lease.ownerPid);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    try { process.kill(pid, 0); ids.add(lease.connectionId); } catch {}
  }
  return ids;
}

// ---------- find sleepers ----------
function findStaleAccounts() {
  const rows = db.prepare(`
    SELECT pc.id, pc.name, pc.access_token, pc.refresh_token, pc.expires_at, pc.expires_in, pc.scope, pc.error_code, pc.is_active,
           COALESCE(
             (SELECT MAX(created_at) FROM quota_snapshots qs
                WHERE qs.connection_id = pc.id AND qs.window_key = 'session (5h)'),
             '1970-01-01'
           ) AS last_snap
      FROM provider_connections pc
     WHERE pc.provider = 'claude'
       AND (
         (pc.is_active = 1
          AND COALESCE(pc.error_code, '') NOT IN ('invalid_grant', 'invalid_auth_credentials')
          AND COALESCE(pc.test_status, '') != 'expired')
         OR COALESCE(pc.error_code, '') = 'tos_pending'
         OR COALESCE(pc.error_code, '') = 'oauth_org_blocked'
         OR COALESCE(pc.error_code, '') = 'org_disabled'
         -- "limbo": deactivated with NO fatal error but a live refresh token (e.g. a
         -- manual/app disable that cleared the access token). Recoverable — re-probe so
         -- the refresh below revives it instead of letting it silently rot.
         OR (pc.is_active != 1 AND COALESCE(pc.error_code, '') = '' AND COALESCE(pc.refresh_token, '') != '' AND COALESCE(pc.test_status, '') != 'expired')
       )
  `).all();
  const now = Date.now();
  return rows
    .map(r => ({ ...r, ageMs: now - new Date(r.last_snap).getTime() }))
    // Inactive candidates (blocked tos/org or "limbo") are always re-probed — they need
    // a refresh+200 to revive; active accounts only if their snapshot has gone stale.
    .filter(r => r.is_active !== 1 || r.error_code === 'tos_pending' || r.error_code === 'oauth_org_blocked' || r.error_code === 'org_disabled' || r.ageMs > STALE_QUOTA_THRESHOLD_MS)
    .sort((a, b) => b.ageMs - a.ageMs);
}

// ---------- atomic refresh: never separate the network call from the DB UPDATE ----------
function markInvalidGrant(id) {
  const now = new Date().toISOString();
  db.prepare(
    `UPDATE provider_connections
        SET is_active = 0,
            test_status = 'expired',
            error_code = 'invalid_grant',
            last_error = ?,
            last_error_at = ?,
            last_error_type = 'invalid_grant',
            last_error_source = 'oauth',
            priority = CASE WHEN priority < 99 THEN 99 ELSE priority END,
            updated_at = ?
      WHERE id = ? AND provider = 'claude'`
  ).run('OAuth refresh failed: invalid_grant', now, now, id);
}

// 400 with "Consumer Terms / Privacy Policy" means the human owning the account
// must accept new ToS in claude.ai before the API will work again. Deactivate so
// rotate stops picking it; a later probe that succeeds (after acceptance) clears it.
function markTosPending(id) {
  const now = new Date().toISOString();
  db.prepare(
    `UPDATE provider_connections
        SET is_active = 0,
            test_status = 'tos_pending',
            error_code = 'tos_pending',
            last_error = ?,
            last_error_at = ?,
            last_error_type = 'tos_pending',
            last_error_source = 'probe',
            priority = CASE WHEN priority < 99 THEN 99 ELSE priority END,
            updated_at = ?
      WHERE id = ? AND provider = 'claude'`
  ).run('API 400: Consumer Terms/Privacy Policy acceptance required at claude.ai', now, now, id);
}

// User accepted the new ToS in the browser → next probe returns 200 → revive.
function clearTosPending(id) {
  const now = new Date().toISOString();
  db.prepare(
    `UPDATE provider_connections
        SET is_active = 1,
            test_status = 'active',
            error_code = NULL,
            last_error = NULL,
            last_error_at = NULL,
            last_error_type = NULL,
            last_error_source = NULL,
            updated_at = ?
      WHERE id = ? AND provider = 'claude' AND error_code = 'tos_pending'`
  ).run(now, id);
}

// 403 "OAuth authentication is currently not allowed for this organization" — the
// token is alive (refresh works) but Anthropic disabled OAuth API access for this
// account's org. It can't serve traffic or refresh limits, so deactivate it (rotate
// stops picking it) with a distinct code; a later 200 probe revives it.
function markOrgBlocked(id) {
  const now = new Date().toISOString();
  db.prepare(
    `UPDATE provider_connections
        SET is_active = 0,
            test_status = 'oauth_org_blocked',
            error_code = 'oauth_org_blocked',
            last_error = ?,
            last_error_at = ?,
            last_error_type = 'oauth_org_blocked',
            last_error_source = 'probe',
            priority = CASE WHEN priority < 99 THEN 99 ELSE priority END,
            updated_at = ?
      WHERE id = ? AND provider = 'claude'`
  ).run('API 403: OAuth authentication is currently not allowed for this organization', now, now, id);
}

// Anthropic re-enabled OAuth for the org → next probe returns 200 → revive.
function clearOrgBlocked(id) {
  const now = new Date().toISOString();
  db.prepare(
    `UPDATE provider_connections
        SET is_active = 1,
            test_status = 'active',
            error_code = NULL,
            last_error = NULL,
            last_error_at = NULL,
            last_error_type = NULL,
            last_error_source = NULL,
            updated_at = ?
      WHERE id = ? AND provider = 'claude' AND error_code = 'oauth_org_blocked'`
  ).run(now, id);
}

// 400 "This organization has been disabled" — Anthropic disabled/suspended the
// account's org (usually a ban). Token may still refresh, but every API call 400s.
// Deactivate so rotate stops routing to it; a later 200 probe revives it.
function markOrgDisabled(id) {
  const now = new Date().toISOString();
  db.prepare(
    `UPDATE provider_connections
        SET is_active = 0,
            test_status = 'org_disabled',
            error_code = 'org_disabled',
            last_error = ?,
            last_error_at = ?,
            last_error_type = 'org_disabled',
            last_error_source = 'probe',
            priority = CASE WHEN priority < 99 THEN 99 ELSE priority END,
            updated_at = ?
      WHERE id = ? AND provider = 'claude'`
  ).run('API 400: This organization has been disabled', now, now, id);
}

function clearOrgDisabled(id) {
  const now = new Date().toISOString();
  db.prepare(
    `UPDATE provider_connections
        SET is_active = 1,
            test_status = 'active',
            error_code = NULL,
            last_error = NULL,
            last_error_at = NULL,
            last_error_type = NULL,
            last_error_source = NULL,
            updated_at = ?
      WHERE id = ? AND provider = 'claude' AND error_code = 'org_disabled'`
  ).run(now, id);
}

async function refreshAndPersist(row, opts = {}) {
  const refreshToken = decrypt(row.refresh_token);
  if (!refreshToken) return { refreshed: false, reason: 'no refresh token' };
  const params = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: env.CLAUDE_OAUTH_CLIENT_ID || '9d1c250a-e61b-44d9-88ed-5944d1962f5e',
  });
  let resp, text;
  try {
    resp = await fetch('https://console.anthropic.com/v1/oauth/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        'anthropic-beta': 'oauth-2025-04-20',
      },
      body: params.toString(),
    });
    text = await resp.text();
  } catch (e) {
    return { refreshed: false, error: 'network: ' + String(e && e.message || e) };
  }
  if (!resp.ok) {
    if (/invalid_grant/i.test(text)) markInvalidGrant(row.id);
    return { refreshed: false, error: `refresh ${resp.status}` };
  }
  let json;
  try { json = JSON.parse(text); } catch { return { refreshed: false, error: 'refresh response not JSON' }; }
  const expiresIn = Number(json.expires_in || 28800);
  const expiresAtMs = Date.now() + expiresIn * 1000;
  const newAccess = json.access_token;
  const newRefresh = json.refresh_token || refreshToken;
  const scope = json.scope || row.scope || '';
  // ATOMIC: persist before the function returns. No await between getting tokens
  // and writing them — this is what killed bob earlier.
  // keepInactive: refresh ONLY the token columns and preserve is_active/error_code.
  // Used for known-blocked accounts (org_disabled/oauth_org_blocked/tos_pending) so
  // their token stays fresh and probe-able for revival WITHOUT re-entering rotation.
  if (opts.keepInactive) {
    db.prepare(
      `UPDATE provider_connections
          SET access_token = ?, refresh_token = ?, expires_at = ?, token_expires_at = ?, expires_in = ?, scope = ?, updated_at = ?
        WHERE id = ? AND provider = 'claude'`
    ).run(
      encrypt(newAccess), encrypt(newRefresh),
      new Date(expiresAtMs).toISOString(), new Date(expiresAtMs).toISOString(),
      expiresIn, scope, new Date().toISOString(), row.id
    );
  } else {
    db.prepare(
      `UPDATE provider_connections
          SET access_token = ?, refresh_token = ?, expires_at = ?, token_expires_at = ?, expires_in = ?, scope = ?,
              test_status = 'active', error_code = NULL, last_error = NULL, last_error_at = NULL,
              last_error_type = NULL, last_error_source = NULL, rate_limited_until = NULL, is_active = 1, updated_at = ?
        WHERE id = ? AND provider = 'claude'`
    ).run(
      encrypt(newAccess), encrypt(newRefresh),
      new Date(expiresAtMs).toISOString(), new Date(expiresAtMs).toISOString(),
      expiresIn, scope, new Date().toISOString(), row.id
    );
  }
  return { refreshed: true, access: newAccess, expiresAtMs };
}

// ---------- probe + snapshot insert ----------
async function probeAndSnapshot(row, accessToken) {
  let resp;
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), PROBE_TIMEOUT_MS);
    try {
      resp = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        signal: ctl.signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + accessToken,
          'anthropic-version': '2023-06-01',
          'anthropic-beta': 'oauth-2025-04-20',
          'user-agent': 'omniroute-warmup/1.0',
        },
        body: JSON.stringify({
          model: PROBE_MODEL,
          max_tokens: 1,
          system: "You are Claude Code, Anthropic's official CLI for Claude.",
          messages: [{ role: 'user', content: '.' }],
        }),
      });
    } finally { clearTimeout(t); }
  } catch (e) {
    return { probed: false, error: 'network: ' + String(e && e.message || e) };
  }
  if (resp.status === 401) return { probed: false, error: '401 auth', authFailed: true };
  if (resp.status === 400) {
    const body = await resp.text();
    if (/Consumer Terms|Privacy Policy|accept them in claude\.ai/i.test(body)) {
      return { probed: false, error: '400 ToS-acceptance required', tosBlocked: true };
    }
    if (/organization has been disabled/i.test(body)) {
      return { probed: false, error: '400 organization disabled', orgDisabled: true };
    }
    return { probed: false, error: `HTTP 400: ${body.slice(0, 120)}` };
  }
  if (resp.status === 403) {
    const body = await resp.text();
    if (/not allowed for this organization|OAuth authentication is currently not allowed/i.test(body)) {
      return { probed: false, error: '403 OAuth disabled for org', orgBlocked: true };
    }
    return { probed: false, error: `HTTP 403: ${body.slice(0, 120)}` };
  }
  if (!resp.ok) {
    const body = await resp.text();
    return { probed: false, error: `HTTP ${resp.status}: ${body.slice(0, 120)}` };
  }
  await resp.text(); // drain body so the response is fully consumed
  const hdrs = {};
  for (const [k, v] of resp.headers.entries()) {
    if (/anthropic-ratelimit-unified/i.test(k)) hdrs[k.toLowerCase()] = v;
  }
  function buildWindow(prefix, windowKey, durationMs) {
    const utilRaw = hdrs[`anthropic-ratelimit-unified-${prefix}-utilization`];
    const resetRaw = hdrs[`anthropic-ratelimit-unified-${prefix}-reset`];
    const status = hdrs[`anthropic-ratelimit-unified-${prefix}-status`];
    if (utilRaw == null) return null;
    const util = parseFloat(utilRaw);
    if (!Number.isFinite(util)) return null;
    const used = Math.max(0, Math.min(100, Math.round(util * 100)));
    const remaining = 100 - used;
    const resetSec = parseInt(resetRaw, 10);
    const resetISO = Number.isFinite(resetSec) ? new Date(resetSec * 1000).toISOString() : null;
    const exhausted = status === 'exhausted' || remaining <= 0 ? 1 : 0;
    return { windowKey, remaining, exhausted, resetISO, durationMs };
  }
  const snapshots = [
    buildWindow('5h', 'session (5h)', 5 * 60 * 60 * 1000),
    buildWindow('7d', 'weekly (7d)', 7 * 24 * 60 * 60 * 1000),
  ].filter(Boolean);
  if (DRY) return { probed: true, dryRun: true, snapshots };
  const ins = db.prepare(
    `INSERT INTO quota_snapshots
       (provider, connection_id, window_key, remaining_percentage, is_exhausted, next_reset_at, window_duration_ms, raw_data, created_at)
     VALUES ('claude', ?, ?, ?, ?, ?, ?, NULL, datetime('now'))`
  );
  const tx = db.transaction((rows) => { for (const s of rows) ins.run(row.id, s.windowKey, s.remaining, s.exhausted, s.resetISO, s.durationMs); });
  tx(snapshots);
  return { probed: true, snapshots };
}

// ---------- main ----------
(async () => {
  if (!acquireLock()) { log({ ok: true, skipped: true, reason: 'lock busy' }); return; }
  try {
    // A bare access probe is always safe, so liveness checking runs even during
    // jobs. Only the refresh (which rotates the refresh_token) defers to the
    // job-guard to avoid racing Claude Code's own internal refresh.
    const jobsActive = claudeCodeJobsActive();
    const candidates = findStaleAccounts();
    const leased = liveLeases();
    const targets = candidates.filter(c => !leased.has(c.id)).slice(0, MAX_WARMUPS_PER_RUN);
    const results = [];
    let markedDead = 0;
    let markedTos = 0;
    let revivedTos = 0;
    let markedOrgBlocked = 0;
    let revivedOrgBlocked = 0;
    let markedOrgDisabled = 0;
    let revivedOrgDisabled = 0;
    for (const row of targets) {
      const wasTosPending = (row.error_code || '') === 'tos_pending';
      const wasOrgBlocked = (row.error_code || '') === 'oauth_org_blocked';
      const wasOrgDisabled = (row.error_code || '') === 'org_disabled';
      const blocked = wasTosPending || wasOrgBlocked || wasOrgDisabled;
      const remainingMs = row.expires_at ? new Date(row.expires_at).getTime() - Date.now() : -1;
      let refreshInfo = { refreshed: false, reason: 'token still fresh' };
      // Refresh when near expiry — INCLUDING blocked accounts, but with keepInactive so
      // the token stays fresh & probe-able (so we can detect Anthropic un-banning the org)
      // WITHOUT re-entering rotation. A 200 probe then revives via clearXxx.
      if (remainingMs < REFRESH_BEFORE_MS || !row.access_token) {
        if (jobsActive) {
          refreshInfo = { refreshed: false, reason: 'refresh deferred: active Claude Code jobs' };
        } else {
          refreshInfo = await refreshAndPersist(row, { keepInactive: blocked });
          if (refreshInfo.error) { results.push({ id: row.id, name: row.name, refresh: refreshInfo }); if (/invalid_grant/i.test(refreshInfo.error)) markedDead++; continue; }
        }
      }
      const fresh = db.prepare('SELECT access_token FROM provider_connections WHERE id = ?').get(row.id);
      const access = decrypt(fresh.access_token);
      if (!access) { results.push({ id: row.id, name: row.name, note: 'no access token to probe' }); continue; }
      let probe = await probeAndSnapshot(row, access);
      if (probe.orgDisabled) { markOrgDisabled(row.id); markedOrgDisabled++; }
      else if (probe.orgBlocked) { markOrgBlocked(row.id); markedOrgBlocked++; }
      else if (probe.tosBlocked) { markTosPending(row.id); markedTos++; }
      else if (probe.probed && wasTosPending) { clearTosPending(row.id); revivedTos++; }
      else if (probe.probed && wasOrgBlocked) { clearOrgBlocked(row.id); revivedOrgBlocked++; }
      else if (probe.probed && wasOrgDisabled) { clearOrgDisabled(row.id); revivedOrgDisabled++; }
      let retry = null;
      if (probe.authFailed) {
        // Access rejected by Anthropic. Confirm whether the account is really dead
        // by refreshing — but ONLY when safe. If refresh also fails with
        // invalid_grant, refreshAndPersist marks it expired (the dashboard fix).
        if (jobsActive) {
          retry = { probed: false, error: 'auth 401; death-check deferred (active jobs)' };
        } else {
          const forced = await refreshAndPersist(row);
          if (forced.refreshed) {
            const fresh2 = db.prepare('SELECT access_token FROM provider_connections WHERE id = ?').get(row.id);
            retry = await probeAndSnapshot(row, decrypt(fresh2.access_token));
          } else {
            retry = { probed: false, error: 'forced refresh failed: ' + (forced.error || forced.reason) };
            if (/invalid_grant/i.test(forced.error || '')) markedDead++;
          }
        }
      }
      results.push({ id: row.id, name: row.name, ageMin: Math.round(row.ageMs / 60000), refresh: refreshInfo, probe, retry });
    }
    log({ ok: true, jobsActive, candidates: candidates.length, leasedSkipped: candidates.length - targets.length, warmedUp: results.filter(r => r.probe?.probed || r.retry?.probed).length, markedDead, markedTos, revivedTos, markedOrgBlocked, revivedOrgBlocked, markedOrgDisabled, revivedOrgDisabled, results });
  } finally {
    releaseLock();
  }
})().catch((err) => {
  releaseLock();
  console.error(JSON.stringify({ ok: false, error: String((err && err.message) || err).replace(/sk-ant-[A-Za-z0-9_-]+/g, '[redacted]') }));
  process.exit(1);
});
