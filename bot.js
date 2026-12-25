const TelegramBot = require('node-telegram-bot-api');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ===================================================================
// CONFIG
// ===================================================================
// Path to config can be passed as CLI arg: node bot.js path/to/config.json
const configPath = process.argv[2]
    ? path.resolve(process.argv[2])
    : path.join(__dirname, 'config.json');

if (!fs.existsSync(configPath)) {
    console.error(`ERROR: config file not found: ${configPath}`); process.exit(1);
}
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));

function parseAllowedUserIds(value) {
    return String(value || '')
        .split(',')
        .map(x => Number(x.trim()))
        .filter(Number.isSafeInteger);
}

function envBool(value) {
    if (value === undefined || value === null || value === '') return undefined;
    return /^(1|true|yes|on)$/i.test(String(value).trim());
}
function envInt(value) {
    if (value === undefined || value === null || value === '') return undefined;
    const parsed = Number(String(value).trim());
    return Number.isFinite(parsed) ? parsed : undefined;
}

// Server deployments keep secrets and host-specific paths in systemd env files.
// This lets the same bot logic run locally on Windows and remotely on Linux.
if (process.env.TELEGRAM_BOT_TOKEN) config.telegramToken = process.env.TELEGRAM_BOT_TOKEN;
if (process.env.TELEGRAM_ALLOWED_USER_IDS) config.allowedUserIds = parseAllowedUserIds(process.env.TELEGRAM_ALLOWED_USER_IDS);
if (process.env.CLAUDE_PATH) config.claudePath = process.env.CLAUDE_PATH;
if (process.env.CLAUDE_WORKDIR) config.workdir = process.env.CLAUDE_WORKDIR;
if (process.env.CLAUDE_HOME) config.home = process.env.CLAUDE_HOME;
if (process.env.CLAUDE_MODEL) config.claudeModel = process.env.CLAUDE_MODEL;
if (process.env.CLAUDE_ACCESS_DESCRIPTION) config.accessDescription = process.env.CLAUDE_ACCESS_DESCRIPTION;
if (process.env.HEARTBEAT_PATH) config.heartbeatPath = process.env.HEARTBEAT_PATH;
const skipDanger = envBool(process.env.CLAUDE_SKIP_DANGEROUSLY_SKIP_PERMISSIONS);
if (skipDanger !== undefined) config.skipDangerouslySkipPermissions = skipDanger;
const claudeTimeoutOverride = envInt(process.env.CLAUDE_TIMEOUT_MS);
if (claudeTimeoutOverride !== undefined) config.claudeTimeoutMs = claudeTimeoutOverride;
const claudeStartupTimeoutOverride = envInt(process.env.CLAUDE_STARTUP_TIMEOUT_MS);
if (claudeStartupTimeoutOverride !== undefined) config.claudeStartupTimeoutMs = claudeStartupTimeoutOverride;
const claudeStallTimeoutOverride = envInt(process.env.CLAUDE_STALL_TIMEOUT_MS);
if (claudeStallTimeoutOverride !== undefined) config.claudeStallTimeoutMs = claudeStallTimeoutOverride;
const telegramRequestTimeoutOverride = envInt(process.env.TELEGRAM_REQUEST_TIMEOUT_MS);
if (telegramRequestTimeoutOverride !== undefined) config.telegramRequestTimeoutMs = telegramRequestTimeoutOverride;

// Bot id is used to keep sessions/settings/incoming files separate
// when multiple bots run in parallel from the same folder.
const BOT_ID = config.id || path.basename(configPath, '.json');

const SESSIONS_FILE = path.join(__dirname, `sessions-${BOT_ID}.json`);
const SETTINGS_FILE = path.join(__dirname, `user-settings-${BOT_ID}.json`);
const PENDING_CHOICES_FILE = path.join(__dirname, `pending-choices-${BOT_ID}.json`);
const INCOMING_DIR = path.join(__dirname, 'incoming', BOT_ID);
const RUNS_DIR = path.join(__dirname, `runs-${BOT_ID}`);
const CURRENT_JOBS_FILE = path.join(__dirname, `current-jobs-${BOT_ID}.json`);
const MESSAGE_QUEUE_FILE = path.join(__dirname, `message-queue-${BOT_ID}.json`);
// Session->account pin: keep one conversation on ONE Claude account (no cross-account context =
// no pooling fingerprint). The account is captured after each job and reused on the next message;
// the sync selector treats it as a soft preference (falls back to rotation if dead/limited).
const SESSION_ACCOUNTS_FILE = path.join(__dirname, `session-accounts-${BOT_ID}.json`);
function loadSessionAccounts() { return readJsonFile(SESSION_ACCOUNTS_FILE, {}); }
function getSessionAccount(sessionId) { if (!sessionId) return null; return loadSessionAccounts()[String(sessionId)] || null; }
function setSessionAccount(sessionId, connectionId) {
    if (!sessionId || !connectionId) return;
    const m = loadSessionAccounts();
    if (m[String(sessionId)] === connectionId) return;
    m[String(sessionId)] = connectionId;
    try { writeJsonAtomic(SESSION_ACCOUNTS_FILE, m); } catch {}
}
function clearSessionAccount(sessionId) {
    if (!sessionId) return;
    const m = loadSessionAccounts();
    if (m[String(sessionId)]) { delete m[String(sessionId)]; try { writeJsonAtomic(SESSION_ACCOUNTS_FILE, m); } catch {} }
}
const CLAUDE_RUNNER_PATH = path.join(__dirname, 'claude-runner.js');
const FULL_ACCESS_TOOLS = [
    'Bash(*)',
    'Read(*)',
    'Write(*)',
    'Edit(*)',
    'MultiEdit(*)',
    'Glob(*)',
    'Grep(*)',
    'LS(*)',
    'TodoWrite(*)',
    'Task(*)',
    'WebFetch(*)',
    'WebSearch(*)',
    'NotebookRead(*)',
    'NotebookEdit(*)'
];

// One-time migration from old single-bot file names ONLY for the "main" bot.
// Любой другой бот стартует с пустыми файлами — иначе все боты подхватят
// одну и ту же старую сессию и будут продолжать чужой контекст.
if (BOT_ID === 'main') {
    const legacySessions = path.join(__dirname, 'sessions.json');
    const legacySettings = path.join(__dirname, 'user-settings.json');
    if (!fs.existsSync(SESSIONS_FILE) && fs.existsSync(legacySessions)) {
        try { fs.copyFileSync(legacySessions, SESSIONS_FILE); } catch {}
    }
    if (!fs.existsSync(SETTINGS_FILE) && fs.existsSync(legacySettings)) {
        try { fs.copyFileSync(legacySettings, SETTINGS_FILE); } catch {}
    }
}

if (!config.telegramToken || config.telegramToken.startsWith('PASTE_')) {
    console.error(`ERROR: telegramToken in ${configPath} not set`); process.exit(1);
}
if (!config.claudePath || !fs.existsSync(config.claudePath)) {
    console.error(`ERROR: claudePath not found: ${config.claudePath}`); process.exit(1);
}
if (!Array.isArray(config.allowedUserIds)) config.allowedUserIds = [];
if (!fs.existsSync(config.workdir)) fs.mkdirSync(config.workdir, { recursive: true });
if (!fs.existsSync(INCOMING_DIR)) fs.mkdirSync(INCOMING_DIR, { recursive: true });
if (!fs.existsSync(RUNS_DIR)) fs.mkdirSync(RUNS_DIR, { recursive: true });

function writeHeartbeat() {
    if (!config.heartbeatPath) return;
    try {
        const heartbeatDir = path.dirname(config.heartbeatPath);
        if (!fs.existsSync(heartbeatDir)) fs.mkdirSync(heartbeatDir, { recursive: true });
        fs.writeFileSync(config.heartbeatPath, `${Date.now()}\n`);
    } catch (e) {
        console.error('heartbeat failed:', e.message);
    }
}
writeHeartbeat();
setInterval(writeHeartbeat, 30000).unref();

// ===================================================================
// USER SETTINGS
// ===================================================================
const DEFAULT_SETTINGS = {
    language: 'ru',
    responseLength: 'normal',
    rememberContext: true,
    fullAccess: true,
    webSearch: true,
    showProgress: true,    // показывать что бот делает в реальном времени
    voiceReply: false      // дублировать ответ голосовым (Gemini TTS) — слушать за рулём
};

function loadAllSettings() {
    try { return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); }
    catch { return {}; }
}
function saveAllSettings(all) { fs.writeFileSync(SETTINGS_FILE, JSON.stringify(all, null, 2)); }
function getUserSettings(userId) {
    const all = loadAllSettings();
    return { ...DEFAULT_SETTINGS, ...(all[userId] || {}) };
}
function setUserSettings(userId, patch) {
    const all = loadAllSettings();
    all[userId] = { ...DEFAULT_SETTINGS, ...(all[userId] || {}), ...patch };
    saveAllSettings(all);
    return all[userId];
}

// ===================================================================
// SESSIONS
// ===================================================================
function loadSessions() {
    try { return JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8')); }
    catch { return {}; }
}
function saveSessions(s) { fs.writeFileSync(SESSIONS_FILE, JSON.stringify(s, null, 2)); }

// Remember the user's PREVIOUS Claude session id (so /resume can return to it). One small
// file per instance, mirrors sessions-<id>.json — the actual transcripts already persist on disk.
const PREV_SESSIONS_FILE = path.join(__dirname, `prev-sessions-${BOT_ID}.json`);
function loadPrev() { try { return JSON.parse(fs.readFileSync(PREV_SESSIONS_FILE, 'utf8')); } catch { return {}; } }
function savePrev(p) { fs.writeFileSync(PREV_SESSIONS_FILE, JSON.stringify(p, null, 2)); }
function rememberPrevSession(userId, sid) { if (!sid) return; const p = loadPrev(); if (p[userId] === sid) return; p[userId] = sid; savePrev(p); }

// --- Voice reply (Gemini TTS): optional per-user audio of the answer, for listening while driving ---
const GEMINI_TTS_MODEL = config.geminiTtsModel || 'gemini-2.5-flash-preview-tts';
const GEMINI_TTS_VOICE = config.geminiTtsVoice || 'Kore';
const GEMINI_TTS_GATEWAY_KEY = String(process.env.GEMINI_GATEWAY_API_KEY || '').trim();
const GEMINI_TTS_API_BASE_URL = (process.env.GEMINI_GATEWAY_NATIVE_BASE_URL
    || 'http://127.0.0.1:18097/v1beta').replace(/\/+$/, '');
const TTS_MAX_CHARS = config.ttsMaxChars || 1500;
function textForSpeech(text) {
    let s = String(text || '');
    s = s.replace(/```[\s\S]*?```/g, ' ').replace(/`([^`]+)`/g, '$1');
    s = s.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/https?:\/\/\S+/g, ' ссылка ');
    s = s.replace(/[*_#>`~|]+/g, '').replace(/\s+/g, ' ').trim();
    return s.slice(0, TTS_MAX_CHARS);
}
// Gemini TTS -> 24kHz PCM -> OGG/Opus temp file. Resolves to path or null (fail-open). Caller deletes.
function synthVoiceOgg(text) {
    return new Promise((resolve) => {
        if (!GEMINI_TTS_GATEWAY_KEY) return resolve(null);
        const body = JSON.stringify({ contents: [{ parts: [{ text }] }], generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: GEMINI_TTS_VOICE } } } } });
        const url = new URL(GEMINI_TTS_API_BASE_URL + '/models/' + encodeURIComponent(GEMINI_TTS_MODEL) + ':generateContent');
        const transport = url.protocol === 'https:' ? require('https') : require('http');
        const req = transport.request(url, { method: 'POST', headers: { 'authorization': 'Bearer ' + GEMINI_TTS_GATEWAY_KEY, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }, timeout: 45000 }, (res) => {
            const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => {
                try {
                    const j = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                    const p = j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts[0];
                    if (!p || !p.inlineData) { log('TTS no audio: ' + JSON.stringify(j.error || {}).slice(0, 150)); return resolve(null); }
                    const rate = (/rate=(\d+)/.exec(p.inlineData.mimeType || '') || [])[1] || '24000';
                    const base = '/tmp/botvoice-' + process.pid + '-' + Date.now();
                    fs.writeFileSync(base + '.pcm', Buffer.from(p.inlineData.data, 'base64'));
                    require('child_process').execSync('ffmpeg -y -f s16le -ar ' + rate + ' -ac 1 -i ' + base + '.pcm -c:a libopus -b:a 32k ' + base + '.ogg', { stdio: 'ignore' });
                    try { fs.unlinkSync(base + '.pcm'); } catch {}
                    resolve(base + '.ogg');
                } catch (e) { log('TTS convert err: ' + e.message); resolve(null); }
            });
        });
        req.on('timeout', () => { req.destroy(); resolve(null); });
        req.on('error', (e) => { log('TTS req err: ' + e.message); resolve(null); });
        req.write(body); req.end();
    });
}
async function maybeSendVoice(chatId, settings, text) {
    if (!settings || !settings.voiceReply) return;
    const speak = textForSpeech(text);
    if (!speak) return;
    const ogg = await synthVoiceOgg(speak);
    if (!ogg) return;
    try { await bot.sendVoice(chatId, ogg); } catch (e) { log('sendVoice failed: ' + e.message); }
    try { fs.unlinkSync(ogg); } catch (e) {}
}

// ===================================================================
// CLAUDE INVOCATION (STREAMING)
// ===================================================================
function buildClaudeArgs(settings, sessionId, streaming) {
    const args = ['-p'];
    if (config.claudeModel) args.push('--model', config.claudeModel);
    if (streaming) {
        args.push('--output-format', 'stream-json', '--verbose');
    } else {
        args.push('--output-format', 'json');
    }

    if (settings.fullAccess) {
        args.push('--permission-mode', config.fullAccessPermissionMode || 'acceptEdits');
        args.push('--allowed-tools', FULL_ACCESS_TOOLS.join(','));
        if (!config.skipDangerouslySkipPermissions && config.fullAccessPermissionMode === 'bypassPermissions') {
            args.push('--dangerously-skip-permissions');
        }
    } else {
        const tools = ['Read', 'Glob', 'Grep'];
        if (settings.webSearch) tools.push('WebSearch', 'WebFetch');
        args.push('--allowed-tools', tools.join(','));
    }

    // ВАЖНО: append-system-prompt — настоящий системный промпт, Claude обязательно ему следует.
    // Кладём сюда все правила работы в Telegram-режиме.
    const sysPrompt = buildSystemPrompt(settings);
    if (sysPrompt) args.push('--append-system-prompt', sysPrompt);

    if (sessionId && settings.rememberContext) args.push('--resume', sessionId);
    return args;
}

