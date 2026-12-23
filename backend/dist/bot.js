"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.sniperReady = exports.activeSockets = void 0;
exports.fmtMins = fmtMins;
exports.parseActiveDays = parseActiveDays;
exports.emitLog = emitLog;
exports.startBotForUser = startBotForUser;
exports.refreshSniperReadiness = refreshSniperReadiness;
exports.getSocket = getSocket;
exports.getAllSockets = getAllSockets;
const baileys_1 = __importStar(require("@whiskeysockets/baileys"));
const pino_1 = __importDefault(require("pino"));
const path_1 = __importDefault(require("path"));
const fs_1 = __importDefault(require("fs"));
const database_1 = __importStar(require("./database"));
const qrcode_1 = __importDefault(require("qrcode"));
const node_cache_1 = __importDefault(require("node-cache"));
const sessionsDir = path_1.default.join(__dirname, "..", "sessions");
if (!fs_1.default.existsSync(sessionsDir)) {
    fs_1.default.mkdirSync(sessionsDir, { recursive: true });
}
exports.activeSockets = new Map();
const reconnectAttempts = new Map();
exports.sniperReady = new Map();
const activeConfigs = new Map();
const lastWarmAt = new Map();
const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
function fmtMins(m) {
    const h = Math.floor(m / 60), mm = m % 60;
    const h12 = ((h + 11) % 12) + 1;
    return `${h12}:${String(mm).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}
function parseActiveDays(raw) {
    const str = typeof raw === "string" && raw.length ? raw : "1,2,3,4,5";
    return new Set(str
        .split(",")
        .map((d) => parseInt(d, 10))
        .filter((d) => d >= 0 && d <= 6));
}
function toActiveConfig(user) {
    return {
        target_group_id: user.target_group_id,
        delay_tier: user.delay_tier,
        name: user.name,
        active_days: parseActiveDays(user.active_days),
        window_start: Number.isInteger(user.window_start) ? user.window_start : WINDOW_START,
        window_end: Number.isInteger(user.window_end) ? user.window_end : WINDOW_END,
    };
}
// Africa/Lagos is fixed UTC+1 (no DST) — shift once, read UTC fields. Much
// cheaper than toLocaleString() on the hot path.
function lagosNow() {
    const d = new Date(Date.now() + 3600_000);
    return {
        day: d.getUTCDay(),
        hours: d.getUTCHours(),
        minutes: d.getUTCMinutes(),
        totalMins: d.getUTCHours() * 60 + d.getUTCMinutes(),
        dateStr: d.toISOString().slice(0, 10),
    };
}
const firedToday = new Map(); // userId -> "YYYY-MM-DD" last fired
const MAX_RECONNECT_ATTEMPTS = 5;
// Sniper Window Configuration (Africa/Lagos timezone)
const SNIPER_WINDOW_START_HOUR = 15; // 3 PM
const SNIPER_WINDOW_START_MIN = 58; // 3:58 PM
const SNIPER_WINDOW_END_HOUR = 16; // 4 PM
const SNIPER_WINDOW_END_MIN = 5; // 4:05 PM
const WINDOW_START = SNIPER_WINDOW_START_HOUR * 60 + SNIPER_WINDOW_START_MIN;
const WINDOW_END = SNIPER_WINDOW_END_HOUR * 60 + SNIPER_WINDOW_END_MIN;
// Re-warm Signal sessions/device lists in the lead-up to the window
const PREWARM_LEAD_MINS = 20;
const PREWARM_EVERY_MS = 4 * 60_000;
// Group metadata cache — stores participant lists + addressing_mode to prevent
// WhatsApp from rate-limiting us and to enable proper LID addressing
const groupCache = new node_cache_1.default({ stdTTL: 5 * 60, useClones: false });
function emitLog(userId, level, message) {
    const ts = new Date().toLocaleTimeString("en-US", { hour12: false });
    const formattedMsg = `[${ts}] ${message}`;
    if (level === "error")
        console.error(`[${userId}] ${message}`);
    else if (level === "warn")
        console.warn(`[${userId}] ${message}`);
    else
        console.log(`[${userId}] ${message}`);
    (0, database_1.insertLog)(userId, level, formattedMsg);
    if (global.io) {
        global.io.emit(`sniper-log-${userId}`, {
            level,
            message: formattedMsg,
            created_at: Date.now(),
        });
    }
}
async function sendWithRetry(sock, groupId, name, userId, maxRetries, unlockAt) {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            await sock.sendMessage(groupId, { text: name });
            emitLog(userId, "info", `🚀 Sent "${name}"${unlockAt ? ` — ${Date.now() - unlockAt}ms after unlock` : ""} (attempt ${attempt}/${maxRetries})`);
            return;
        }
        catch (e) {
            const msg = e?.message || "";
            const isSessionError = msg.includes("No sessions") ||
                msg.includes("No SenderKeyRecord") ||
                msg.includes("session");
            const isFatalReject = msg.includes("not-acceptable") || msg.includes("forbidden");
            if (isFatalReject) {
                emitLog(userId, "error", `🚫 WhatsApp rejected: "${msg}". Not retrying.`);
                return;
            }
            if (isSessionError && attempt < maxRetries) {
                emitLog(userId, "warn", `⏳ Signal session not ready (LID sync). Retrying in 300ms... (${attempt}/${maxRetries})`);
                // Re-fetch group metadata to refresh addressing_mode and participant cache
                try {
                    const meta = await sock.groupMetadata(groupId);
                    groupCache.set(groupId, meta);
                }
                catch {
                    // ignore
                }
                await new Promise((r) => setTimeout(r, 300));
            }
            else {
                emitLog(userId, "error", `❌ Failed to send (attempt ${attempt}/${maxRetries}): ${msg}`);
                if (attempt < maxRetries)
                    await new Promise((r) => setTimeout(r, 300));
                else
                    return;
            }
        }
    }
}
// Pre-fetch every participant's device list and Signal session so the
// first send at fire time needs zero extra network round-trips
// (no usync query, no prekey fetch) — just encrypt + push.
async function prewarmSignalSessions(sock, userId, meta) {
    try {
        const started = Date.now();
        const devices = await sock.getUSyncDevices(meta.participants.map((p) => p.id), false, false);
        const server = meta.addressingMode === "lid" ? "lid" : "s.whatsapp.net";
        const jids = devices.map(({ user, device }) => (0, baileys_1.jidEncode)(user, server, device));
        const fetched = await sock.assertSessions(jids, false);
        emitLog(userId, "info", `🔐 Pre-warmed ${jids.length} device sessions${fetched ? " (new keys fetched)" : ""} in ${Date.now() - started}ms`);
    }
    catch (e) {
        emitLog(userId, "warn", `⚠️ Session pre-warm skipped: ${e?.message}`);
    }
}
async function warmupGroupSession(sock, userId, groupId, maxAttempts = 12) {
    for (let i = 1; i <= maxAttempts; i++) {
        try {
            const meta = await sock.groupMetadata(groupId);
            groupCache.set(groupId, meta);
            emitLog(userId, "info", `🔑 Group "${meta.subject}" cached (${meta.participants.length} members)`);
            await prewarmSignalSessions(sock, userId, meta);
            lastWarmAt.set(userId, Date.now());
            return true;
        }
        catch (e) {
            emitLog(userId, "warn", `⏳ Warming up sessions... (${i}/${maxAttempts})`);
            await new Promise((r) => setTimeout(r, 5000));
        }
    }
    emitLog(userId, "error", `❌ Failed to warm up after ${maxAttempts} attempts`);
    return false;
}
// Shared fire routine — called from the raw-socket fast path AND the
// groups.update fallback. firedToday guard makes it idempotent.
function tryFire(sock, userId, source) {
    const cfg = activeConfigs.get(userId);
    if (!cfg)
        return;
    const now = lagosNow();
    if (firedToday.get(userId) === now.dateStr)
        return; // silent: already fired
    if (!cfg.active_days.has(now.day)) {
        emitLog(userId, "warn", `📅 ${DAY_NAMES[now.day]} is not an active day. Holding fire.`);
        return;
    }
    if (now.totalMins < cfg.window_start || now.totalMins > cfg.window_end) {
        emitLog(userId, "warn", `⏰ Outside sniper window (${fmtMins(now.totalMins)}). Window: ${fmtMins(cfg.window_start)} - ${fmtMins(cfg.window_end)} WAT.`);
        return;
    }
    firedToday.set(userId, now.dateStr);
    const unlockAt = Date.now();
    const fire = () => sendWithRetry(sock, cfg.target_group_id, cfg.name, userId, 3, unlockAt).catch((err) => emitLog(userId, "error", `Fire error: ${err?.message}`));
    if (cfg.delay_tier > 0)
        setTimeout(fire, cfg.delay_tier);
    else
        fire();
    // Log AFTER send is dispatched so DB/socket I/O never delays the shot
    setImmediate(() => emitLog(userId, "info", `⚡ GROUP UNLOCKED (${source})! Armed: ${exports.sniperReady.get(userId) || false}. FIRING in ${cfg.delay_tier}ms`));
}
async function startBotForUser(rawUserId, options = {}) {
    // Sanitize: strip +, spaces, dashes, parens — Baileys requires pure digits
    const userId = rawUserId.replace(/[^0-9]/g, "");
    if (exports.activeSockets.has(userId)) {
        return exports.activeSockets.get(userId);
    }
    const { usePairingCode = false } = options;
    return new Promise(async (resolve, reject) => {
        try {
            const userSessionDir = path_1.default.join(sessionsDir, userId);
            const { state, saveCreds } = await (0, baileys_1.useMultiFileAuthState)(userSessionDir);
            const { version, isLatest } = await (0, baileys_1.fetchLatestBaileysVersion)();
            console.log(`[${userId}] Using WA Web v${version.join(".")}, isLatest: ${isLatest}`);
            const silentLogger = (0, pino_1.default)({ level: "silent" });
            const sock = (0, baileys_1.default)({
                version,
                // In-memory key cache: avoids disk reads/writes on every encrypt
                auth: {
                    creds: state.creds,
                    keys: (0, baileys_1.makeCacheableSignalKeyStore)(state.keys, silentLogger),
                },
                userDevicesCache: new node_cache_1.default({ stdTTL: 60 * 60, useClones: false }),
                // Suppress Baileys internal decryption errors (e.g. Bad MAC/SessionError)
                logger: silentLogger,
                printQRInTerminal: false,
                browser: ["Mac OS", "Chrome", "110.0.5481.177"],
                // Fix for 515/428 connection drops and Bad MAC decryption errors
                keepAliveIntervalMs: 20000,
                defaultQueryTimeoutMs: 60000,
                retryRequestDelayMs: 5000,
                maxMsgRetryCount: 5,
                markOnlineOnConnect: true,
                shouldSyncHistoryMessage: () => false,
                cachedGroupMetadata: async (jid) => groupCache.get(jid),
            });
            sock.ev.on("creds.update", saveCreds);
            // --- Pairing Code Authentication ---
            if (usePairingCode && !sock.authState.creds.registered) {
                // Wait a moment for the socket to initialize before requesting
                await new Promise((r) => setTimeout(r, 3000));
                try {
                    const code = await sock.requestPairingCode(userId);
                    console.log(`[${userId}] 🔗 Pairing code: ${code}`);
                    if (global.io) {
                        global.io.emit(`pairing-code-${userId}`, code);
                    }
                }
                catch (e) {
                    console.error(`[${userId}] Failed to request pairing code:`, e?.message);
                }
            }
            // --- SNIPER LOGIC + metadata cache refresh ---
            sock.ev.on("groups.update", (updates) => {
                // Fallback path (fast path below normally fires first)
                const cfg = activeConfigs.get(userId);
                if (cfg) {
                    for (const update of updates) {
                        if (update.id === cfg.target_group_id &&
                            update.announce === false) {
                            tryFire(sock, userId, "event");
                        }
                    }
                }
                // ✅ ASYNC BACKGROUND: refresh metadata cache AFTER firing (non-blocking)
                for (const update of updates) {
                    sock
                        .groupMetadata(update.id)
                        .then((meta) => {
                        groupCache.set(update.id, meta);
                    })
                        .catch(() => { });
                }
            });
            // ⚡ RAW FAST PATH: inspect the notification stanza the instant it is
            // decoded off the websocket — before Baileys' mutex, ack, stub-message
            // processing and event buffering that precede "groups.update".
            sock.ws.on("CB:notification", (node) => {
                if (node.attrs?.type !== "w:gp2")
                    return;
                const cfg = activeConfigs.get(userId);
                if (!cfg || node.attrs.from !== cfg.target_group_id)
                    return;
                if ((0, baileys_1.getBinaryNodeChild)(node, "not_announcement")) {
                    tryFire(sock, userId, "raw");
                }
            });
            sock.ev.on("group-participants.update", async (event) => {
                try {
                    const metadata = await sock.groupMetadata(event.id);
                    groupCache.set(event.id, metadata);
                }
                catch {
                    // ignore
                }
            });
            // --- Connection handling ---
            sock.ev.on("connection.update", async (update) => {
                const { connection, lastDisconnect, qr } = update;
                // --- QR Code Generation (skip if using pairing code) ---
                if (qr && !usePairingCode) {
                    reconnectAttempts.set(userId, 0);
                    exports.sniperReady.set(userId, false);
                    if (global.io) {
                        try {
                            const qrDataUrl = await qrcode_1.default.toDataURL(qr);
                            global.io.emit(`qr-${userId}`, qrDataUrl);
                            console.log(`[${userId}] QR code emitted to frontend`);
                        }
                        catch (e) {
                            console.error("Error generating QR code", e);
                        }
                    }
                }
                // --- Connection Closed ---
                if (connection === "close") {
                    const statusCode = lastDisconnect?.error?.output
                        ?.statusCode;
                    const shouldReconnect = statusCode !== baileys_1.DisconnectReason.loggedOut;
                    const attempts = reconnectAttempts.get(userId) || 0;
                    emitLog(userId, "warn", `🔌 Connection closed (status: ${statusCode}). Attempt ${attempts + 1}/${MAX_RECONNECT_ATTEMPTS}. Reconnecting: ${shouldReconnect}`);
                    exports.activeSockets.delete(userId);
                    exports.sniperReady.set(userId, false);
                    if (shouldReconnect && attempts < MAX_RECONNECT_ATTEMPTS) {
                        if (statusCode === baileys_1.DisconnectReason.restartRequired) {
                            emitLog(userId, "warn", `🔄 Restart required. Reconnecting instantly...`);
                            startBotForUser(userId).catch(console.error);
                        }
                        else {
                            reconnectAttempts.set(userId, attempts + 1);
                            const delay = Math.pow(2, attempts + 1) * 1000;
                            emitLog(userId, "warn", `🔄 Waiting ${delay / 1000}s before reconnecting... (attempt ${attempts + 1}/${MAX_RECONNECT_ATTEMPTS})`);
                            setTimeout(() => {
                                startBotForUser(userId).catch(console.error);
                            }, delay);
                        }
                    }
                    else if (!shouldReconnect) {
                        emitLog(userId, "error", `🔴 SESSION LOGGED OUT — please rescan QR to reconnect.`);
                        database_1.default.run("UPDATE users SET session_status = ? WHERE id = ?", [
                            "disconnected",
                            userId,
                        ]);
                        reconnectAttempts.delete(userId);
                        fs_1.default.rmSync(userSessionDir, { recursive: true, force: true });
                        if (global.io) {
                            global.io.emit(`error-${userId}`, "Session logged out. Please scan QR again.");
                        }
                    }
                    else {
                        emitLog(userId, "error", `🔴 Max reconnect attempts reached. Session halted — please reconnect manually.`);
                        reconnectAttempts.delete(userId);
                        database_1.default.run("UPDATE users SET session_status = ? WHERE id = ?", [
                            "error",
                            userId,
                        ]);
                        fs_1.default.rmSync(userSessionDir, { recursive: true, force: true });
                        if (global.io) {
                            global.io.emit(`error-${userId}`, "Connection failed after multiple retries. Please try again.");
                        }
                    }
                    // --- Connection Open ---
                }
                else if (connection === "open") {
                    emitLog(userId, "info", `✅ Connection OPEN and authenticated!`);
                    reconnectAttempts.set(userId, 0);
                    database_1.default.run("UPDATE users SET session_status = ? WHERE id = ?", [
                        "connected",
                        userId,
                    ]);
                    if (global.io) {
                        global.io.emit(`ready-${userId}`);
                    }
                    // --- PROACTIVE WARMUP ---
                    database_1.default.get("SELECT * FROM users WHERE id = ?", [userId], async (err, user) => {
                        if (err || !user || !user.target_group_id) {
                            emitLog(userId, "info", `ℹ️ No target group configured yet.`);
                            exports.sniperReady.set(userId, false);
                            return;
                        }
                        // Cache config in memory for hot path routing
                        activeConfigs.set(userId, toActiveConfig(user));
                        emitLog(userId, "info", `🔄 Warming up for target group...`);
                        const warmedUp = await warmupGroupSession(sock, userId, user.target_group_id);
                        exports.sniperReady.set(userId, warmedUp);
                        if (warmedUp) {
                            emitLog(userId, "info", `🎯 SNIPER ARMED AND READY!`);
                            if (global.io) {
                                global.io.emit(`armed-${userId}`);
                            }
                        }
                        else {
                            emitLog(userId, "warn", `⚠️ Could not warm up. Will still attempt sends.`);
                            exports.sniperReady.set(userId, true);
                        }
                    });
                }
            });
            exports.activeSockets.set(userId, sock);
            resolve(sock);
        }
        catch (error) {
            reject(error);
        }
    });
}
function refreshSniperReadiness(userId) {
    const sock = exports.activeSockets.get(userId);
    if (!sock) {
        exports.sniperReady.set(userId, false);
        return;
    }
    database_1.default.get("SELECT * FROM users WHERE id = ?", [userId], async (err, user) => {
        if (err || !user || !user.target_group_id) {
            exports.sniperReady.set(userId, false);
            return;
        }
        // Update memory cache
        activeConfigs.set(userId, toActiveConfig(user));
        exports.sniperReady.set(userId, false);
        emitLog(userId, "info", `🔄 Re-warming for ${user.target_group_id}...`);
        const warmedUp = await warmupGroupSession(sock, userId, user.target_group_id);
        exports.sniperReady.set(userId, warmedUp);
        if (warmedUp) {
            emitLog(userId, "info", `🎯 SNIPER RE-ARMED`);
            if (global.io) {
                global.io.emit(`armed-${userId}`);
            }
        }
    });
}
// Scheduler: re-warm sessions shortly before the window on active days so
// device lists/sessions are fresh when the group unlocks.
setInterval(() => {
    const now = lagosNow();
    for (const [userId, cfg] of activeConfigs) {
        if (now.totalMins < cfg.window_start - PREWARM_LEAD_MINS ||
            now.totalMins > cfg.window_start)
            continue;
        const sock = exports.activeSockets.get(userId);
        if (!sock || !cfg.active_days.has(now.day))
            continue;
        if (Date.now() - (lastWarmAt.get(userId) || 0) < PREWARM_EVERY_MS)
            continue;
        lastWarmAt.set(userId, Date.now());
        warmupGroupSession(sock, userId, cfg.target_group_id, 2).catch(() => { });
    }
}, 30_000).unref();
function getSocket(userId) {
    return exports.activeSockets.get(userId);
}
function getAllSockets() {
    return exports.activeSockets;
}
