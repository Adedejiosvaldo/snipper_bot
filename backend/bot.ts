import {
  default as makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  WASocket,
  ConnectionState,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  getBinaryNodeChild,
  jidEncode,
  BinaryNode,
} from "@whiskeysockets/baileys";
import pino from "pino";
import path from "path";
import fs from "fs";
import db, { insertLog } from "./database";
import qrcodeLib from "qrcode";
import { Boom } from "@hapi/boom";
import NodeCache from "node-cache";

const sessionsDir = path.join(__dirname, "..", "sessions");
if (!fs.existsSync(sessionsDir)) {
  fs.mkdirSync(sessionsDir, { recursive: true });
}

export const activeSockets = new Map<string, WASocket>();
const reconnectAttempts = new Map<string, number>();
export const sniperReady = new Map<string, boolean>();
interface ActiveConfig {
  target_group_id: string;
  delay_tier: number;
  name: string;
  active_days: Set<number>; // 0=Sun ... 6=Sat
  window_start: number; // minutes since midnight WAT
  window_end: number;
}
const activeConfigs = new Map<string, ActiveConfig>();
const lastWarmAt = new Map<string, number>();
const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function fmtMins(m: number) {
  const h = Math.floor(m / 60), mm = m % 60;
  const h12 = ((h + 11) % 12) + 1;
  return `${h12}:${String(mm).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}

export function parseActiveDays(raw: unknown): Set<number> {
  const str = typeof raw === "string" && raw.length ? raw : "1,2,3,4,5";
  return new Set(
    str
      .split(",")
      .map((d) => parseInt(d, 10))
      .filter((d) => d >= 0 && d <= 6),
  );
}

function toActiveConfig(user: any): ActiveConfig {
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
const firedToday = new Map<string, string>(); // userId -> "YYYY-MM-DD" last fired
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
const groupCache = new NodeCache({ stdTTL: 5 * 60, useClones: false });

export function emitLog(
  userId: string,
  level: "info" | "warn" | "error",
  message: string,
) {
  const ts = new Date().toLocaleTimeString("en-US", { hour12: false });
  const formattedMsg = `[${ts}] ${message}`;

  if (level === "error") console.error(`[${userId}] ${message}`);
  else if (level === "warn") console.warn(`[${userId}] ${message}`);
  else console.log(`[${userId}] ${message}`);

  insertLog(userId, level, formattedMsg);

  if ((global as any).io) {
    (global as any).io.emit(`sniper-log-${userId}`, {
      level,
      message: formattedMsg,
      created_at: Date.now(),
    });
  }
}

async function sendWithRetry(
  sock: WASocket,
  groupId: string,
  name: string,
  userId: string,
  maxRetries: number,
  unlockAt?: number,
) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      await sock.sendMessage(groupId, { text: name });
      emitLog(
        userId,
        "info",
        `🚀 Sent "${name}"${unlockAt ? ` — ${Date.now() - unlockAt}ms after unlock` : ""} (attempt ${attempt}/${maxRetries})`,
      );
      return;
    } catch (e: any) {
      const msg = e?.message || "";
      const isSessionError =
        msg.includes("No sessions") ||
        msg.includes("No SenderKeyRecord") ||
        msg.includes("session");
      const isFatalReject =
        msg.includes("not-acceptable") || msg.includes("forbidden");

      if (isFatalReject) {
        emitLog(
          userId,
          "error",
          `🚫 WhatsApp rejected: "${msg}". Not retrying.`,
        );
        return;
      }

      if (isSessionError && attempt < maxRetries) {
        emitLog(
          userId,
          "warn",
          `⏳ Signal session not ready (LID sync). Retrying in 300ms... (${attempt}/${maxRetries})`,
        );
        // Re-fetch group metadata to refresh addressing_mode and participant cache
        try {
          const meta = await sock.groupMetadata(groupId);
          groupCache.set(groupId, meta);
        } catch {
          // ignore
        }
        await new Promise((r) => setTimeout(r, 300));
      } else {
        emitLog(
          userId,
          "error",
          `❌ Failed to send (attempt ${attempt}/${maxRetries}): ${msg}`,
        );
        if (attempt < maxRetries) await new Promise((r) => setTimeout(r, 300));
        else return;
      }
    }
  }
}

// Pre-fetch every participant's device list and Signal session so the
// first send at fire time needs zero extra network round-trips
// (no usync query, no prekey fetch) — just encrypt + push.
async function prewarmSignalSessions(
  sock: WASocket,
  userId: string,
  meta: { participants: { id: string }[]; addressingMode?: string },
) {
  try {
    const started = Date.now();
    const devices = await sock.getUSyncDevices(
      meta.participants.map((p) => p.id),
      false,
      false,
    );
    const server = meta.addressingMode === "lid" ? "lid" : "s.whatsapp.net";
    const jids = devices.map(({ user, device }) =>
      jidEncode(user, server, device),
    );
    const fetched = await sock.assertSessions(jids, false);
    emitLog(
      userId,
      "info",
      `🔐 Pre-warmed ${jids.length} device sessions${fetched ? " (new keys fetched)" : ""} in ${Date.now() - started}ms`,
    );
  } catch (e: any) {
    emitLog(userId, "warn", `⚠️ Session pre-warm skipped: ${e?.message}`);
  }
}

async function warmupGroupSession(
  sock: WASocket,
  userId: string,
  groupId: string,
  maxAttempts = 12,
): Promise<boolean> {
  for (let i = 1; i <= maxAttempts; i++) {
    try {
      const meta = await sock.groupMetadata(groupId);
      groupCache.set(groupId, meta);
      emitLog(
        userId,
        "info",
        `🔑 Group "${meta.subject}" cached (${meta.participants.length} members)`,
      );
      await prewarmSignalSessions(sock, userId, meta);
      lastWarmAt.set(userId, Date.now());
      return true;
    } catch (e: any) {
      emitLog(
        userId,
        "warn",
        `⏳ Warming up sessions... (${i}/${maxAttempts})`,
      );
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
  emitLog(
    userId,
    "error",
    `❌ Failed to warm up after ${maxAttempts} attempts`,
  );
  return false;
}

// Shared fire routine — called from the raw-socket fast path AND the
// groups.update fallback. firedToday guard makes it idempotent.
function tryFire(sock: WASocket, userId: string, source: string) {
  const cfg = activeConfigs.get(userId);
  if (!cfg) return;
  const now = lagosNow();
  if (firedToday.get(userId) === now.dateStr) return; // silent: already fired

  if (!cfg.active_days.has(now.day)) {
    emitLog(
      userId,
      "warn",
      `📅 ${DAY_NAMES[now.day]} is not an active day. Holding fire.`,
    );
    return;
  }
  if (now.totalMins < cfg.window_start || now.totalMins > cfg.window_end) {
    emitLog(
      userId,
      "warn",
      `⏰ Outside sniper window (${fmtMins(now.totalMins)}). Window: ${fmtMins(cfg.window_start)} - ${fmtMins(cfg.window_end)} WAT.`,
    );
    return;
  }

  firedToday.set(userId, now.dateStr);
  const unlockAt = Date.now();
  const fire = () =>
    sendWithRetry(sock, cfg.target_group_id, cfg.name, userId, 3, unlockAt).catch(
      (err: any) => emitLog(userId, "error", `Fire error: ${err?.message}`),
    );
  if (cfg.delay_tier > 0) setTimeout(fire, cfg.delay_tier);
  else fire();

  // Log AFTER send is dispatched so DB/socket I/O never delays the shot
  setImmediate(() =>
    emitLog(
      userId,
      "info",
      `⚡ GROUP UNLOCKED (${source})! Armed: ${sniperReady.get(userId) || false}. FIRING in ${cfg.delay_tier}ms`,
    ),
  );
}

interface BotOptions {
  usePairingCode?: boolean;
}

export async function startBotForUser(
  rawUserId: string,
  options: BotOptions = {},
): Promise<WASocket> {
  // Sanitize: strip +, spaces, dashes, parens — Baileys requires pure digits
  const userId = rawUserId.replace(/[^0-9]/g, "");

  if (activeSockets.has(userId)) {
    return activeSockets.get(userId)!;
  }

  const { usePairingCode = false } = options;

  return new Promise(async (resolve, reject) => {
    try {
      const userSessionDir = path.join(sessionsDir, userId);
      const { state, saveCreds } = await useMultiFileAuthState(userSessionDir);
      const { version, isLatest } = await fetchLatestBaileysVersion();
      console.log(
        `[${userId}] Using WA Web v${version.join(".")}, isLatest: ${isLatest}`,
      );

      const silentLogger = pino({ level: "silent" });
      const sock = makeWASocket({
        version,
        // In-memory key cache: avoids disk reads/writes on every encrypt
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, silentLogger as any),
        },
        userDevicesCache: new NodeCache({ stdTTL: 60 * 60, useClones: false }),
        // Suppress Baileys internal decryption errors (e.g. Bad MAC/SessionError)
        logger: silentLogger as any,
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
          if ((global as any).io) {
            (global as any).io.emit(`pairing-code-${userId}`, code);
          }
        } catch (e: any) {
          console.error(
            `[${userId}] Failed to request pairing code:`,
            e?.message,
          );
        }
      }

      // --- SNIPER LOGIC + metadata cache refresh ---
      sock.ev.on("groups.update", (updates) => {
        // Fallback path (fast path below normally fires first)
        const cfg = activeConfigs.get(userId);
        if (cfg) {
          for (const update of updates) {
            if (
              update.id === cfg.target_group_id &&
              update.announce === false
            ) {
              tryFire(sock, userId, "event");
            }
          }
        }

        // ✅ ASYNC BACKGROUND: refresh metadata cache AFTER firing (non-blocking)
        for (const update of updates) {
          sock
            .groupMetadata(update.id!)
            .then((meta) => {
              groupCache.set(update.id!, meta);
            })
            .catch(() => {});
        }
      });

      // ⚡ RAW FAST PATH: inspect the notification stanza the instant it is
      // decoded off the websocket — before Baileys' mutex, ack, stub-message
      // processing and event buffering that precede "groups.update".
      sock.ws.on("CB:notification", (node: BinaryNode) => {
        if (node.attrs?.type !== "w:gp2") return;
        const cfg = activeConfigs.get(userId);
        if (!cfg || node.attrs.from !== cfg.target_group_id) return;
        if (getBinaryNodeChild(node, "not_announcement")) {
          tryFire(sock, userId, "raw");
        }
      });

      sock.ev.on("group-participants.update", async (event) => {
        try {
          const metadata = await sock.groupMetadata(event.id);
          groupCache.set(event.id, metadata);
        } catch {
          // ignore
        }
      });

      // --- Connection handling ---
      sock.ev.on(
        "connection.update",
        async (update: Partial<ConnectionState>) => {
          const { connection, lastDisconnect, qr } = update;

          // --- QR Code Generation (skip if using pairing code) ---
          if (qr && !usePairingCode) {
            reconnectAttempts.set(userId, 0);
            sniperReady.set(userId, false);

            if ((global as any).io) {
              try {
                const qrDataUrl = await qrcodeLib.toDataURL(qr);
                (global as any).io.emit(`qr-${userId}`, qrDataUrl);
                console.log(`[${userId}] QR code emitted to frontend`);
              } catch (e) {
                console.error("Error generating QR code", e);
              }
            }
          }

          // --- Connection Closed ---
          if (connection === "close") {
            const statusCode = (lastDisconnect?.error as Boom)?.output
              ?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
            const attempts = reconnectAttempts.get(userId) || 0;

            emitLog(
              userId,
              "warn",
              `🔌 Connection closed (status: ${statusCode}). Attempt ${attempts + 1}/${MAX_RECONNECT_ATTEMPTS}. Reconnecting: ${shouldReconnect}`,
            );

            activeSockets.delete(userId);
            sniperReady.set(userId, false);

            if (shouldReconnect && attempts < MAX_RECONNECT_ATTEMPTS) {
              if (statusCode === DisconnectReason.restartRequired) {
                emitLog(userId, "warn", `🔄 Restart required. Reconnecting instantly...`);
                startBotForUser(userId).catch(console.error);
              } else {
                reconnectAttempts.set(userId, attempts + 1);
                const delay = Math.pow(2, attempts + 1) * 1000;
                emitLog(userId, "warn", `🔄 Waiting ${delay / 1000}s before reconnecting... (attempt ${attempts + 1}/${MAX_RECONNECT_ATTEMPTS})`);
                setTimeout(() => {
                  startBotForUser(userId).catch(console.error);
                }, delay);
              }
            } else if (!shouldReconnect) {
              emitLog(userId, "error", `🔴 SESSION LOGGED OUT — please rescan QR to reconnect.`);
              db.run("UPDATE users SET session_status = ? WHERE id = ?", [
                "disconnected",
                userId,
              ]);
              reconnectAttempts.delete(userId);
              fs.rmSync(userSessionDir, { recursive: true, force: true });

              if ((global as any).io) {
                (global as any).io.emit(
                  `error-${userId}`,
                  "Session logged out. Please scan QR again.",
                );
              }
            } else {
              emitLog(userId, "error", `🔴 Max reconnect attempts reached. Session halted — please reconnect manually.`);
              reconnectAttempts.delete(userId);
              db.run("UPDATE users SET session_status = ? WHERE id = ?", [
                "error",
                userId,
              ]);
              fs.rmSync(userSessionDir, { recursive: true, force: true });

              if ((global as any).io) {
                (global as any).io.emit(
                  `error-${userId}`,
                  "Connection failed after multiple retries. Please try again.",
                );
              }
            }

            // --- Connection Open ---
          } else if (connection === "open") {
            emitLog(userId, "info", `✅ Connection OPEN and authenticated!`);
            reconnectAttempts.set(userId, 0);
            db.run("UPDATE users SET session_status = ? WHERE id = ?", [
              "connected",
              userId,
            ]);

            if ((global as any).io) {
              (global as any).io.emit(`ready-${userId}`);
            }

            // --- PROACTIVE WARMUP ---
            db.get(
              "SELECT * FROM users WHERE id = ?",
              [userId],
              async (err, user: any) => {
                if (err || !user || !user.target_group_id) {
                  emitLog(userId, "info", `ℹ️ No target group configured yet.`);
                  sniperReady.set(userId, false);
                  return;
                }

                // Cache config in memory for hot path routing
                activeConfigs.set(userId, toActiveConfig(user));

                emitLog(userId, "info", `🔄 Warming up for target group...`);
                const warmedUp = await warmupGroupSession(
                  sock,
                  userId,
                  user.target_group_id,
                );

                sniperReady.set(userId, warmedUp);
                if (warmedUp) {
                  emitLog(userId, "info", `🎯 SNIPER ARMED AND READY!`);
                  if ((global as any).io) {
                    (global as any).io.emit(`armed-${userId}`);
                  }
                } else {
                  emitLog(
                    userId,
                    "warn",
                    `⚠️ Could not warm up. Will still attempt sends.`,
                  );
                  sniperReady.set(userId, true);
                }
              },
            );
          }
        },
      );

      activeSockets.set(userId, sock);
      resolve(sock);
    } catch (error) {
      reject(error);
    }
  });
}

export function refreshSniperReadiness(userId: string): void {
  const sock = activeSockets.get(userId);
  if (!sock) {
    sniperReady.set(userId, false);
    return;
  }

  db.get(
    "SELECT * FROM users WHERE id = ?",
    [userId],
    async (err, user: any) => {
      if (err || !user || !user.target_group_id) {
        sniperReady.set(userId, false);
        return;
      }

      // Update memory cache
      activeConfigs.set(userId, toActiveConfig(user));

      sniperReady.set(userId, false);
      emitLog(userId, "info", `🔄 Re-warming for ${user.target_group_id}...`);
      const warmedUp = await warmupGroupSession(
        sock,
        userId,
        user.target_group_id,
      );
      sniperReady.set(userId, warmedUp);

      if (warmedUp) {
        emitLog(userId, "info", `🎯 SNIPER RE-ARMED`);
        if ((global as any).io) {
          (global as any).io.emit(`armed-${userId}`);
        }
      }
    },
  );
}

// Scheduler: re-warm sessions shortly before the window on active days so
// device lists/sessions are fresh when the group unlocks.
setInterval(() => {
  const now = lagosNow();
  for (const [userId, cfg] of activeConfigs) {
    if (
      now.totalMins < cfg.window_start - PREWARM_LEAD_MINS ||
      now.totalMins > cfg.window_start
    )
      continue;
    const sock = activeSockets.get(userId);
    if (!sock || !cfg.active_days.has(now.day)) continue;
    if (Date.now() - (lastWarmAt.get(userId) || 0) < PREWARM_EVERY_MS) continue;
    lastWarmAt.set(userId, Date.now());
    warmupGroupSession(sock, userId, cfg.target_group_id, 2).catch(() => {});
  }
}, 30_000).unref();

export function getSocket(userId: string): WASocket | undefined {
  return activeSockets.get(userId);
}

export function getAllSockets(): Map<string, WASocket> {
  return activeSockets;
}