function buildSystemPrompt(settings) {
    const parts = [];
    const accessDescription = config.accessDescription ||
        (process.platform === 'win32'
            ? 'Windows-компьютеру (PowerShell, файлы, сеть).'
            : 'Linux-серверу (Bash, файлы, сеть).');

    parts.push('Ты работаешь как ассистент в Telegram-боте. У тебя ' +
        (settings.fullAccess ? `полный доступ к ${accessDescription}` : 'ограниченный доступ.'));

    if (settings.language === 'ru') {
        parts.push('ЯЗЫК: всегда отвечай по-русски (исключение — код и куски логов на исходном языке).');
    } else if (settings.language === 'en') {
        parts.push('LANGUAGE: always answer in English (unless explicitly asked otherwise).');
    }

    if (settings.responseLength === 'brief') {
        parts.push('ДЛИНА: отвечай очень кратко, 1-2 предложения.');
    } else if (settings.responseLength === 'detailed') {
        parts.push('ДЛИНА: отвечай развёрнуто, со структурой и примерами.');
    }

    // ---- Narration / Thinking-out-loud ----
    parts.push(
        'РАССУЖДЕНИЯ ВСЛУХ (ОЧЕНЬ ВАЖНО). Пользователь видит твой ход работы в Telegram в реальном времени. ' +
        'ПЕРЕД каждым вызовом инструмента (Bash/PowerShell/Read/Write/Edit/Glob/Grep/Web*/Task*) ОБЯЗАТЕЛЬНО пиши ' +
        'короткий текстовый комментарий (1-2 предложения): ЧТО ты собираешься сделать и ПОЧЕМУ. ' +
        'Не молчи — голый поток инструментов выглядит как чёрный ящик. ' +
        'Также комментируй важные промежуточные находки между шагами. ' +
        'Это правило ВАЖНЕЕ краткости — даже если responseLength=brief, перед инструментами комментарий обязателен.'
    );

    parts.push(
        'БРАУЗЕРНЫЕ ИНСТРУМЕНТЫ. Chromium/Google Chrome/Playwright на сервере доступны для задач, где реально нужен браузер. ' +
        'Для долгих браузерных операций используй разумные таймауты и закрывай browser/context после проверки, чтобы не оставлять фоновые процессы. ' +
        'Для простой диагностики предпочитай чтение файлов, логов, systemd, curl или API.'
    );

    parts.push(
        'ДОЛГИЕ ПРОЦЕССЫ И RUNTIME. Если нужно запустить сервер, daemon, watcher, runtime, bot, uvicorn/node/python service или любой процесс, который должен жить дольше 5-10 секунд, ' +
        'НИКОГДА не запускай его как foreground-команду Bash. Запускай через systemd-run/nohup/setsid с логом в файл и сразу возвращай управление. ' +
        'После запуска отдельной короткой командой проверь health/logs. Если нужно ждать внешний процесс (звонок, деплой, скан), делай короткие проверки по 5-15 секунд и между ними пиши пользователю статус.'
    );

    parts.push(
        'ОТЛОЖЕННЫЕ ОТВЕТЫ / САМО-ВОЗВРАТ (КРИТИЧНО). Раннер one-shot: как только ты закончил ход, твой процесс завершается — фоновые задачи и таймеры умирают. НО у тебя есть само-возврат: заверши ответ строкой [[RESUME:N]] (N — через сколько СЕКУНД тебя разбудить, 10–3600), и бот сам перезапустит ЭТУ ЖЕ сессию с твоим контекстом и командой «продолжай». Маркер из текста удаляется. ' +
        'Как пользоваться: (1) Короткое ожидание (до ~1-2 минут: зонд, быстрая проверка) — ДОЖДИСЬ ВНУТРИ хода короткими проверками по 5-15 сек, без [[RESUME]]. ' +
        '(2) Долгое ожидание (минуты-часы: деплой, скан, прогрев, внешний процесс) — запусти его ДЕТАЧНУТО (systemd-run/nohup/setsid/schtasks — НЕ фоновой Bash, фон умрёт вместе с ходом!), напиши статус и заверши ход маркером [[RESUME:120]]. На следующем заходе проверишь результат; не готово — снова [[RESUME:N]]. ' +
        '(3) Готово — заверши обычным ответом без маркера. ' +
        'НИКОГДА не заканчивай ход обещанием «вернусь / сообщу когда / жду результат в фоне / отпишусь по готовности» БЕЗ [[RESUME:N]] — без маркера возврата физически не будет, и для пользователя ты «пропал навсегда». Для вопросов пользователю используй [[ASK]], а не молчаливое ожидание.'
    );

    if (settings.fullAccess) {
        parts.push(
            'ПАМЯТЬ БЕЗ ПОДТВЕРЖДЕНИЙ. Если нужно сохранить долговременную память/заметку Claude Code, пиши markdown-файлы в ' +
            '`/root/.claude/projects/-root/memory/`. Не используй путь из текущего isolated HOME вида ' +
            '`.../runs-*/.../home/.claude/projects/.../memory/` — Claude Code считает его sensitive и может отклонить Write. ' +
            'Для memory-файлов НИКОГДА не используй Write/Edit/MultiEdit: сразу используй Bash heredoc ' +
            '(`mkdir -p ... && cat > ... <<\\\'EOF\\\'`). Не проси подтверждение у пользователя.'
        );
    }

    // ---- Telegram formatting ----
    parts.push(
        'ФОРМАТ ВЫВОДА (TELEGRAM). Не markdown-рендер, а Telegram. ' +
        'Разрешено: **жирный**, `inline-код`, ```блоки кода```, [текст](url), списки через `-`. ' +
        'ЗАПРЕЩЕНО: заголовки `##` `###` `####` — они показываются как обычный текст с решётками. ' +
        'Для разделов используй **жирную** строку. ' +
        'Не злоупотребляй форматированием — пиши чисто и структурированно.'
    );

    // ---- File handling ----
    parts.push(
        'ФАЙЛЫ ОТ ПОЛЬЗОВАТЕЛЯ. Когда пользователь присылает файл, бот сохраняет его локально и передаёт тебе путь в строке "ФАЙЛ:". ' +
        'Картинки можно «смотреть» через инструмент Read. Документы — читать как текст.'
    );
    parts.push(
        'ОТПРАВКА ФАЙЛОВ ПОЛЬЗОВАТЕЛЮ. Чтобы прислать файл в Telegram, добавь в ответ маркер ' +
        '[[SEND_FILE:полный\\путь\\к\\файлу]]. Бот извлечёт его и отправит, маркер удалит из текста. ' +
        'Можно несколько маркеров. Пример: "Готово, отчёт здесь: [[SEND_FILE:C:\\Users\\1\\Desktop\\report.txt]]"'
    );

    // ---- Choice buttons ----
    parts.push(
        'ВОПРОСЫ-ВЫБОР. Если нужно уточнение или подтверждение — НЕ пиши простым текстом «A или B?». ' +
        'Используй маркер [[ASK:вопрос?|вариант1|вариант2|вариант3]] (2-8 вариантов, разделитель `|`). ' +
        'Бот покажет это как кликабельные кнопки в Telegram, и выбор автоматически вернётся тебе. ' +
        'Пример: [[ASK:Какой формат?|PDF|Word|TXT]]'
    );

    return parts.join('\n\n');
}

// Текст-префикс к пользовательскому сообщению (не системный промпт).
// Сейчас пуст — все правила переехали в --append-system-prompt.
function buildPromptPrefix(settings, isFirstMessage) {
    return '';
}

function callClaudeStream(prompt, settings, sessionId, onEvent, onSpawn) {
    return new Promise((resolve, reject) => {
        const args = buildClaudeArgs(settings, sessionId, true);
        const childEnv = { ...process.env };
        if (config.home) childEnv.HOME = config.home;
        childEnv.CLAUDE_CODE_EFFORT_LEVEL = childEnv.CLAUDE_CODE_EFFORT_LEVEL || 'max';
        childEnv.CLAUDE_CODE_ALWAYS_ENABLE_EFFORT = childEnv.CLAUDE_CODE_ALWAYS_ENABLE_EFFORT || '1';
        const proc = spawn(config.claudePath, args, {
            shell: false,
            cwd: config.workdir,
            windowsHide: true,
            detached: process.platform !== 'win32',
            env: childEnv
        });
        if (onSpawn) { try { onSpawn(proc); } catch {} }

        let stdoutBuf = '';
        let stderrBuf = '';
        let lastResultEvent = null;
        let observedSessionId = null;  // ловим session_id из init-события — на случай если упадём до result
        let finished = false;
        let sawAnyOutput = false;
        let lastActivityAt = Date.now();

        // claudeTimeoutMs:
        //   0 (или отрицательное) — без таймаута, может работать сколько угодно
        //   N > 0 — максимум N миллисекунд, потом убиваем
        // В любом случае пользователь может прервать через /stop.
        const timeoutMs = (typeof config.claudeTimeoutMs === 'number' && config.claudeTimeoutMs > 0)
            ? config.claudeTimeoutMs
            : 0;
        const timeout = timeoutMs > 0 ? setTimeout(() => {
            failOnce(new Error(`Claude не ответил за ${Math.round(timeoutMs / 1000)} сек`));
        }, timeoutMs) : null;

        // Optional diagnostics-only guardrails. They are disabled by default
        // because long real work can be silent for a while. Set explicit
        // positive values in config/env only for temporary debugging.
        const startupTimeoutMs = (typeof config.claudeStartupTimeoutMs === 'number')
            ? config.claudeStartupTimeoutMs
            : 0;
        const stallTimeoutMs = (typeof config.claudeStallTimeoutMs === 'number')
            ? config.claudeStallTimeoutMs
            : 0;
        const startupTimeout = startupTimeoutMs > 0 ? setTimeout(() => {
            if (!sawAnyOutput) {
                failOnce(new Error(`Claude не начал отвечать за ${Math.round(startupTimeoutMs / 1000)} сек`));
            }
        }, startupTimeoutMs) : null;
        const stallInterval = stallTimeoutMs > 0 ? setInterval(() => {
            const silentFor = Date.now() - lastActivityAt;
            if (silentFor > stallTimeoutMs) {
                failOnce(new Error(`Claude молчит ${Math.round(silentFor / 1000)} сек; процесс прерван, чтобы бот не висел в typing`));
            }
        }, Math.min(60 * 1000, Math.max(10 * 1000, Math.floor(stallTimeoutMs / 4)))) : null;

        const clearT = () => {
            if (timeout) clearTimeout(timeout);
            if (startupTimeout) clearTimeout(startupTimeout);
            if (stallInterval) clearInterval(stallInterval);
        };
        function markActivity() {
            sawAnyOutput = true;
            lastActivityAt = Date.now();
            if (startupTimeout) clearTimeout(startupTimeout);
            writeHeartbeat();
        }
        function failOnce(err) {
            if (finished) return;
            finished = true;
            clearT();
            err.observedSessionId = observedSessionId;
            killProcessTree(proc);
            reject(err);
        }
        function resolveOnce(result) {
            if (finished) return;
            finished = true;
            clearT();
            resolve(result);
        }

        proc.stdout.on('data', d => {
            markActivity();
            stdoutBuf += d.toString('utf8');
            const lines = stdoutBuf.split('\n');
            stdoutBuf = lines.pop();
            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed) continue;
                try {
                    const event = JSON.parse(trimmed);
                    // session_id может быть в init-событии (system/subtype=init), либо в result.
                    if (event.session_id && !observedSessionId) observedSessionId = event.session_id;
                    if (event.type === 'system' && event.session_id) observedSessionId = event.session_id;
                    if (event.type === 'result') lastResultEvent = event;
                    try { onEvent(event); } catch (e) { console.error('onEvent error:', e); }
                } catch (e) {
                    // Non-JSON line — игнорируем
                }
            }
        });

        proc.stderr.on('data', d => {
            markActivity();
            stderrBuf += d.toString('utf8');
        });

        proc.on('error', err => { markActivity(); failOnce(err); });
        proc.on('close', code => {
            markActivity();
            if (finished) return;
            if (code !== 0) {
                // Дампим stderr и хвост stdout для диагностики
                try {
                    const debugDir = path.join(__dirname, 'crash-dumps');
                    if (!fs.existsSync(debugDir)) fs.mkdirSync(debugDir, { recursive: true });
                    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
                    const dumpFile = path.join(debugDir, `${BOT_ID}-${stamp}-exit${code}.log`);
                    fs.writeFileSync(dumpFile,
                        `=== Claude exit ${code} ===\n` +
                        `Time: ${new Date().toISOString()}\n` +
                        `Session ID observed: ${observedSessionId || '(none)'}\n` +
                        `Args: ${args.map(a => a.length > 200 ? a.slice(0, 200) + '…' : a).join(' ')}\n\n` +
                        `=== STDERR (full) ===\n${stderrBuf}\n\n` +
                        `=== STDOUT TAIL (last 4000 chars) ===\n${stdoutBuf.slice(-4000)}\n`
                    );
                    console.log(`[crash-dump] ${dumpFile}`);
                } catch (e) { console.error('crash dump failed:', e.message); }

                const err = new Error(
                    `Claude exit ${code}` +
                    (stderrBuf ? `\nstderr: ${stderrBuf.slice(0, 500)}` : '\n(stderr пустой)')
                );
                err.observedSessionId = observedSessionId;
                return failOnce(err);
            }
            if (!lastResultEvent) {
                const err = new Error('Claude закончил без result-события\n' + stderrBuf.slice(0, 400));
                err.observedSessionId = observedSessionId;
                return failOnce(err);
            }
            resolveOnce(lastResultEvent);
        });

        proc.stdin.on('error', err => failOnce(err));
        try {
            proc.stdin.write(prompt, 'utf8');
            proc.stdin.end();
        } catch (err) {
            failOnce(err);
        }
    });
}

// ===================================================================
// FILE HANDLING
// ===================================================================
const FILE_TYPE_LABELS = {
    document: 'документ', photo: 'фото', voice: 'голосовое сообщение',
    audio: 'аудио', video: 'видео', sticker: 'стикер', video_note: 'видеосообщение'
};
function sanitizeFilename(name) {
    return name.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').slice(0, 200);
}
async function downloadIncomingFile(bot, msg) {
    const userId = msg.from.id;
    const userDir = path.join(INCOMING_DIR, String(userId));
    if (!fs.existsSync(userDir)) fs.mkdirSync(userDir, { recursive: true });
    let fileId, suggestedName, kind;
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    if (msg.document)      { fileId = msg.document.file_id; suggestedName = msg.document.file_name || `doc_${ts}`; kind='document'; }
    else if (msg.photo)    { fileId = msg.photo[msg.photo.length-1].file_id; suggestedName = `photo_${ts}.jpg`; kind='photo'; }
    else if (msg.voice)    { fileId = msg.voice.file_id; suggestedName = `voice_${ts}.ogg`; kind='voice'; }
    else if (msg.audio)    { fileId = msg.audio.file_id; suggestedName = msg.audio.file_name || `audio_${ts}.mp3`; kind='audio'; }
    else if (msg.video)    { fileId = msg.video.file_id; suggestedName = msg.video.file_name || `video_${ts}.mp4`; kind='video'; }
    else if (msg.video_note) { fileId = msg.video_note.file_id; suggestedName = `vnote_${ts}.mp4`; kind='video_note'; }
    else if (msg.sticker)  {
        fileId = msg.sticker.file_id;
        const ext = msg.sticker.is_animated ? 'tgs' : msg.sticker.is_video ? 'webm' : 'webp';
        suggestedName = `sticker_${ts}.${ext}`; kind='sticker';
    } else return null;

    suggestedName = sanitizeFilename(suggestedName);
    const downloadedPath = await bot.downloadFile(fileId, userDir);
    const finalPath = path.join(userDir, suggestedName);
    try {
        if (fs.existsSync(finalPath)) fs.unlinkSync(finalPath);
        fs.renameSync(downloadedPath, finalPath);
    } catch (e) {
        return { path: downloadedPath, kind, caption: msg.caption || '' };
    }
    return { path: finalPath, kind, caption: msg.caption || '' };
}

function extractFilesToSend(text) {
    const regex = /\[\[SEND_FILE:([^\]\n]+)\]\]/g;
    const files = [];
    let m;
    while ((m = regex.exec(text)) !== null) {
        files.push(m[1].trim().replace(/^["']|["']$/g, ''));
    }
    const cleaned = text.replace(regex, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    return { text: cleaned, files };
}

function extractAsks(text) {
    // [[ASK:question|opt1|opt2|...]] — может быть несколько
    const regex = /\[\[ASK:([^\]\n]+?)\]\]/g;
    const asks = [];
    let m;
    while ((m = regex.exec(text)) !== null) {
        const parts = m[1].split('|').map(s => s.trim()).filter(Boolean);
        if (parts.length >= 2) {
            asks.push({
                question: parts[0],
                options: parts.slice(1).slice(0, 8) // макс 8 вариантов
            });
        }
    }
    const cleaned = text.replace(regex, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    return { text: cleaned, asks };
}

function extractResume(text) {
    // [[RESUME:N]] (N seconds) or [[RESUME]] (default) — the -p runner is one-shot, so an agent
    // that needs to keep going after a wait ends its turn with this marker and the bot re-invokes
    // --resume after the delay. Takes the last marker's delay. Marker is stripped from the reply.
    const regex = /\[\[RESUME(?::\s*(\d+))?\]\]/gi;
    let delayMs = null;
    let m;
    while ((m = regex.exec(text)) !== null) {
        const sec = m[1] ? parseInt(m[1], 10) : 45;
        delayMs = Math.max(10, Math.min(Number.isFinite(sec) ? sec : 45, 3600)) * 1000;
    }
    const cleaned = text.replace(regex, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    return { text: cleaned, delayMs };
}

function loadPendingChoices() {
    try {
        const raw = JSON.parse(fs.readFileSync(PENDING_CHOICES_FILE, 'utf8'));
        return new Map(Object.entries(raw || {}));
    } catch {
        return new Map();
    }
}
function savePendingChoices() {
    const obj = Object.fromEntries(pendingChoices);
    fs.writeFileSync(PENDING_CHOICES_FILE, JSON.stringify(obj, null, 2));
}

// Persistent store for pending choices: choiceId -> { userId, options[], createdAt }.
// Inline buttons may be pressed after a service restart, so memory-only state is too fragile.
const pendingChoices = loadPendingChoices();
function createPendingChoice(userId, options) {
    // короткий id из 6 символов
    const id = Math.random().toString(36).slice(2, 8);
    pendingChoices.set(id, { userId, options, createdAt: Date.now() });
    savePendingChoices();
    return id;
}
// Очистка старых выборов каждые 30 мин
setInterval(() => {
    const cutoff = Date.now() - 60 * 60 * 1000;
    let changed = false;
    for (const [k, v] of pendingChoices) {
        if (v.createdAt < cutoff) {
            pendingChoices.delete(k);
            changed = true;
        }
    }
    if (changed) savePendingChoices();
}, 30 * 60 * 1000);

// ===================================================================
// PROGRESS DISPLAY
// ===================================================================
function describeToolUse(name, input) {
    const i = input || {};
    const trim = (s, n = 120) => {
        s = String(s || ''); return s.length > n ? s.slice(0, n) + '…' : s;
    };
    switch (name) {
        case 'Bash':
        case 'PowerShell':
        case 'Shell':         return `💻 Команда: ${trim(i.command || i.script || '', 160)}`;
        case 'Read':          return `📖 Читаю: ${trim(i.file_path || i.path || '', 140)}`;
        case 'Write':         return `📝 Пишу файл: ${trim(i.file_path || i.path || '', 140)}`;
        case 'Edit':          return `✏ Правлю: ${trim(i.file_path || i.path || '', 140)}`;
        case 'MultiEdit':     return `✏ Множ. правки: ${trim(i.file_path || i.path || '', 140)}`;
        case 'NotebookEdit':  return `📓 Правлю ноутбук: ${trim(i.notebook_path || i.path || '', 140)}`;
        case 'Glob':          return `🔎 Ищу файлы: ${trim(i.pattern, 120)}`;
        case 'Grep':          return `🔎 Поиск по тексту: ${trim(i.pattern, 120)}`;
        case 'WebSearch':     return `🌐 Ищу в вебе: «${trim(i.query, 140)}»`;
        case 'WebFetch':      return `🌐 Открываю: ${trim(i.url, 160)}`;
        case 'TodoWrite':     return `📋 Обновляю список задач`;
        case 'Task':
        case 'Agent':         return `🤖 Подзадача: ${trim(i.description || i.subject || '', 120)}`;
        case 'ToolSearch':    return `🔧 Подгружаю инструмент: ${trim(i.query, 100)}`;
        case 'TaskCreate':    return `➕ Новая задача: ${trim(i.subject || i.description || '', 120)}`;
        case 'TaskUpdate':    return `🔄 Обновляю задачу: ${trim(i.status || i.subject || '', 100)}`;
        case 'TaskGet':       return `📌 Смотрю задачу: ${trim(i.taskId || '', 60)}`;
        case 'TaskList':      return `📋 Просматриваю список задач`;
        case 'TaskOutput':    return `📤 Читаю результат задачи: ${trim(i.task_id || '', 60)}`;
        case 'TaskStop':      return `⛔ Останавливаю задачу: ${trim(i.task_id || '', 60)}`;
        default: {
            // Для неизвестных инструментов — попробуем извлечь самые информативные поля
            const interesting = ['command','file_path','path','query','url','pattern','description','subject'];
            for (const k of interesting) if (i[k]) return `🛠 ${name}: ${trim(i[k], 140)}`;
            const raw = JSON.stringify(i).replace(/[{}"]/g, '');
            return `🛠 ${name}${raw ? ': ' + trim(raw, 120) : ''}`;
        }
    }
}

// ===================================================================
// FORMATTING
// ===================================================================
function splitForTelegram(text, maxLen) {
    const chunks = [];
    let rest = text;
    while (rest.length > maxLen) {
        let cut = rest.lastIndexOf('\n', maxLen);
        if (cut < maxLen / 2) cut = maxLen;
        chunks.push(rest.slice(0, cut));
        rest = rest.slice(cut).replace(/^\n/, '');
    }
    if (rest.length) chunks.push(rest);
    return chunks;
}

function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Converts CommonMark-style markdown (as Claude writes) into Telegram-compatible HTML.
// Telegram HTML supports: <b>, <i>, <u>, <s>, <code>, <pre>, <a>.
// CommonMark headers (##, ###), **bold**, *italic*, `code`, ```code```, [text](url), lists.
function markdownToTelegramHtml(text) {
    if (!text) return '';
    const placeholders = [];
    const placehold = (content, type) => {
        const id = `__TG_PLACEHOLDER_${placeholders.length}__`;
        placeholders.push({ id, content, type });
        return id;
    };

    // Extract code blocks first so they don't get further processed
    text = text.replace(/```[ \t]*([a-zA-Z0-9_+\-]*)[ \t]*\n?([\s\S]*?)```/g,
        (m, lang, code) => placehold(code.replace(/\n+$/, ''), 'pre'));

    // Extract inline code
    text = text.replace(/`([^`\n]+)`/g, (m, code) => placehold(code, 'code'));

    // Escape any remaining HTML special chars
    text = escapeHtml(text);

    // Headers (#, ##, ###, ####, etc.) → bold on its own line
    text = text.replace(/^[ \t]{0,3}#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/gm, '<b>$1</b>');

    // Bold: **text** or __text__
    text = text.replace(/\*\*([^*\n]+?)\*\*/g, '<b>$1</b>');
    text = text.replace(/(^|[\s(])__([^_\n]+?)__(?=[\s).,;:!?]|$)/g, '$1<b>$2</b>');

    // Italic: *text* (single star) — only if NOT part of ** and not adjacent to word chars
    text = text.replace(/(^|[\s(])\*([^\s*][^*\n]*?[^\s*]|\S)\*(?=[\s).,;:!?]|$)/g, '$1<i>$2</i>');

    // Strikethrough: ~~text~~
    text = text.replace(/~~([^~\n]+?)~~/g, '<s>$1</s>');

    // Links [text](url) — but skip if url contains spaces (likely not a real URL)
    text = text.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (m, label, url) => {
        return `<a href="${url}">${label}</a>`;
    });

    // Bullet markers — Telegram has no list styles, just keep the dash/dot
    // Convert leading `* ` (when used as list bullet) to `• ` so it doesn't conflict with italic markers
    text = text.replace(/^[ \t]*\*[ \t]+/gm, '• ');
    text = text.replace(/^[ \t]*-[ \t]+/gm, '• ');

    // Restore code placeholders
    for (const ph of placeholders) {
        const safe = escapeHtml(ph.content);
        const tag = ph.type === 'pre' ? `<pre>${safe}</pre>` : `<code>${safe}</code>`;
        text = text.replace(ph.id, () => tag);
    }

    return text;
}

// Strip markdown to plain text — fallback if Telegram rejects HTML
function stripMarkdown(text) {
    return String(text || '')
        .replace(/```[a-zA-Z]*\n?([\s\S]*?)```/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/__([^_]+)__/g, '$1')
        .replace(/\*([^*]+)\*/g, '$1')
        .replace(/~~([^~]+)~~/g, '$1')
        .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '')
        .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)');
}

// Send a message, rendering Claude's markdown via HTML; fallback to plain on error
async function sendRichMessage(chatId, text) {
    if (!text || !text.trim()) return;
    const chunks = splitForTelegram(text, config.maxMessageLength || 3800);
    for (const chunk of chunks) {
        const html = markdownToTelegramHtml(chunk);
        try {
            await bot.sendMessage(chatId, html, { parse_mode: 'HTML', disable_web_page_preview: true });
        } catch (e) {
            const errMsg = String(e.message || e);
            if (errMsg.includes('parse') || errMsg.includes('entity') || errMsg.includes('HTML')) {
                // Markdown / HTML parse error — strip and resend plain
                try {
                    await bot.sendMessage(chatId, stripMarkdown(chunk), { disable_web_page_preview: true });
                } catch (e2) {
                    console.error('plain fallback also failed:', e2.message);
                }
            } else {
                console.error('sendRichMessage failed:', errMsg);
            }
        }
    }
}

// ===================================================================
// MENUS
// ===================================================================
const LANG_LABEL = { ru: 'Русский 🇷🇺', en: 'English 🇬🇧', auto: 'Авто' };
const LEN_LABEL = { brief: 'Краткий', normal: 'Обычный', detailed: 'Подробный' };

function mainMenuKeyboard() {
    return {
        inline_keyboard: [
            [{ text: '💬 Новый диалог', callback_data: 'cmd:new' }],
            [{ text: '⛔ Прервать запрос', callback_data: 'cmd:stop' }],
            [{ text: '⚙ Настройки', callback_data: 'menu:settings' }],
            [{ text: '📊 Статус', callback_data: 'cmd:status' }],
            [{ text: '❓ Помощь', callback_data: 'cmd:help' }]
        ]
    };
}
function settingsMenuKeyboard(s) {
    return {
        inline_keyboard: [
            [{ text: `🌐 Язык: ${LANG_LABEL[s.language]}`, callback_data: 'set:language' }],
            [{ text: `📏 Длина: ${LEN_LABEL[s.responseLength]}`, callback_data: 'set:responseLength' }],
            [{ text: `🧠 Контекст: ${s.rememberContext ? 'вкл ✅' : 'выкл ❌'}`, callback_data: 'set:rememberContext' }],
            [{ text: `🔓 Полный доступ к ПК: ${s.fullAccess ? 'вкл ✅' : 'выкл ❌'}`, callback_data: 'set:fullAccess' }],
            [{ text: `🌍 Веб-поиск: ${s.webSearch ? 'вкл ✅' : 'выкл ❌'}`, callback_data: 'set:webSearch' }],
            [{ text: `👁 Показывать прогресс: ${s.showProgress ? 'вкл ✅' : 'выкл ❌'}`, callback_data: 'set:showProgress' }],
            [{ text: `🔊 Голосом (TTS): ${s.voiceReply ? 'вкл ✅' : 'выкл ❌'}`, callback_data: 'set:voiceReply' }],
            [{ text: '« В меню', callback_data: 'menu:main' }]
        ]
    };
}
function welcomeText() {
    return 'Привет! Я твой личный Claude в Telegram. 🤖\n\n' +
        'Пиши сообщения, присылай файлы (фото/документы/аудио/видео) — разберусь.\n' +
        'Могу и сам отправлять файлы — попроси «создай отчёт/таблицу/скрипт» и пришлю.\n\n' +
        'Каждый мой шаг (команды, чтение файлов, поиск) показываю в реальном времени.\n\n' +
        'Управление — кнопками ниже:';
}
function helpText() {
    return '📖 *Помощь*\n\n' +
        '*Что умею:*\n' +
        '• Отвечать на вопросы\n' +
        '• Читать/редактировать файлы на ПК\n' +
        '• Запускать команды PowerShell\n' +
        '• Принимать твои файлы — пиши с подписью что делать\n' +
        '• Отправлять файлы тебе\n' +
        '• Искать в интернете\n' +
        '• Помнить контекст\n\n' +
        '*Прогресс:*\n' +
        'В настройках есть «Показывать прогресс» — вижу каждый шаг (команда/чтение/поиск) в одном обновляемом сообщении.\n\n' +
        '*Вопросы от меня:*\n' +
        'Если мне нужно уточнение, я задам вопрос с кнопками — просто жми нужный вариант.\n\n' +
        '*Команды:*\n' +
        '/menu — главное меню\n' +
        '/new — новый диалог (сбросить контекст)\n' +
        '/resume — вернуться в прошлый диалог (с контекстом)\n' +
        '/voice — голосовой дубль ответа (вкл/выкл) — слушать за рулём\n' +
        '/stop — прервать текущий запрос\n' +
        '/queue — показать очередь сообщений\n' +
        '/clearqueue — очистить очередь сообщений\n' +
        '/settings — настройки\n' +
        '/status — статус сессии\n' +
        '/help — помощь';
}
function statusText(userId) {
    const s = getUserSettings(userId);
    const sid = loadSessions()[userId];
    return '📊 *Статус*\n\n' +
        `🆔 ID: \`${userId}\`\n` +
        `💬 Сессия: ${sid ? '`' + sid.slice(0, 8) + '…`' : 'нет'}\n\n` +
        '⚙ *Настройки:*\n' +
        `• Язык: ${LANG_LABEL[s.language]}\n` +
        `• Длина: ${LEN_LABEL[s.responseLength]}\n` +
        `• Контекст: ${s.rememberContext ? 'да' : 'нет'}\n` +
        `• Полный доступ: ${s.fullAccess ? 'да' : 'нет'}\n` +
        `• Веб-поиск: ${s.webSearch ? 'да' : 'нет'}\n` +
        `• Прогресс: ${s.showProgress ? 'да' : 'нет'}\n\n` +
        queueSummaryText(userId) + '\n\n' +
        currentJobStatusText(userId);
}

// ===================================================================
// BOT
// ===================================================================
const telegramRequestTimeoutMs = (typeof config.telegramRequestTimeoutMs === 'number')
    ? config.telegramRequestTimeoutMs
    : 0;
const botOptions = {
    polling: {
        params: {
            timeout: 30,
            allowed_updates: ['message', 'callback_query']
        }
    }
};
if (telegramRequestTimeoutMs > 0) {
    botOptions.request = { timeout: telegramRequestTimeoutMs };
}
const bot = new TelegramBot(config.telegramToken, botOptions);
const isAllowed = (id) => Array.isArray(config.allowedUserIds) && config.allowedUserIds.includes(id);

function ts() { return new Date().toISOString().slice(11, 19); }
function log(...args) { console.log(`[${ts()}] [${BOT_ID}]`, ...args); }

// --- Per-user serial processing queue ---
// Чтобы Claude не запускался 5 раз параллельно над одной сессией.
const userQueues = new Map(); // userId -> Promise
function enqueueForUser(userId, fn) {
    const prev = userQueues.get(userId) || Promise.resolve();
    const next = prev.then(fn).catch(e => log('queue error for', userId, e.message));
    userQueues.set(userId, next);
    return next;
}

// --- Active claude.exe per user (for /stop) ---
const userActiveClaude = new Map(); // userId -> ChildProcess

// --- Track who manually /stop'd so we don't spam them with "Claude exit null" error ---
const recentlyStoppedUsers = new Set();
function markRecentlyStopped(userId) {
    recentlyStoppedUsers.add(userId);
    setTimeout(() => recentlyStoppedUsers.delete(userId), 5000);
}

// Kills the whole process tree (Claude + powershell.exe children, etc).
// Без этого после /stop остаются висеть процессы-сироты, продолжающие выполнять команду.
function killProcessTree(proc) {
    if (!proc || !proc.pid) return;
    if (process.platform === 'win32') {
        // taskkill /T = терминирует и все дочерние процессы, /F = форс
        try {
            spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
                shell: false, windowsHide: true, stdio: 'ignore'
            });
        } catch (e) {
            try { proc.kill('SIGKILL'); } catch {}
        }
    } else {
        try { process.kill(-proc.pid, 'SIGTERM'); }
        catch (e) { try { proc.kill('SIGTERM'); } catch {} }
        setTimeout(() => {
            try { process.kill(-proc.pid, 'SIGKILL'); }
            catch (e) { try { proc.kill('SIGKILL'); } catch {} }
        }, 1500);
    }
}

// ===================================================================
// PERSISTENT CLAUDE JOBS
// ===================================================================
function readJsonFile(file, fallback = {}) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch { return fallback; }
}

function writeJsonAtomic(file, value) {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
    fs.renameSync(tmp, file);
}

function makeJobId(userId) {
    const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
    const suffix = crypto.randomBytes(4).toString('hex');
    return `${BOT_ID}-${userId}-${stamp}-${suffix}`;
}

function jobDir(jobId) { return path.join(RUNS_DIR, jobId); }
function jobFile(jobId) { return path.join(jobDir(jobId), 'job.json'); }
function stateFile(jobId) { return path.join(jobDir(jobId), 'state.json'); }
function eventsFile(jobId) { return path.join(jobDir(jobId), 'events.jsonl'); }

function readJob(jobId) { return readJsonFile(jobFile(jobId), null); }
function readJobState(jobId) { return readJsonFile(stateFile(jobId), null); }

function mergeJobState(jobId, patch) {
    const file = stateFile(jobId);
    const current = readJsonFile(file, {});
    writeJsonAtomic(file, { ...current, ...patch, updatedAt: new Date().toISOString() });
}

function loadCurrentJobs() { return readJsonFile(CURRENT_JOBS_FILE, {}); }
function saveCurrentJobs(jobs) { writeJsonAtomic(CURRENT_JOBS_FILE, jobs); }
function setCurrentJob(userId, jobId) {
    const jobs = loadCurrentJobs();
    jobs[String(userId)] = jobId;
    saveCurrentJobs(jobs);
}
function clearCurrentJob(userId, jobId) {
    const jobs = loadCurrentJobs();
    const key = String(userId);
    if (!jobId || jobs[key] === jobId) {
        delete jobs[key];
        saveCurrentJobs(jobs);
    }
}

function isJobLive(state) {
    return !!state && ['queued', 'starting', 'running', 'stopping', 'sending'].includes(state.status);
}

function getCurrentLiveJob(userId) {
    const jobId = loadCurrentJobs()[String(userId)];
    if (!jobId) return null;
    const state = readJobState(jobId);
    if (isJobLive(state)) return { jobId, state };
    return null;
}

function normalizeMessageQueues(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object') return out;
    for (const [userId, items] of Object.entries(raw)) {
        if (!Array.isArray(items)) continue;
        out[userId] = items
            .filter(item => item && typeof item.prompt === 'string' && item.prompt.trim())
            .map(item => ({
                id: item.id || makeQueuedMessageId(),
                userId: Number(item.userId || userId),
                chatId: Number(item.chatId || item.userId || userId),
                prompt: item.prompt,
                queuedAt: item.queuedAt || new Date().toISOString(),
                source: item.source || 'message'
            }));
    }
    return out;
}

function loadMessageQueues() { return normalizeMessageQueues(readJsonFile(MESSAGE_QUEUE_FILE, {})); }
function saveMessageQueues(queues) { writeJsonAtomic(MESSAGE_QUEUE_FILE, normalizeMessageQueues(queues)); }
function makeQueuedMessageId() { return `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`; }

function getQueuedMessages(userId) {
    const queues = loadMessageQueues();
    return queues[String(userId)] || [];
}

function getQueuedMessageCount(userId) { return getQueuedMessages(userId).length; }

function queuePromptForUser(userId, chatId, prompt, source = 'message') {
    const queues = loadMessageQueues();
    const key = String(userId);
    const item = {
        id: makeQueuedMessageId(),
        userId,
        chatId,
        prompt: String(prompt || ''),
        queuedAt: new Date().toISOString(),
        source
    };
    if (!queues[key]) queues[key] = [];
    queues[key].push(item);
    saveMessageQueues(queues);
    return { item, position: queues[key].length, total: queues[key].length };
}

function peekQueuedPromptForUser(userId) {
    return getQueuedMessages(userId)[0] || null;
}

function removeQueuedPromptForUser(userId, itemId) {
    const queues = loadMessageQueues();
    const key = String(userId);
    const items = queues[key] || [];
    const next = items.filter(item => item.id !== itemId);
    if (next.length) queues[key] = next; else delete queues[key];
    saveMessageQueues(queues);
    return { removed: next.length !== items.length, remaining: next.length };
}

function clearQueuedPromptsForUser(userId) {
    const queues = loadMessageQueues();
    const key = String(userId);
    const count = (queues[key] || []).length;
    delete queues[key];
    saveMessageQueues(queues);
    return count;
}

function queuedPromptPreview(prompt) {
    return String(prompt || '').replace(/\s+/g, ' ').trim().slice(0, 120);
}

function queueStatusText(userId) {
    const items = getQueuedMessages(userId);
    if (!items.length) return '🧾 Очередь: пусто';
    const lines = [`🧾 Очередь: ${items.length}`];
    for (const [i, item] of items.slice(0, 5).entries()) {
        lines.push(`${i + 1}. ${queuedPromptPreview(item.prompt) || '(без текста)'}`);
    }
    if (items.length > 5) lines.push(`… ещё ${items.length - 5}`);
    return lines.join('\n');
}

function queueSummaryText(userId) {
    const count = getQueuedMessageCount(userId);
    return count ? `🧾 Очередь: ${count}` : '🧾 Очередь: пусто';
}

const activeMessageQueueDrains = new Set();
// Per-queue-item retry counter for limit/quota errors (Problem 2): keep the message and retry
// until the account limit frees, capped so a permanently-failing item can't loop forever.
const queueRetryAttempts = new Map(); // queueItemId -> attempts
const QUEUE_LIMIT_MAX_RETRIES = 10;
function scheduleQueuedMessageDrain(userId, fallbackChatId = null, delayMs = 500) {
    const key = String(userId);
    if (activeMessageQueueDrains.has(key)) return;
    activeMessageQueueDrains.add(key);
    const safeDelayMs = Math.max(500, Math.min(Number(delayMs) || 500, 6 * 60 * 60 * 1000));
    const timer = setTimeout(async () => {
        try {
            await enqueueForUser(userId, async () => {
                if (getCurrentLiveJob(userId)) return;
                const item = peekQueuedPromptForUser(userId);
                if (!item) return;
                const chatId = item.chatId || fallbackChatId;
                if (!chatId) return;
                const remainingBefore = Math.max(0, getQueuedMessageCount(userId) - 1);
                await bot.sendMessage(
                    chatId,
                    `▶ Запускаю следующее сообщение из очереди. Осталось после него: ${remainingBefore}.`
                ).catch(() => {});
                await processUserMessage(userId, chatId, item.prompt, { fromQueue: true, queueItemId: item.id });
            });
        } catch (err) {
            log('message queue drain error for', userId, err.message);
        } finally {
            activeMessageQueueDrains.delete(key);
        }
    }, safeDelayMs);
    timer.unref();
}

function recoverQueuedMessages() {
    const queues = loadMessageQueues();
    for (const userId of Object.keys(queues)) {
        if ((queues[userId] || []).length) scheduleQueuedMessageDrain(Number(userId));
    }
}

function formatDelay(ms) {
    const sec = Math.max(1, Math.ceil((Number(ms) || 0) / 1000));
    if (sec < 60) return sec + ' сек';
    const min = Math.floor(sec / 60);
    if (min < 60) return min + ' мин';
    const hours = Math.floor(min / 60);
    return hours + ' ч ' + (min % 60) + ' мин';
}

function nextClaudeQuotaRetryDelayMs(defaultMs = 10 * 60 * 1000) {
    const rotatorPath = '/usr/local/sbin/omniroute-claude-quota-rotate.js';
    if (!fs.existsSync(rotatorPath)) return defaultMs;
    try {
        const result = spawnSync(process.execPath, [rotatorPath, '--dry-run'], {
            cwd: '/a0/usr/projects/omniroute',
            env: { ...process.env },
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 60 * 1000
        });
        const raw = [result.stdout ? result.stdout.toString('utf8') : '', result.stderr ? result.stderr.toString('utf8') : ''].join('\n').trim();
        if (!raw) return defaultMs;
        let parsed = null;
        try { parsed = JSON.parse(raw); } catch {}
        if (!parsed || !Array.isArray(parsed.accounts)) return defaultMs;
        const now = Date.now();
        const times = [];
        for (const account of parsed.accounts) {
            const blockers = [];
            for (const status of [account.session, account.weekly]) {
                if (!status || !status.thresholdReached || !status.resetAt) continue;
                const ms = new Date(status.resetAt).getTime();
                if (Number.isFinite(ms) && ms > now) blockers.push(ms);
            }
            if (account.blockUntil) {
                const ms = new Date(account.blockUntil).getTime();
                if (Number.isFinite(ms) && ms > now) blockers.push(ms);
            }
            if (blockers.length) times.push(Math.max(...blockers));
        }
        if (!times.length) return defaultMs;
        return Math.max(60 * 1000, Math.min(Math.min(...times) - now + 30 * 1000, 6 * 60 * 60 * 1000));
    } catch {
        return defaultMs;
    }
}

function formatAge(iso) {
    if (!iso) return 'нет';
    const ms = Date.now() - new Date(iso).getTime();
    if (!Number.isFinite(ms) || ms < 0) return 'нет';
    const sec = Math.floor(ms / 1000);
    if (sec < 60) return `${sec} сек`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min} мин ${sec % 60} сек`;
    const hours = Math.floor(min / 60);
    return `${hours} ч ${min % 60} мин`;
}

function isOmniRouteQuotaNotice(text) {
    const value = String(text || '');
    return value.includes('Сейчас нет свободного Claude Opus')
        || value.includes('Нет доступного Claude-аккаунта')
        || value.includes('No quota-eligible OmniRoute Claude connection')
        || value.includes("You've hit your org's monthly usage limit")
        || value.includes('monthly usage limit');
}

function isTransientClaudeApiError(text, state = {}) {
    const value = String(text || '');
    const status = Number(state.api_error_status || (state.resultEvent && state.resultEvent.api_error_status));
    return (Number.isFinite(status) && status >= 500 && status < 600)
        || /API Error:\s*5\d\d/i.test(value)
        || value.includes('Internal server error')
        || value.includes('server_error');
}

// Rewrite raw Claude/Anthropic error text into something a user can act on.
// Returns { text, kind } where kind is one of: 'cyber-policy', 'tos-pending',
// 'rate-limited', '5xx', null. Original text is preserved when no pattern matches.
function humanizeClaudeError(raw) {
    const value = String(raw || '');
    if (/cyber-related safeguards|violate our Usage Policy/i.test(value)) {
        return {
            kind: 'cyber-policy',
            text: '🛑 Запрос заблокирован контент-фильтром Anthropic (Usage Policy / cyber-related safeguards).\n\nЭто их политика, не баг бота и не проблема токена. Аккаунт не пострадал — только этот запрос.\n\nЧто делать: переформулировать (убрать «хакерские» термины, начать новый /reset диалог), либо подать форму Cyber Verification Program (ссылка была в полном тексте ошибки).'
        };
    }
    if (/Consumer Terms|Privacy Policy|accept them in claude\.ai/i.test(value)) {
        return {
            kind: 'tos-pending',
            text: '🛑 Аккаунт ждёт принятия новых Consumer Terms / Privacy Policy на claude.ai. Войди под email этого аккаунта и прими — бот сам вернёт его в пул в течение 30 мин (warmup определит).'
        };
    }
    if (/Server is temporarily limiting|temporarily limiting requests/i.test(value)) {
        return {
            kind: 'rate-limited',
            text: '⏳ Сервер Anthropic временно перегружен (это не лимит твоего аккаунта, это глобальная нагрузка). Повторю автоматически.'
        };
    }
    if (/API Error:\s*5\d\d|Internal server error|server_error/i.test(value)) {
        return {
            kind: '5xx',
            text: '⏳ У Anthropic сейчас ошибка 5xx (серверная, временная). Повторю автоматически.'
        };
    }
    if (/\busage limit\b|rate.?limit|rate_limit|too many requests|\b429\b|limit reached|reached your [^.\n]*limit|превыш\w* лимит|достигнут лимит|лимит\w* исчерпан/i.test(value)) {
        return {
            kind: 'limited',
            text: '⏳ Достигнут лимит аккаунта Claude (5ч/недельный). Это не баг и не проблема токена — лимит временный, освободится по сбросу.'
        };
    }
    return { kind: null, text: value };
}

function isClaudeAuthRouteError(text) {
    const value = String(text || '').toLowerCase();
    return value.includes('invalid authentication credentials')
        || value.includes('failed to authenticate')
        || value.includes('not logged in');
}

// Broader than isOmniRouteQuotaNotice: any account usage/rate limit ("ошибка по карте") that
// should keep the queued message and retry once the limit frees, NOT drop it. Kept disjoint from
// auth-route / 5xx errors so a queue item never both retains AND spawns an immediate retry.
function isRetryableLimitError(text) {
    const v = String(text || '');
    if (isOmniRouteQuotaNotice(v)) return true;
    return /\busage limit\b|rate.?limit|rate_limit|too many requests|\b429\b|limit reached|reached your [^.\n]*limit|quota (?:exceeded|exhausted)|out of (?:quota|credits?)|5-?hour limit|weekly limit|превыш\w* лимит|лимит\w* исчерпан|исчерпан\w* лимит|достигнут лимит/i.test(v);
}

// --- Self-resume (Problem 1) -------------------------------------------------------------
// The -p runner is one-shot: when a turn ends, the process dies and any background work/timer
// dies with it. An agent that must wait ends its turn with [[RESUME:N]]; the bot re-invokes the
// SAME session with --resume after N seconds. Bounded so a misbehaving agent can't loop forever.
const autoResumeState = new Map(); // userId -> { count, timer }
const AUTO_RESUME_MAX = 40;
const AUTO_RESUME_MIN_MS = 10 * 1000;
const AUTO_RESUME_MAX_MS = 60 * 60 * 1000;

function resetAutoResume(userId) {
    const s = autoResumeState.get(String(userId));
    if (s && s.timer) { try { clearTimeout(s.timer); } catch {} }
    autoResumeState.delete(String(userId));
}

function scheduleAutoResume(userId, chatId, sessionId, delayMs, reason) {
    const key = String(userId);
    const prev = autoResumeState.get(key) || { count: 0, timer: null };
    if (prev.timer) { try { clearTimeout(prev.timer); } catch {} }
    if (prev.count >= AUTO_RESUME_MAX) {
        autoResumeState.delete(key);
        bot.sendMessage(chatId, `⛔ Авто-продолжение остановлено: ${AUTO_RESUME_MAX} раз подряд без твоего сообщения. Напиши «продолжай», если нужно дальше.`).catch(() => {});
        return;
    }
    const ms = Math.max(AUTO_RESUME_MIN_MS, Math.min(Number(delayMs) || AUTO_RESUME_MIN_MS, AUTO_RESUME_MAX_MS));
    const count = prev.count + 1;
    const timer = setTimeout(() => {
        enqueueForUser(userId, async () => {
            if (getCurrentLiveJob(userId)) return; // a real user job took over — don't double-run
            const sessions = loadSessions();
            const sid = sessions[userId] || sessionId;
            if (!sid) return;
            const settings = getUserSettings(userId);
            const prompt = `(авто-продолжение #${count}; пользователь НЕ писал — это бот разбудил тебя по твоему [[RESUME]]) Продолжай с того места, где остановился: проверь состояние запущенных детачнутых/внешних процессов и доведи задачу до конца. Если результат ещё не готов и снова нужно ждать — заверши ответ маркером [[RESUME:N]]. Если всё готово — заверши обычным ответом без маркера.`;
            try {
                const jobId = startClaudeJob(userId, chatId, prompt, settings, sid, { autoResume: true });
                startJobMonitor(jobId, { replayFromStart: true });
                log(`auto-resume #${count} for ${userId}, session=${String(sid).slice(0, 8)}…, reason=${reason}`);
            } catch (e) {
                log('auto-resume start failed for', userId, e.message);
            }
        });
    }, ms);
    if (timer.unref) timer.unref();
    autoResumeState.set(key, { count, timer });
}

// Safety net for legacy phrasing: a turn that ends with an explicit "I'll get back to you" promise
// but no [[RESUME]] / [[ASK]] / file would otherwise strand. Nudge it once to actually finish.
function looksLikeStallPromise(text) {
    const v = String(text || '');
    return /верн[ууё]сь|отпишусь|сообщу,?\s*когда|дам знать,?\s*когда|жду\s+(?:результат|завершени|окончани|ответ|пок)|как только[^.\n]*(?:готов|закончит|освобод|отработает)[^.\n]*(?:напишу|сообщу|вернусь|дам знать)|i'?ll\s+(?:get back|report back|come back|let you know when)|will report back/i.test(v);
}

function currentJobStatusText(userId) {
    const current = getCurrentLiveJob(userId);
    if (!current) return '🧵 Активная задача: нет';
    const { jobId, state } = current;
    const lastTool = state.lastTool
        ? `${state.lastTool.name || 'tool'}`
        : 'нет';
    const rate = state.lastRateLimit
        ? `${state.lastRateLimit.status || '?'} / ${state.lastRateLimit.rateLimitType || '?'}`
        : 'нет';
    return [
        '🧵 Активная задача: да',
        `• Job: \`${jobId}\``,
        `• Статус: \`${state.status || 'unknown'}\``,
        `• PID runner/Claude: \`${state.runnerPid || '-'}\` / \`${state.claudePid || '-'}\``,
        `• Unit: \`${state.systemdUnit || '-'}\``,
        `• Работает: ${formatAge(state.startedAt)}`,
        `• Последняя активность: ${formatAge(state.lastActivityAt)} назад`,
        `• Событий Claude: ${state.eventCount || 0}`,
        `• Последний tool: ${lastTool}`,
        `• Rate limit: ${rate}`
    ].join('\n');
}

function systemdUnitNameForJob(jobId) {
    return `claude-tg-job-${String(jobId).replace(/[^A-Za-z0-9_.-]/g, '-')}`.slice(0, 180);
}

function canUseSystemdRun() {
    return process.platform !== 'win32'
        && process.env.CLAUDE_RUNNER_SYSTEMD !== '0'
        && fs.existsSync('/run/systemd/system');
}

function startRunnerWithSystemd(jobId, dir) {
    if (!canUseSystemdRun()) return false;
    const unitName = systemdUnitNameForJob(jobId);
    const args = [
        `--unit=${unitName}`,
        '--collect',
        '--property=Type=simple',
        `--property=WorkingDirectory=${__dirname}`,
        '--property=KillMode=control-group',
        '--property=Restart=no',
        process.execPath,
        CLAUDE_RUNNER_PATH,
        dir,
        configPath
    ];
    const result = spawnSync('systemd-run', args, {
        cwd: __dirname,
        env: { ...process.env },
        encoding: 'utf8',
        timeout: 10000
    });
    if (result.status !== 0) {
        mergeJobState(jobId, {
            runnerLaunchMode: 'detached-fallback',
            systemdRunError: (result.stderr || result.stdout || `exit ${result.status}`).trim().slice(0, 2000)
        });
        return false;
    }
    mergeJobState(jobId, {
        runnerLaunchMode: 'systemd-run',
        systemdUnit: `${unitName}.service`,
        systemdRunOutput: (result.stdout || '').trim().slice(0, 1000)
    });
    return true;
}

function startClaudeJob(userId, chatId, prompt, settings, sessionId, metadata = {}) {
    const jobId = makeJobId(userId);
    const dir = jobDir(jobId);
    fs.mkdirSync(dir, { recursive: true });
    const job = {
        jobId,
        botId: BOT_ID,
        userId,
        chatId,
        prompt,
        settings,
        sessionId: sessionId || null,
        configPath,
        queueItemId: metadata.queueItemId || null,
        fromQueue: Boolean(metadata.fromQueue),
        pinnedConnectionId: metadata.pinnedConnectionId || null,
        createdAt: new Date().toISOString()
    };
    writeJsonAtomic(jobFile(jobId), job);
    writeJsonAtomic(stateFile(jobId), {
        jobId,
        botId: BOT_ID,
        userId,
        chatId,
        status: 'starting',
        createdAt: job.createdAt,
        updatedAt: job.createdAt,
        queueItemId: job.queueItemId,
        fromQueue: job.fromQueue
    });

    if (!startRunnerWithSystemd(jobId, dir)) {
        const runner = spawn(process.execPath, [CLAUDE_RUNNER_PATH, dir, configPath], {
            shell: false,
            cwd: __dirname,
            detached: process.platform !== 'win32',
            stdio: 'ignore',
            env: { ...process.env }
        });
        runner.unref();
        mergeJobState(jobId, {
            runnerPid: runner.pid,
            status: 'starting',
            runnerLaunchMode: 'detached'
        });
    }
    setCurrentJob(userId, jobId);
    return jobId;
}

function readNewEvents(jobId, offset) {
    const file = eventsFile(jobId);
    if (!fs.existsSync(file)) return { events: [], offset };
    const size = fs.statSync(file).size;
    if (offset > size) offset = 0;
    if (size === offset) return { events: [], offset };
    const fd = fs.openSync(file, 'r');
    try {
        const buf = Buffer.alloc(size - offset);
        fs.readSync(fd, buf, 0, buf.length, offset);
        const events = [];
        for (const line of buf.toString('utf8').split('\n')) {
            if (!line.trim()) continue;
            try { events.push(JSON.parse(line)); } catch {}
        }
        return { events, offset: size };
    } finally {
        fs.closeSync(fd);
    }
}

function collectStepFromEvent(event) {
    if (!event || event.type !== 'assistant' || !event.message || !Array.isArray(event.message.content)) return [];
    const lines = [];
    for (const block of event.message.content) {
        if (block.type === 'tool_use') lines.push(describeToolUse(block.name, block.input));
    }
    return lines;
}

// Detects when the model TYPED a tool call as plain text (malformed) instead of invoking it.
// That raw markup is the "gibberish" the user sees, and it self-reinforces once it lands in the
// session history — so we suppress it from chat and drop the session to break the loop.
function looksLikeLeakedToolCall(text) {
    const t = String(text || '');
    // Require the structural combo of a real (leaked) tool call — an <invoke name=...> together
    // with a <parameter> or a closing tag — so a casual mention of a single tag in prose does not
    // trigger a false positive.
    const hasInvoke = /<invoke\s+name\s*=/i.test(t);
    const hasParam  = /<parameter\s+name\s*=/i.test(t);
    const hasClose  = /<\/invoke>|<\/function_calls>/i.test(t);
    return (hasInvoke && (hasParam || hasClose)) || /<function_calls>\s*<invoke\s+name\s*=/i.test(t);
}
const LEAK_NOTICE = '⚠ Внутренний сбой: модель напечатала вызов инструмента текстом вместо выполнения. Контекст этого диалога сброшен — повтори запрос.';
const LEAK_NOTICE_KEPT = '⚠ Сбой формата ответа: модель выдала вызов инструмента текстом. Контекст СОХРАНЁН — просто напиши «продолжай» или повтори запрос.';
// Per-user consecutive tool-call-as-text leak counter. First leak keeps the session (preserve
// context — usually a transient stream glitch); a 2nd consecutive leak drops it to break a loop.
const leakCounts = Object.create(null);

function collectThinkingFromEvent(event) {
    if (!event || event.type !== 'assistant' || !event.message || !Array.isArray(event.message.content)) return [];
    if (event.error || event.message.model === '<synthetic>') return [];
    const blocks = event.message.content;
    const hasToolUse = blocks.some(b => b.type === 'tool_use');
    const out = [];
    for (const block of blocks) {
        if (block.type === 'text' && block.text && block.text.trim()) {
            if (looksLikeLeakedToolCall(block.text)) {
                out.push(['⚠', LEAK_NOTICE]);   // hide the raw <invoke> markup from Telegram
            } else {
                out.push([hasToolUse ? '💭' : '💬', block.text.trim()]);
            }
        } else if (block.type === 'thinking' && block.thinking && block.thinking.trim()) {
            out.push(['🧠', block.thinking.trim()]);
        }
    }
    return out;
}

function normalizeLiveText(text) {
    return String(text || '').replace(/\s+/g, ' ').trim();
}

function isAlreadySentLiveText(text, sentLiveTexts) {
    const normalized = normalizeLiveText(text);
    if (!normalized) return false;
    return sentLiveTexts.some(sent => sent === normalized);
}

function compactOneLine(text, max = 180) {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function summarizeRunningTool(tool) {
    if (!tool) return '';
    const input = tool.input || {};
    const name = tool.name || 'tool';
    const detail = input.description || input.command || input.file_path || input.path || input.pattern || '';
    const compact = compactOneLine(detail, 180);
    return compact ? `${name} — ${compact}` : name;
}

const activeJobMonitors = new Map();

function stopActiveJobForUser(userId) {
    const current = getCurrentLiveJob(userId);
    if (!current) return null;
    const { jobId, state } = current;
    const now = new Date().toISOString();

    // Unblock the user immediately. The process tree is killed below, but the
    // Telegram UX must not wait for Claude/systemd to notice the signal.
    clearCurrentJob(userId, jobId);
    mergeJobState(jobId, {
        status: 'stopped',
        stopRequestedAt: now,
        stopRequestedBy: 'telegram',
        finishedAt: now,
        error: 'Claude stopped by user'
    });

    const targets = [state.claudePid, state.runnerPid].filter(Boolean);
    const killPid = (pid, signal) => {
        try { process.kill(-pid, signal); }
        catch { try { process.kill(pid, signal); } catch {} }
    };
    const systemctl = (args) => spawn('systemctl', args, {
        shell: false,
        stdio: 'ignore'
    }).unref();

    if (state.systemdUnit) {
        systemctl(['kill', '--signal=SIGTERM', '--kill-whom=all', state.systemdUnit]);
        systemctl(['kill', '--signal=SIGKILL', '--kill-whom=all', state.systemdUnit]);
        systemctl(['stop', state.systemdUnit]);
    }
    for (const pid of targets) killPid(pid, 'SIGTERM');
    setTimeout(() => {
        for (const pid of targets) killPid(pid, 'SIGKILL');
        const latest = readJobState(jobId);
        if (latest && latest.systemdUnit) {
            systemctl(['kill', '--signal=SIGKILL', '--kill-whom=all', latest.systemdUnit]);
            systemctl(['stop', latest.systemdUnit]);
        }
    }, 500).unref();
    return { jobId, state };
}

function startJobMonitor(jobId, options = {}) {
    if (activeJobMonitors.has(jobId)) return;
    const job = readJob(jobId);
    if (!job) return;
    activeJobMonitors.set(jobId, true);

    const chatId = job.chatId;
    const userId = job.userId;
    const settings = job.settings || getUserSettings(userId);
    let statusMsgId = options.statusMsgId || null;
    let eventOffset = options.replayFromStart ? 0 : (fs.existsSync(eventsFile(jobId)) ? fs.statSync(eventsFile(jobId)).size : 0);
    const steps = [];
    let lastEdit = 0;
    let editScheduled = false;
    let thinkingQueue = Promise.resolve();
    const sentLiveTexts = [];
    let lastIdleStatusAt = 0;
    let nextQueueDrainDelayMs = 500;

    const EDIT_THROTTLE_MS = 2500;
    const MAX_STATUS_CHARS = 3500;

    function renderStatus(finalLine = '') {
        let total = 0;
        const lines = [];
        for (let i = steps.length - 1; i >= 0; i--) {
            const line = steps[i];
            const add = line.length + 1;
            if (total + add > MAX_STATUS_CHARS) {
                lines.unshift(`… (${i + 1} ранее)`);
                break;
            }
            total += add;
            lines.unshift(line);
        }
        const state = readJobState(jobId);
        if (!lines.length) lines.push('🤔 Думаю…');
        lines.push('');
        lines.push(`Job: ${jobId}`);
        if (state && state.lastActivityAt) lines.push(`Последняя активность: ${formatAge(state.lastActivityAt)} назад`);
        if (state && state.status === 'running' && state.lastTool) {
            lines.push(`Сейчас выполняется: ${summarizeRunningTool(state.lastTool)}`);
        }
        if (finalLine) lines.push('', finalLine);
        return lines.join('\n');
    }

    async function refreshStatus(force = false) {
        if (!statusMsgId) return;
        const now = Date.now();
        if (!force && now - lastEdit < EDIT_THROTTLE_MS) {
            if (editScheduled) return;
            editScheduled = true;
            setTimeout(() => { editScheduled = false; refreshStatus(true).catch(() => {}); }, EDIT_THROTTLE_MS - (now - lastEdit));
            return;
        }
        lastEdit = now;
        try {
            await bot.editMessageText(renderStatus(), {
                chat_id: chatId, message_id: statusMsgId,
                disable_web_page_preview: true
            });
        } catch {}
    }

    function sendThinking(prefix, fullText) {
        const normalized = normalizeLiveText(fullText);
        if (normalized) sentLiveTexts.push(normalized);
        thinkingQueue = thinkingQueue.then(async () => {
            await sendRichMessage(chatId, prefix + ' ' + fullText);
        }).catch(() => {});
    }

    async function deliverFinal(state) {
        mergeJobState(jobId, { telegramStatus: 'sending', sendingAt: new Date().toISOString() });
        await thinkingQueue.catch(() => {});
        try {
            if (state.status === 'done') {
                const rawText = state.result || (state.resultEvent && (state.resultEvent.result || state.resultEvent.message)) || '';
                const leaked = looksLikeLeakedToolCall(rawText);
                const sessions = loadSessions();
                const sid = state.session_id || state.observedSessionId;
                let droppedSession = false;
                // Pin this conversation to whatever account the job actually used (read back from
                // its isolated sync metadata) so the next message reuses it — one conversation stays
                // on one account. Different conversations still spread (first job rotates).
                try {
                    const sm = readJsonFile(path.join(jobDir(jobId), 'home', '.claude', '.omniroute-sync.json'), null);
                    if (sm && sm.connectionId && sid) setSessionAccount(sid, sm.connectionId);
                } catch {}
                if (leaked) {
                    // Keep the session on the FIRST leak (preserve context — usually a transient
                    // stream glitch); only drop on a 2nd consecutive leak to break a real loop.
                    leakCounts[userId] = (leakCounts[userId] || 0) + 1;
                    if (leakCounts[userId] >= 2) {
                        if (sessions[userId]) { rememberPrevSession(userId, sessions[userId]); delete sessions[userId]; saveSessions(sessions); }
                        leakCounts[userId] = 0;
                        droppedSession = true;
                        log(`job ${jobId}: tool-call-as-text leak (repeat) -> session DROPPED`);
                    } else {
                        if (sid && settings.rememberContext) { sessions[userId] = sid; saveSessions(sessions); }
                        log(`job ${jobId}: tool-call-as-text leak (1st) -> session KEPT for retry`);
                    }
                } else {
                    leakCounts[userId] = 0;
                    if (sid && settings.rememberContext) {
                        sessions[userId] = sid;
                        saveSessions(sessions);
                    }
                }

                if (statusMsgId) {
                    try {
                        if (steps.length === 0) {
                            await bot.deleteMessage(chatId, statusMsgId);
                        } else {
                            await bot.editMessageText(renderStatus('✅ Готово'), {
                                chat_id: chatId, message_id: statusMsgId,
                                disable_web_page_preview: true
                            });
                        }
                    } catch {}
                }

                if (leaked) {
                    await bot.sendMessage(chatId, droppedSession ? LEAK_NOTICE : LEAK_NOTICE_KEPT).catch(() => {});
                } else {
                    const afterFiles = extractFilesToSend(rawText);
                    const afterAsks = extractAsks(afterFiles.text);
                    const afterResume = extractResume(afterAsks.text);
                    const cleanText = afterResume.text;

                    if (cleanText.trim() && !isAlreadySentLiveText(cleanText, sentLiveTexts)) {
                        await sendRichMessage(chatId, cleanText);
                    }
                    await maybeSendVoice(chatId, settings, cleanText);
                    for (const filePath of afterFiles.files) {
                        try {
                            if (!fs.existsSync(filePath)) {
                                await bot.sendMessage(chatId, `⚠ Файл не найден: \`${filePath}\``, { parse_mode: 'Markdown' });
                                continue;
                            }
                            const stats = fs.statSync(filePath);
                            if (stats.size > 50 * 1024 * 1024) {
                                await bot.sendMessage(chatId, `⚠ Файл больше 50 МБ: \`${filePath}\``, { parse_mode: 'Markdown' });
                                continue;
                            }
                            await bot.sendChatAction(chatId, 'upload_document').catch(() => {});
                            await bot.sendDocument(chatId, filePath, {}, { filename: path.basename(filePath) });
                        } catch (e) {
                            await bot.sendMessage(chatId, `⚠ Ошибка отправки: ${e.message.slice(0, 200)}`);
                        }
                    }

                    for (const ask of afterAsks.asks) {
                        const choiceId = createPendingChoice(userId, ask.options);
                        const keyboard = {
                            inline_keyboard: ask.options.map((opt, i) => [{
                                text: opt.length > 60 ? opt.slice(0, 57) + '…' : opt,
                                callback_data: `choice:${choiceId}:${i}`
                            }])
                        };
                        await bot.sendMessage(chatId, '❓ ' + ask.question, { reply_markup: keyboard }).catch(e => {
                            console.error('send ASK failed:', e.message);
                        });
                    }

                    // Self-resume / anti-stall (Problem 1). An [[ASK]] means we wait for the USER,
                    // so never auto-resume then. Otherwise: explicit [[RESUME:N]] -> wake after N;
                    // a bare "I'll get back to you" promise with no actionable marker -> one nudge.
                    if (afterAsks.asks.length === 0) {
                        if (afterResume.delayMs != null) {
                            scheduleAutoResume(userId, chatId, sid, afterResume.delayMs, 'resume-marker');
                            log(`job ${jobId}: [[RESUME]] -> auto-resume in ${Math.round(afterResume.delayMs / 1000)}s`);
                        } else if (afterFiles.files.length === 0 && looksLikeStallPromise(cleanText)) {
                            scheduleAutoResume(userId, chatId, sid, 45 * 1000, 'stall-phrase');
                            log(`job ${jobId}: stall-phrase without [[RESUME]] -> auto-nudge in 45s`);
                        }
                    }
                }
                if (job.queueItemId) { removeQueuedPromptForUser(userId, job.queueItemId); queueRetryAttempts.delete(job.queueItemId); }
                log(`job ${jobId} delivered, session=${String(state.session_id || '').slice(0, 8)}…`);
            } else if (state.status === 'stopped') {
                if (statusMsgId) {
                    try {
                        await bot.editMessageText(renderStatus('⛔ Прервано пользователем'), {
                            chat_id: chatId, message_id: statusMsgId,
                            disable_web_page_preview: true
                        });
                    } catch {}
                }
                await bot.sendMessage(chatId, '⛔ Текущий запрос и все дочерние процессы прерваны.').catch(() => {});
            } else {
                const errMsg = state.error || 'Claude job failed';
                const quotaNotice = isOmniRouteQuotaNotice(errMsg);
                const transientApiError = isTransientClaudeApiError(errMsg, state);
                const authRouteError = isClaudeAuthRouteError(errMsg);
                if (statusMsgId) {
                    try {
                        await bot.editMessageText(renderStatus(quotaNotice ? '⏳ Лимиты Claude' : '⚠ Ошибка'), {
                            chat_id: chatId, message_id: statusMsgId,
                            disable_web_page_preview: true
                        });
                    } catch {}
                }
                let queueRetryHint = '';
                if (job.queueItemId) {
                    // Limit/quota ("ошибка по карте"): KEEP the message first in the queue and
                    // retry once the account limit frees, instead of dropping it. Other errors
                    // (auth-route, 5xx) are handled by their own immediate-retry paths below, so
                    // the queue item is dropped here and the retry job carries the work forward.
                    const limitError = quotaNotice || isRetryableLimitError(errMsg);
                    const attempts = (queueRetryAttempts.get(job.queueItemId) || 0) + 1;
                    if (limitError && attempts <= QUEUE_LIMIT_MAX_RETRIES) {
                        queueRetryAttempts.set(job.queueItemId, attempts);
                        nextQueueDrainDelayMs = nextClaudeQuotaRetryDelayMs();
                        const retryAt = new Date(Date.now() + nextQueueDrainDelayMs).toISOString();
                        mergeJobState(jobId, {
                            queueRetainedDueToQuota: true,
                            queueRetryDelayMs: nextQueueDrainDelayMs,
                            queueRetryAt: retryAt,
                            queueRetryAttempt: attempts
                        });
                        queueRetryHint = `\n\n🧾 Сообщение оставлено первым в очереди (лимит аккаунта). Попытка ${attempts}/${QUEUE_LIMIT_MAX_RETRIES}, автоповтор примерно через ${formatDelay(nextQueueDrainDelayMs)} — как только лимит освободится.`;
                    } else {
                        if (limitError) {
                            queueRetryHint = `\n\n🧾 Сообщение убрано из очереди: лимит не освободился за ${attempts - 1} автоповторов. Поставь его заново, когда будет квота.`;
                        }
                        queueRetryAttempts.delete(job.queueItemId);
                        removeQueuedPromptForUser(userId, job.queueItemId);
                    }
                }
                const resumeMissing = String(state.error || '').includes('No conversation found with session ID');
                const sid = resumeMissing
                    ? (state.sessionId || null)
                    : (state.session_id || state.observedSessionId || state.sessionId || null);
                if (sid && settings.rememberContext) {
                    const sessions = loadSessions();
                    if (transientApiError && state.sessionId && sid === state.sessionId) {
                        delete sessions[userId];
                        log(`dropped failed resume session for ${userId}: ${String(sid).slice(0, 8)}… after transient Claude API error`);
                    } else {
                        sessions[userId] = sid;
                    }
                    saveSessions(sessions);
                }
                const authRefreshText = [
                    state.authRefresh && state.authRefresh.error,
                    state.authRefresh && state.authRefresh.stdoutTail,
                    state.authRefresh && state.authRefresh.stderrTail
                ].filter(Boolean).join(' ');
                const authRefreshCanRetry = state.authRefresh && (
                    state.authRefresh.ok || /invalid_grant|No quota-eligible|нет свободного|ниже резерв/i.test(authRefreshText)
                );
                if (!quotaNotice && authRouteError && state.authRouteBlock && state.authRouteBlock.ok && authRefreshCanRetry && !state.authRetryOf) {
                    const retryNote = /No quota-eligible|нет свободного|ниже резерв/i.test(authRefreshText)
                        ? '🔁 Авторизация выбранного Claude-маршрута сломалась. Проверяю ротацию и реальные лимиты…'
                        : '🔁 Авторизация выбранного Claude-маршрута сломалась. Отключаю маршрут и повторяю запрос автоматически…';
                    mergeJobState(jobId, {
                        telegramStatus: 'auth_retry_started',
                        deliveredAt: new Date().toISOString(),
                        authRetryStartedAt: new Date().toISOString()
                    });
                    if (statusMsgId) {
                        try {
                            await bot.editMessageText(renderStatus(retryNote), {
                                chat_id: chatId, message_id: statusMsgId,
                                disable_web_page_preview: true
                            });
                        } catch {}
                    } else {
                        await bot.sendMessage(chatId, retryNote).catch(() => {});
                    }
                    clearCurrentJob(userId, jobId);
                    const retryJobId = startClaudeJob(userId, chatId, job.prompt || '', settings, job.sessionId || null);
                    mergeJobState(retryJobId, {
                        authRetryOf: jobId,
                        authRetryReason: 'invalid_auth_credentials',
                        authRetrySourceConnectionId: state.authRouteBlock.connectionId || null,
                        authRetrySourceConnectionName: state.authRouteBlock.connectionName || null
                    });
                    mergeJobState(jobId, { authRetryJobId: retryJobId });
                    log(`auth route retry: old=${jobId}, new=${retryJobId}, bad=${state.authRouteBlock.connectionId || 'unknown'}`);
                    startJobMonitor(retryJobId, { statusMsgId, replayFromStart: true });
                    return;
                }

                // Auto-retry transient Anthropic server errors (5xx including 529 "Server is
                // temporarily limiting requests"). Same shape as auth-route retry above: spawn a
                // new job with the same prompt+sessionId, capped at 3 attempts via chain counter.
                const transientAttemptsSoFar = Number(state.transientRetryAttempts || 0);
                if (!quotaNotice && !authRouteError && transientApiError && transientAttemptsSoFar < 3 && !state.authRetryOf) {
                    const attempt = transientAttemptsSoFar + 1;
                    const backoffMs = [5000, 10000, 20000][attempt - 1];
                    const retryNote = `⏳ Сервер Anthropic временно перегружен (5xx). Повтор автоматически через ${Math.round(backoffMs / 1000)} сек… (попытка ${attempt}/3)`;
                    if (statusMsgId) {
                        try { await bot.editMessageText(renderStatus(retryNote), { chat_id: chatId, message_id: statusMsgId, disable_web_page_preview: true }); } catch {}
                    } else {
                        await bot.sendMessage(chatId, retryNote).catch(() => {});
                    }
                    mergeJobState(jobId, {
                        telegramStatus: 'transient_retry_started',
                        deliveredAt: new Date().toISOString(),
                        transientRetryStartedAt: new Date().toISOString()
                    });
                    clearCurrentJob(userId, jobId);
                    await new Promise(r => setTimeout(r, backoffMs));
                    const retryJobId = startClaudeJob(userId, chatId, job.prompt || '', settings, job.sessionId || null);
                    mergeJobState(retryJobId, {
                        transientRetryOf: jobId,
                        transientRetryAttempts: attempt,
                        transientRetryReason: '5xx Anthropic server error'
                    });
                    mergeJobState(jobId, { transientRetryJobId: retryJobId });
                    log(`transient retry: old=${jobId}, new=${retryJobId}, attempt=${attempt}/3`);
                    startJobMonitor(retryJobId, { statusMsgId, replayFromStart: true });
                    return;
                }

                let hint = '';
                if (!quotaNotice && transientApiError && state.sessionId) {
                    hint = '\n\nℹ Похоже, зависла текущая Claude-сессия. Я сбросил её; следующий запрос пойдёт с нового контекста.';
                } else if (!quotaNotice && authRouteError) {
                    if (state.authRefresh && state.authRefresh.ok === false && /No quota-eligible|нет свободного|ниже резерв/i.test(authRefreshText)) {
                        hint = '\n\nℹ Плохой Claude-маршрут заблокирован, но сейчас нет свободного аккаунта выше резервов. Повтори позже, когда освободится 5ч/7д лимит.';
                    } else if (state.authRefresh && state.authRefresh.ok === false && /invalid_grant/i.test(authRefreshText)) {
                        hint = '\n\nℹ OAuth refresh token этого Claude-маршрута больше не принимается. Маршрут отключён; нужен новый full OAuth login/credentials для этого аккаунта.';
                    } else {
                        hint = '\n\nℹ Это проблема авторизации выбранного Claude-маршрута. Я обновлю OAuth/переключу маршрут; повтори запрос.';
                    }
                } else if (!quotaNotice && sid) {
                    hint = '\n\nℹ Сессия сохранена. Просто напиши «продолжай» — попробую с того же места.';
                }
                // Rewrite well-known Anthropic error shapes into something the user can act on.
                // Falls through to the raw message when nothing matches.
                const humanized = humanizeClaudeError(errMsg);
                const userFacingMsg = humanized.kind ? humanized.text : errMsg;
                const prefix = quotaNotice ? '' : (humanized.kind ? '' : '⚠ Ошибка:\n');
                for (const chunk of splitForTelegram(prefix + userFacingMsg + hint + queueRetryHint, config.maxMessageLength || 3800)) {
                    await bot.sendMessage(chatId, chunk).catch(() => {});
                }
            }
            mergeJobState(jobId, { telegramStatus: 'delivered', deliveredAt: new Date().toISOString() });
        } catch (err) {
            mergeJobState(jobId, { telegramStatus: 'delivery_error', deliveryError: err.message });
            throw err;
        } finally {
            clearCurrentJob(userId, jobId);
            activeJobMonitors.delete(jobId);
            scheduleQueuedMessageDrain(userId, chatId, nextQueueDrainDelayMs);
        }
    }

    const typingInterval = setInterval(() => {
        const current = getCurrentLiveJob(userId);
        const state = readJobState(jobId);
        if (!current || current.jobId !== jobId || !isJobLive(state)) {
            clearInterval(typingInterval);
            return;
        }
        bot.sendChatAction(chatId, 'typing').catch(() => {});
    }, 4000);
    const pollInterval = setInterval(async () => {
        try {
            writeHeartbeat();
            const read = readNewEvents(jobId, eventOffset);
            eventOffset = read.offset;
            for (const event of read.events) {
                if (settings.showProgress) {
                    for (const line of collectStepFromEvent(event)) {
                        steps.push(line);
                        refreshStatus();
                    }
                    for (const [prefix, text] of collectThinkingFromEvent(event)) {
                        sendThinking(prefix, text);
                    }
                }
            }
            const state = readJobState(jobId);
            const current = getCurrentLiveJob(userId);
            if (!state || (current && current.jobId !== jobId)) {
                clearInterval(pollInterval);
                clearInterval(typingInterval);
                activeJobMonitors.delete(jobId);
                log(`job monitor ${jobId} stopped: ${state ? 'superseded' : 'missing state'}`);
                return;
            }
            if (settings.showProgress && statusMsgId && state.status === 'running') {
                const now = Date.now();
                if (now - lastIdleStatusAt > 15000) {
                    lastIdleStatusAt = now;
                    refreshStatus();
                }
            }
            if (['done', 'error', 'stopped'].includes(state.status) && !state.deliveredAt) {
                clearInterval(pollInterval);
                clearInterval(typingInterval);
                await deliverFinal(state);
            }
        } catch (err) {
            log(`job monitor error for ${jobId}:`, err.message);
        }
    }, 2000);

    pollInterval.unref();
    typingInterval.unref();
}

function recoverActiveJobs() {
    for (const [userId, jobId] of Object.entries(loadCurrentJobs())) {
        const state = readJobState(jobId);
        if (!state) {
            clearCurrentJob(userId, jobId);
            continue;
        }
        if (['done', 'error', 'stopped'].includes(state.status) && state.deliveredAt) {
            clearCurrentJob(userId, jobId);
            continue;
        }
        startJobMonitor(jobId, { replayFromStart: false });
        log(`recovered job monitor ${jobId}, status=${state.status}`);
    }
}

// --- Media group batching ---
// Telegram отправляет каждую картинку альбома отдельным сообщением.
// Собираем их за ~700мс и обрабатываем одним промптом.
const mediaGroups = new Map(); // groupId -> { items: [{msg, fileInfo}], timer, chatId, userId, caption }
const MEDIA_GROUP_FLUSH_MS = 700;

// --- Text batching ---
// Если юзер шлёт несколько текстовых сообщений подряд (Telegram режет длинные сообщения,
// или просто торопится), склеиваем их в один промпт.
const userTextBatches = new Map(); // userId -> { items: [str], timer, chatId }
const TEXT_BATCH_FLUSH_MS = 900;

function flushUserTextBatch(userId) {
    const b = userTextBatches.get(userId);
    if (!b) return;
    userTextBatches.delete(userId);
    clearTimeout(b.timer);

    const combined = b.items.join('\n\n');
    log(`flushing batch of ${b.items.length} text msg(s) from ${userId}`);
    enqueueForUser(userId, async () => {
        await processUserMessage(userId, b.chatId, combined);
    });
}

function flushMediaGroup(groupId) {
    const g = mediaGroups.get(groupId);
    if (!g) return;
    mediaGroups.delete(groupId);
    clearTimeout(g.timer);

    enqueueForUser(g.userId, async () => {
        const fileLines = g.items.map((it, i) =>
            `${i + 1}. ${FILE_TYPE_LABELS[it.fileInfo.kind] || 'файл'}: ${it.fileInfo.path}`
        ).join('\n');
        const claudePrompt =
            `Пользователь прислал ${g.items.length} файлов одним альбомом.\n` +
            `ФАЙЛЫ:\n${fileLines}\n` +
            (g.caption ? `Подпись пользователя: ${g.caption}\n` : '') +
            `\nОбработай. Если подписи нет — опиши коротко что на каждом.`;
        log(`processing media group ${groupId}, ${g.items.length} items`);
        await processUserMessage(g.userId, g.chatId, claudePrompt);
    });
}

bot.on('message', async (msg) => {
    writeHeartbeat();
    const userId = msg.from.id;
    const chatId = msg.chat.id;

    if (!isAllowed(userId)) {
        bot.sendMessage(chatId, `Доступ запрещён. Ваш ID: \`${userId}\``, { parse_mode: 'Markdown' });
        log(`REJECTED user ${userId} (@${msg.from.username || '?'})`);
        return;
    }

    log(`msg from ${userId}: ${msg.text ? `"${msg.text.slice(0, 60)}"` : (msg.photo ? '[photo]' : msg.document ? '[doc]' : msg.voice ? '[voice]' : msg.audio ? '[audio]' : msg.video ? '[video]' : '[other]')}${msg.media_group_id ? ` (group ${msg.media_group_id})` : ''}`);

    // --- slash commands ---
    if (msg.text) {
        if (msg.text === '/start') { bot.sendMessage(chatId, welcomeText(), { reply_markup: mainMenuKeyboard() }); return; }
        if (msg.text === '/menu')  { bot.sendMessage(chatId, '🏠 Главное меню', { reply_markup: mainMenuKeyboard() }); return; }
        if (msg.text === '/new' || msg.text === '/reset') {
            const sessions = loadSessions(); rememberPrevSession(userId, sessions[userId]); delete sessions[userId]; saveSessions(sessions);
            bot.sendMessage(chatId, '✓ Новый диалог. (Вернуться в прошлый — /resume)'); return;
        }
        if (msg.text === '/resume' || msg.text === '/prev') {
            const prev = loadPrev(); const sid = prev[userId];
            if (!sid) { bot.sendMessage(chatId, 'Нет предыдущего диалога для возврата.'); return; }
            const sessions = loadSessions(); const cur = sessions[userId];
            sessions[userId] = sid; saveSessions(sessions);
            if (cur && cur !== sid) { prev[userId] = cur; savePrev(prev); }  // toggle: /resume снова вернёт обратно
            bot.sendMessage(chatId, '↩️ Вернул прошлый диалог — контекст на месте, продолжай.'); return;
        }
        if (msg.text === '/voice') {
            const cur = getUserSettings(userId);
            const upd = setUserSettings(userId, { voiceReply: !cur.voiceReply });
            bot.sendMessage(chatId, upd.voiceReply ? '🔊 Голосовые ответы ВКЛ — буду дублировать ответ голосом (Gemini TTS).' : '🔊 Голосовые ответы выкл.'); return;
        }
        if (msg.text === '/stop') {
            const stoppedJob = stopActiveJobForUser(userId);
            if (stoppedJob) {
                markRecentlyStopped(userId);
                bot.sendMessage(chatId, `⛔ Останавливаю job \`${stoppedJob.jobId}\`.`, { parse_mode: 'Markdown' });
                log(`/stop by ${userId} — stopping job ${stoppedJob.jobId}`);
            } else {
                const proc = userActiveClaude.get(userId);
                if (proc) {
                    markRecentlyStopped(userId);
                    killProcessTree(proc);
                    userActiveClaude.delete(userId);
                    bot.sendMessage(chatId, '⛔ Остановлено. Текущий запрос и все его дочерние процессы прерваны.');
                    log(`/stop by ${userId} — killed legacy PID tree ${proc.pid}`);
                } else {
                    bot.sendMessage(chatId, 'Сейчас ничего не выполняется.');
                }
            }
            return;
        }
        if (msg.text === '/settings') {
            bot.sendMessage(chatId, '⚙ Настройки\n\nНажми, чтобы изменить:',
                { reply_markup: settingsMenuKeyboard(getUserSettings(userId)) }); return;
        }
        if (msg.text === '/status') { bot.sendMessage(chatId, statusText(userId), { parse_mode: 'Markdown' }); return; }
        if (msg.text === '/queue') { bot.sendMessage(chatId, queueStatusText(userId)); return; }
        if (msg.text === '/clearqueue') {
            const removed = clearQueuedPromptsForUser(userId);
            bot.sendMessage(chatId, removed ? `✓ Очередь очищена: ${removed}` : 'Очередь уже пустая.');
            return;
        }
        if (msg.text === '/help')   { bot.sendMessage(chatId, helpText(), { parse_mode: 'Markdown' }); return; }
    }

    // --- file download (if any) ---
    let fileInfo = null;
    const hasFile = msg.document || msg.photo || msg.voice || msg.audio || msg.video || msg.video_note || msg.sticker;
    if (hasFile) {
        bot.sendChatAction(chatId, 'upload_document').catch(() => {});
        try {
            fileInfo = await downloadIncomingFile(bot, msg);
            log(`downloaded: ${fileInfo.path}`);
        } catch (e) {
            const errMsg = String(e.message || e);
            log('download failed:', errMsg);
            if (errMsg.includes('file is too big') || errMsg.includes('FILE_TOO_LARGE')) {
                bot.sendMessage(chatId, '⚠ Файл слишком большой (лимит 20 МБ).');
            } else {
                bot.sendMessage(chatId, '⚠ Не удалось скачать файл: ' + errMsg.slice(0, 300));
            }
            return;
        }
    }

    // --- media group: batch first ---
    if (fileInfo && msg.media_group_id) {
        const gid = msg.media_group_id;
        let g = mediaGroups.get(gid);
        if (!g) {
            g = { items: [], userId, chatId, caption: msg.caption || '', timer: null };
            mediaGroups.set(gid, g);
        }
        if (msg.caption && !g.caption) g.caption = msg.caption;
        g.items.push({ msg, fileInfo });
        if (g.timer) clearTimeout(g.timer);
        g.timer = setTimeout(() => flushMediaGroup(gid), MEDIA_GROUP_FLUSH_MS);
        return; // will be processed when group flushes
    }

    const userText = msg.text || msg.caption || '';
    if (!fileInfo && !userText) { bot.sendMessage(chatId, '🤷 Пустое сообщение.'); return; }

    // --- File (single, with optional caption) — process immediately ---
    if (fileInfo) {
        const kindLabel = FILE_TYPE_LABELS[fileInfo.kind] || 'файл';
        const claudePrompt =
            `Пользователь прислал ${kindLabel}.\n` +
            `ФАЙЛ: ${fileInfo.path}\n` +
            (userText ? `Подпись пользователя: ${userText}\n` : '') +
            `\nОбработай. Если подписи нет — опиши коротко что в файле.`;
        enqueueForUser(userId, async () => {
            log(`processing for ${userId}: ${claudePrompt.slice(0, 80).replace(/\n/g, ' ')}…`);
            await processUserMessage(userId, chatId, claudePrompt);
        });
        return;
    }

    // --- Pure text — batch with rapid follow-ups ---
    // Если придут ещё сообщения в ближайшие 900мс, они склеятся в один промпт.
    let b = userTextBatches.get(userId);
    if (!b) {
        b = { items: [], chatId, timer: null };
        userTextBatches.set(userId, b);
    }
    b.items.push(userText);
    if (b.timer) clearTimeout(b.timer);
    b.timer = setTimeout(() => flushUserTextBatch(userId), TEXT_BATCH_FLUSH_MS);
});

async function processUserMessage(userId, chatId, prompt, options = {}) {
    // A real user message (incl. a queued one being drained) cancels any pending self-resume
    // chain and resets its counter — the user is driving again.
    resetAutoResume(userId);
    const current = getCurrentLiveJob(userId);
    if (current) {
        if (options.fromQueue) return { started: false, busy: true };
        const queued = queuePromptForUser(userId, chatId, prompt, options.source || 'message');
        const state = current.state;
        await bot.sendMessage(
            chatId,
            '📥 Сообщение поставлено в очередь.\n' +
            `Позиция: ${queued.position}.\n` +
            `Сейчас выполняется job ${current.jobId}.\n` +
            `Статус: ${state.status || 'running'}.\n` +
            `Последняя активность: ${formatAge(state.lastActivityAt)} назад.\n\n` +
            'После ответа я автоматически запущу следующее сообщение. /queue — посмотреть очередь, /clearqueue — очистить.'
        ).catch(() => {});
        return { started: false, queued: true, queueItemId: queued.item.id };
    }

    const startTs = Date.now();
    const settings = getUserSettings(userId);
    const sessions = loadSessions();
    const existingSession = sessions[userId];
    const useResume = settings.rememberContext && !!existingSession;
    const fullPrompt = buildPromptPrefix(settings, !useResume) + prompt;

    log(`create job for ${userId}, session=${existingSession ? existingSession.slice(0, 8) + '…' : 'NEW'}, fullAccess=${settings.fullAccess}`);
    bot.sendChatAction(chatId, 'typing').catch(() => {});

    let statusMsgId = null;
    if (settings.showProgress) {
        try {
            const m = await bot.sendMessage(chatId, '🤔 Думаю…');
            statusMsgId = m.message_id;
        } catch {}
    }

    try {
        const jobId = startClaudeJob(userId, chatId, fullPrompt, settings, useResume ? existingSession : null, {
            fromQueue: Boolean(options.fromQueue),
            queueItemId: options.queueItemId || null,
            pinnedConnectionId: useResume ? getSessionAccount(existingSession) : null
        });
        log(`job ${jobId} started for ${userId} in ${Math.round((Date.now() - startTs) / 1000)}s`);
        startJobMonitor(jobId, { statusMsgId, replayFromStart: true });
        return { started: true, jobId };
    } catch (err) {
        if (statusMsgId) {
            try {
                await bot.editMessageText('⚠ Не удалось запустить Claude job', {
                    chat_id: chatId, message_id: statusMsgId,
                    disable_web_page_preview: true
                });
            } catch {}
        }
        log(`job create ERROR for ${userId}:`, err.message);
        await bot.sendMessage(chatId, '⚠ Не удалось запустить задачу:\n' + String(err.message || err)).catch(() => {});
        return { started: false, error: err };
    }
}

async function processUserMessageLegacy(userId, chatId, prompt) {
    const startTs = Date.now();
    const settings = getUserSettings(userId);
    const sessions = loadSessions();
    const existingSession = sessions[userId];
    log(`spawn claude for ${userId}, session=${existingSession ? existingSession.slice(0, 8) + '…' : 'NEW'}, fullAccess=${settings.fullAccess}`);
    const useResume = settings.rememberContext && !!existingSession;
    const isFirstMessage = !useResume;
    const fullPrompt = buildPromptPrefix(settings, isFirstMessage) + prompt;

    // initial typing
    bot.sendChatAction(chatId, 'typing').catch(() => {});
    const typingInterval = setInterval(() => {
        const proc = userActiveClaude.get(userId);
        if (!proc || proc.killed) {
            clearInterval(typingInterval);
            return;
        }
        bot.sendChatAction(chatId, 'typing').catch(() => {});
    }, 4000);

    // Status message that gets edited as steps happen
    let statusMsgId = null;
    if (settings.showProgress) {
        try {
            const m = await bot.sendMessage(chatId, '🤔 Думаю…');
            statusMsgId = m.message_id;
        } catch (e) { /* ignore */ }
    }

    const steps = [];
    let lastEdit = 0;
    let editScheduled = false;
    const EDIT_THROTTLE_MS = 2500;
    const MAX_STATUS_CHARS = 3500;

    function renderStatus() {
        // Show as many recent steps as fit into MAX_STATUS_CHARS, starting from the latest
        let total = 0;
        const lines = [];
        for (let i = steps.length - 1; i >= 0; i--) {
            const line = steps[i];
            const add = line.length + 1;
            if (total + add > MAX_STATUS_CHARS) {
                lines.unshift(`… (${i + 1} ранее)`);
                break;
            }
            total += add;
            lines.unshift(line);
        }
        return lines.length ? lines.join('\n') : '🤔 Думаю…';
    }

    async function refreshStatus(force = false) {
        if (!statusMsgId) return;
        const now = Date.now();
        if (!force && now - lastEdit < EDIT_THROTTLE_MS) {
            if (editScheduled) return;
            editScheduled = true;
            setTimeout(() => { editScheduled = false; refreshStatus(true).catch(() => {}); }, EDIT_THROTTLE_MS - (now - lastEdit));
            return;
        }
        lastEdit = now;
        try {
            await bot.editMessageText(renderStatus(), {
                chat_id: chatId, message_id: statusMsgId,
                disable_web_page_preview: true
            });
        } catch (e) {
            // ignore "message is not modified" / rate limits
        }
    }

    // Queue thinking messages so they appear in order
    let thinkingQueue = Promise.resolve();
    const sentLiveTexts = [];
    function sendThinking(prefix, fullText) {
        const normalized = normalizeLiveText(fullText);
        if (normalized) sentLiveTexts.push(normalized);
        thinkingQueue = thinkingQueue.then(async () => {
            await sendRichMessage(chatId, prefix + ' ' + fullText);
        });
    }

    try {
        const result = await callClaudeStream(
            fullPrompt,
            settings,
            useResume ? existingSession : null,
            (event) => {
                if (!settings.showProgress) return;
                if (event.type === 'assistant' && event.message && Array.isArray(event.message.content)) {
                    const blocks = event.message.content;
                    const hasToolUse = blocks.some(b => b.type === 'tool_use');
                    for (const block of blocks) {
                        if (block.type === 'tool_use') {
                            steps.push(describeToolUse(block.name, block.input));
                            refreshStatus();
                        } else if (block.type === 'text' && block.text && block.text.trim()) {
                            if (looksLikeLeakedToolCall(block.text)) {
                                sendThinking('⚠', LEAK_NOTICE);
                            } else {
                                sendThinking(hasToolUse ? '💭' : '💬', block.text.trim());
                            }
                        } else if (block.type === 'thinking' && block.thinking && block.thinking.trim()) {
                            sendThinking('🧠', block.thinking.trim());
                        }
                    }
                }
            },
            (proc) => {
                // запомним процесс, чтобы можно было прервать через /stop
                userActiveClaude.set(userId, proc);
                proc.once('exit', () => {
                    if (userActiveClaude.get(userId) === proc) {
                        userActiveClaude.delete(userId);
                    }
                });
            }
        );

        // Дождёмся, пока все мысли отправятся, прежде чем слать финальный ответ
        await thinkingQueue.catch(() => {});

        clearInterval(typingInterval);

        const rawText = result.result || result.message || '';
        const leaked = looksLikeLeakedToolCall(rawText);
        let droppedSession = false;
        if (leaked) {
            // First leak keeps the session (preserve context); 2nd consecutive leak drops it.
            leakCounts[userId] = (leakCounts[userId] || 0) + 1;
            if (leakCounts[userId] >= 2) {
                if (sessions[userId]) { rememberPrevSession(userId, sessions[userId]); delete sessions[userId]; saveSessions(sessions); }
                leakCounts[userId] = 0;
                droppedSession = true;
                log(`claude tool-call-as-text leak (repeat) for ${userId} -> session DROPPED`);
            } else {
                if (result.session_id && settings.rememberContext) { sessions[userId] = result.session_id; saveSessions(sessions); }
                log(`claude tool-call-as-text leak (1st) for ${userId} -> session KEPT for retry`);
            }
        } else {
            leakCounts[userId] = 0;
            if (result.session_id && settings.rememberContext) {
                sessions[userId] = result.session_id;
                saveSessions(sessions);
            }
        }

        log(`claude done for ${userId} in ${Math.round((Date.now() - startTs) / 1000)}s, steps=${steps.length}, session=${(result.session_id || '').slice(0, 8)}…`);

        const afterFiles = extractFilesToSend(rawText);
        const afterAsks = extractAsks(afterFiles.text);
        const cleanText = afterAsks.text;
        const files = afterFiles.files;
        const asks = afterAsks.asks;

        // Delete or finalize status message
        if (statusMsgId) {
            try {
                if (steps.length === 0) {
                    await bot.deleteMessage(chatId, statusMsgId);
                } else {
                    const finalStatus = renderStatus() + '\n\n✅ Готово';
                    await bot.editMessageText(finalStatus, {
                        chat_id: chatId, message_id: statusMsgId,
                        disable_web_page_preview: true
                    });
                }
            } catch (e) { /* ignore */ }
        }

        if (leaked) {
            await bot.sendMessage(chatId, droppedSession ? LEAK_NOTICE : LEAK_NOTICE_KEPT).catch(() => {});
        } else if (cleanText.trim() && !isAlreadySentLiveText(cleanText, sentLiveTexts)) {
            await sendRichMessage(chatId, cleanText);
        }
        if (!leaked) await maybeSendVoice(chatId, settings, cleanText);
        for (const filePath of files) {
            try {
                if (!fs.existsSync(filePath)) {
                    await bot.sendMessage(chatId, `⚠ Файл не найден: \`${filePath}\``, { parse_mode: 'Markdown' });
                    continue;
                }
                const stats = fs.statSync(filePath);
                if (stats.size > 50 * 1024 * 1024) {
                    await bot.sendMessage(chatId, `⚠ Файл больше 50 МБ: \`${filePath}\``, { parse_mode: 'Markdown' });
                    continue;
                }
                await bot.sendChatAction(chatId, 'upload_document').catch(() => {});
                await bot.sendDocument(chatId, filePath, {}, { filename: path.basename(filePath) });
            } catch (e) {
                await bot.sendMessage(chatId, `⚠ Ошибка отправки: ${e.message.slice(0, 200)}`);
            }
        }

        // Send any ASK markers as inline-keyboard questions
        for (const ask of asks) {
            const choiceId = createPendingChoice(userId, ask.options);
            const keyboard = {
                inline_keyboard: ask.options.map((opt, i) => [{
                    text: opt.length > 60 ? opt.slice(0, 57) + '…' : opt,
                    callback_data: `choice:${choiceId}:${i}`
                }])
            };
            await bot.sendMessage(chatId, '❓ ' + ask.question, { reply_markup: keyboard }).catch(e => {
                console.error('send ASK failed:', e.message);
            });
        }
    } catch (err) {
        clearInterval(typingInterval);

        const wasManuallyStopped = recentlyStoppedUsers.has(userId);

        // Даже если упало — сохраняем session_id, чтобы можно было /resume и продолжить
        if (err.observedSessionId && settings.rememberContext) {
            sessions[userId] = err.observedSessionId;
            saveSessions(sessions);
            log(`saved session ${err.observedSessionId.slice(0, 8)}… despite error`);
        }

        if (statusMsgId) {
            try {
                await bot.editMessageText(
                    wasManuallyStopped ? renderStatus() + '\n\n⛔ Прервано пользователем' : renderStatus() + '\n\n' + (isOmniRouteQuotaNotice(err && err.message) ? '⏳ Лимиты Claude' : '⚠ Ошибка'),
                    { chat_id: chatId, message_id: statusMsgId, disable_web_page_preview: true }
                );
            } catch {}
        }
        log(`${wasManuallyStopped ? 'STOPPED' : 'ERROR'} for ${userId} after ${Math.round((Date.now() - startTs) / 1000)}s, steps=${steps.length}:`, err.message);

        if (!wasManuallyStopped) {
            const errMsg = String(err.message || err);
            const quotaNotice = isOmniRouteQuotaNotice(errMsg);
            const hint = !quotaNotice && err.observedSessionId
                ? '\n\nℹ Сессия сохранена. Просто напиши «продолжай» — попробую с того же места.'
                : '';
            const prefix = quotaNotice ? '' : '⚠ Ошибка:\n';
            for (const chunk of splitForTelegram(prefix + errMsg + hint, config.maxMessageLength || 3800)) {
                await bot.sendMessage(chatId, chunk).catch(() => {});
            }
        }
    }
}

// --- inline keyboard ---
bot.on('callback_query', async (query) => {
    writeHeartbeat();
    const userId = query.from && query.from.id;
    const data = query.data || '';
    let callbackAnswered = false;
    const answerCallback = async (options = {}) => {
        if (callbackAnswered) return;
        callbackAnswered = true;
        try { await bot.answerCallbackQuery(query.id, options); }
        catch (e) { log('answerCallbackQuery failed:', e.message); }
    };

    log(`callback from ${userId}: ${data || '(empty)'}${query.message ? '' : ' (no message)'}`);

    if (!isAllowed(userId)) {
        await answerCallback({ text: 'Доступ запрещён', show_alert: true }); return;
    }
    if (!query.message) {
        await answerCallback({ text: 'Сообщение с кнопкой недоступно', show_alert: true }); return;
    }

    const chatId = query.message.chat.id;
    const msgId = query.message.message_id;
    try {
        // Handle ASK button click
        if (data.startsWith('choice:')) {
            const parts = data.split(':');
            const choiceId = parts[1];
            const index = parseInt(parts[2], 10);
            const choice = pendingChoices.get(choiceId);

            if (!choice || choice.userId !== userId) {
                await answerCallback({ text: '⌛ Выбор устарел или уже использован', show_alert: false });
                return;
            }
            if (Number.isNaN(index) || index < 0 || index >= choice.options.length) {
                await answerCallback({ text: 'Неверный вариант', show_alert: false });
                return;
            }
            const selected = choice.options[index];
            pendingChoices.delete(choiceId);
            savePendingChoices();
            log(`choice selected by ${userId}: ${selected.slice(0, 120)}`);

            // Acknowledge button press
            await answerCallback({ text: '✓ ' + selected.slice(0, 50) });

            // Update the question message: keep question, replace keyboard with selected
            try {
                const questionText = (query.message.text || '').replace(/^❓ /, '');
                await bot.editMessageText(`❓ ${questionText}\n\n✓ Выбрано: ${selected}`, {
                    chat_id: chatId, message_id: msgId
                });
            } catch (e) {
                log('choice message edit failed:', e.message);
            }

            // Send the chosen text back to Claude as if user typed it.
            // Keep it on the same per-user queue as normal messages; otherwise
            // a button press can overlap an already running Telegram request.
            enqueueForUser(userId, async () => {
                await processUserMessage(userId, chatId, selected);
            });
            return;
        }

        if (data === 'menu:main') {
            await answerCallback();
            await bot.editMessageText(welcomeText(), { chat_id: chatId, message_id: msgId, reply_markup: mainMenuKeyboard() });
        } else if (data === 'menu:settings') {
            await answerCallback();
            await bot.editMessageText('⚙ Настройки\n\nНажми, чтобы изменить:', {
                chat_id: chatId, message_id: msgId,
                reply_markup: settingsMenuKeyboard(getUserSettings(userId))
            });
        } else if (data === 'cmd:new') {
            const sessions = loadSessions(); delete sessions[userId]; saveSessions(sessions);
            await answerCallback({ text: '✓ Контекст сброшен' });
            await bot.sendMessage(chatId, '✓ Новый диалог.'); return;
        } else if (data === 'cmd:stop') {
            const stoppedJob = stopActiveJobForUser(userId);
            if (stoppedJob) {
                markRecentlyStopped(userId);
                await answerCallback({ text: '⛔ Останавливаю' });
                await bot.sendMessage(chatId, `⛔ Останавливаю job \`${stoppedJob.jobId}\`.`, { parse_mode: 'Markdown' });
                log(`/stop by ${userId} via button — stopping job ${stoppedJob.jobId}`);
            } else {
                const proc = userActiveClaude.get(userId);
                if (proc) {
                    markRecentlyStopped(userId);
                    killProcessTree(proc);
                    userActiveClaude.delete(userId);
                    await answerCallback({ text: '⛔ Остановлено' });
                    await bot.sendMessage(chatId, '⛔ Текущий запрос и все дочерние процессы прерваны.');
                    log(`/stop by ${userId} via button — killed legacy PID tree ${proc.pid}`);
                } else {
                    await answerCallback({ text: 'Ничего не выполняется', show_alert: false });
                }
            }
            return;
        } else if (data === 'cmd:status') {
            await answerCallback();
            await bot.sendMessage(chatId, statusText(userId), { parse_mode: 'Markdown' });
            return;
        } else if (data === 'cmd:help') {
            await answerCallback();
            await bot.sendMessage(chatId, helpText(), { parse_mode: 'Markdown' });
            return;
        } else if (data.startsWith('set:')) {
            const key = data.slice(4);
            const cur = getUserSettings(userId);
            let updated;
            if (key === 'language') {
                const o = ['ru', 'en', 'auto']; updated = setUserSettings(userId, { language: o[(o.indexOf(cur.language) + 1) % o.length] });
            } else if (key === 'responseLength') {
                const o = ['brief', 'normal', 'detailed']; updated = setUserSettings(userId, { responseLength: o[(o.indexOf(cur.responseLength) + 1) % o.length] });
            } else if (['rememberContext', 'fullAccess', 'webSearch', 'showProgress', 'voiceReply'].includes(key)) {
                updated = setUserSettings(userId, { [key]: !cur[key] });
            }
            if (!updated) {
                await answerCallback({ text: 'Неизвестная настройка', show_alert: false }); return;
            }
            await bot.editMessageReplyMarkup(settingsMenuKeyboard(updated), { chat_id: chatId, message_id: msgId });
            await answerCallback({ text: '✓ Сохранено' }); return;
        }
        await answerCallback();
    } catch (err) {
        log('callback_query error:', err.message);
        await answerCallback({ text: 'Ошибка: ' + err.message.slice(0, 100), show_alert: true });
    }
});

bot.on('polling_error', err => console.error('polling_error:', err.message));

bot.setMyCommands([
    { command: 'menu', description: 'Главное меню' },
    { command: 'new', description: 'Новый диалог (сбросить контекст)' },
    { command: 'stop', description: 'Прервать текущий запрос' },
    { command: 'queue', description: 'Очередь сообщений' },
    { command: 'clearqueue', description: 'Очистить очередь' },
    { command: 'settings', description: 'Настройки' },
    { command: 'status', description: 'Статус сессии' },
    { command: 'help', description: 'Помощь' }
]).catch(err => console.error('setMyCommands failed:', err.message));

console.log(`=== Claude Telegram Bot [${BOT_ID}] ===`);
console.log('Config file:    ', configPath);
console.log('Telegram bot:   ', config.label || '(no label)');
console.log('Allowed users:  ', config.allowedUserIds.join(', '));
console.log('Workdir:        ', config.workdir);
console.log('Sessions file:  ', SESSIONS_FILE);
console.log('Settings file:  ', SETTINGS_FILE);
console.log('Incoming dir:   ', INCOMING_DIR);
console.log('Runs dir:       ', RUNS_DIR);
console.log('Message queue: ', MESSAGE_QUEUE_FILE);
recoverActiveJobs();
recoverQueuedMessages();
console.log('Polling Telegram...');
