// ╔══════════════════════════════════════════════════════════╗
// ║     RK RAJA XWD — VIP MODE (NEVER-STOP ULTIMATE)         ║
// ║  Human behavior · Auto-heal · Infinite reconnect · VIP   ║
// ╚══════════════════════════════════════════════════════════╝

const makeWASocket = require('@whiskeysockets/baileys').default;
const { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, fetchLatestWaWebVersion, Browsers } = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const express = require('express');
const pino = require('pino');
const fs = require('fs');
const path = require('path');
const multer = require('multer');

// QR fallback (optional)
let QRCode = null;
try {
  QRCode = require('qrcode');
  console.log('✅ QR fallback enabled');
} catch (_) {
  console.log('⚠ qrcode missing — run: npm i qrcode');
}

// ===== GLOBAL ERROR IMMUNITY (VIP) =====
// Server kabhi uncaught error se crash nahi hoga
process.on('uncaughtException', (err) => {
  console.error('🚨 VIP GUARD [uncaughtException]:', err && err.message ? err.message : err);
});
process.on('unhandledRejection', (err) => {
  console.error('🚨 VIP GUARD [unhandledRejection]:', err && err.message ? err.message : err);
});

// ===== TELEGRAM =====
const TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN || 'YAHAN_APNA_TOKEN_DALO';
const TELEGRAM_OWNER_ID = process.env.TELEGRAM_OWNER_ID || 'YAHAN_APNA_CHAT_ID_DALO';
let tgBot = null;

// ===== CONFIG =====
const PORT = process.env.SERVER_PORT || process.env.PORT || 25029;
const HOST = '0.0.0.0';
const EXTERNAL_URL = process.env.EXTERNAL_URL || ''; // For Render keep-alive

// ===== HUMAN BEHAVIOR =====
const MIN_DELAY_SECONDS = 3;
const DEFAULT_DELAY_SECONDS = 10;
const MAX_DELAY_SECONDS = 60;

const TYPING_MIN_MS = 1500;
const TYPING_MAX_MS = 7000;
const TYPING_MS_PER_CHAR = 30;
const TYPING_DELAY_FRACTION = 0.7;
const TYPING_JITTER = 0.25;

// Think pause (human "break")
const THINK_PAUSE_EVERY_MIN = 15;
const THINK_PAUSE_EVERY_MAX = 25;
const THINK_PAUSE_MS_MIN = 15000;
const THINK_PAUSE_MS_MAX = 45000;

// Rate limit auto-pause
const RATE_PAUSE_MS = 5 * 60 * 1000;

// ===== VIP RECOVERY =====
const SEND_RETRY = 2;              // Retry send 2x
const RETRY_WAIT_MS = 2500;
const WATCHDOG_INTERVAL_MS = 15000; // Check every 15s
const WORKER_STUCK_THRESHOLD_MS = 5 * 60 * 1000; // 5 min no heartbeat = stuck
const PAIRING_RETRY_LIMIT = 8;
const RECONNECT_DELAYS = [3000, 5000, 10000, 20000, 30000, 60000]; // Infinite backoff

let serverStartTime = Date.now();

// ===== PASSWORD =====
const serverPassword = process.env.SERVER_PASSWORD || 'RKRAJA';
console.log('\n╔══════════════════════════════════════╗');
console.log('║  👑 RK RAJA XWD — VIP MODE ACTIVE    ║');
console.log('║  🔐 STOP PASSWORD: ' + serverPassword + '           ║');
console.log('╚══════════════════════════════════════╝\n');

// ===== SESSION STATE =====
const sessions = new Map();

function createSessionState(sid) {
  return {
    id: String(sid),
    sock: null,
    isPaired: false,
    phone: null,
    pairingCode: null,
    isConnecting: false,
    pairingRequested: false,
    pairingRetries: 0,
    connectedAt: null,
    lastError: null,
    authDir: `auth_info_baileys_${sid}`,
    groupsCache: {},
    bulk: null,
    sessionStartedAt: Date.now(),
    reconnectTimer: null,
    reconnectAttempts: 0,  // VIP: track backoff
    lastReconnectAt: 0,
    ratePausedUntil: 0,
    presenceOk: true,
    qrRaw: null,
    qrDataUrl: null,
    qrUpdatedAt: 0,
    // VIP healing stats
    healCount: 0,
    workerRestarts: 0,
    lastHealAt: 0,
  };
}

function getSession(sid) {
  if (sid === undefined || sid === null) sid = '1';
  return sessions.get(String(sid));
}

function clearReconnectTimer(sess) {
  if (sess && sess.reconnectTimer) {
    clearTimeout(sess.reconnectTimer);
    sess.reconnectTimer = null;
  }
}

function destroySocket(sess) {
  if (!sess || !sess.sock) return;
  const oldSock = sess.sock;
  sess.sock = null;
  try {
    oldSock.ev.removeAllListeners();
    if (typeof oldSock.ws?.close === 'function') oldSock.ws.close();
    else if (typeof oldSock.end === 'function') oldSock.end(undefined);
  } catch (_) {}
}

function wipeAuthDir(sess) {
  try {
    if (sess && sess.authDir && fs.existsSync(sess.authDir)) {
      fs.rmSync(sess.authDir, { recursive: true, force: true });
    }
  } catch (_) {}
}

function maskPhone(phone) {
  if (!phone) return '—';
  const s = String(phone).replace(/\D/g, '');
  if (s.length <= 4) return '****';
  return s.slice(0, 2) + '****' + s.slice(-2);
}

function formatDuration(ms) {
  if (!ms || ms < 0) return '00:00:00';
  const s = Math.floor(ms / 1000);
  return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function getAllSessionsInfo() {
  const out = [];
  sessions.forEach((s) => {
    out.push({
      id: s.id, phone: s.phone, phoneMasked: maskPhone(s.phone),
      paired: s.isPaired, connecting: s.isConnecting,
      code: s.isPaired ? null : s.pairingCode,
      connectedAt: s.connectedAt, error: s.lastError,
      groupCount: Object.keys(s.groupsCache).length,
      bulkRunning: s.bulk ? s.bulk.running : false,
      bulkStartedAt: s.bulk && s.bulk.running ? s.bulk.startedAt : null,
      bulkSent: s.bulk ? s.bulk.sent : 0,
      bulkFailed: s.bulk ? s.bulk.failed : 0,
      bulkCycle: s.bulk ? s.bulk.cycle : 0,
      hasQr: !!s.qrDataUrl,
      healCount: s.healCount || 0,
      workerRestarts: s.workerRestarts || 0,
      reconnectAttempts: s.reconnectAttempts || 0,
    });
  });
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

const logs = { list: [], id: 0 };
function pushLog(type, msg) {
  logs.list.push({ id: ++logs.id, ts: Date.now(), type, msg });
  if (logs.list.length > 500) logs.list.splice(0, logs.list.length - 500);
  const icons = { ok: '✅', err: '❌', warn: '⚠️', info: 'ℹ️', vip: '👑', heal: '🩹' };
  console.log(`${icons[type] || '•'} ${msg}`);
}

function formatUptime(ms) {
  const s = Math.floor(ms / 1000);
  return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function isSocketReady(sess) { return !!(sess && sess.sock && sess.isPaired); }

// ===== GAUSSIAN RANDOM (human-like variance) =====
function gaussianRandom(mean, stdDev) {
  let u = 0, v = 0;
  while (u === 0) u = Math.random();
  while (v === 0) v = Math.random();
  return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v) * stdDev + mean;
}
function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }
function randomBetween(min, max) { return min + Math.random() * (max - min); }

async function sleepInterruptible(ms, b) {
  if (!b) return sleep(ms);
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (b.stopFlag) return;
    await sleep(Math.min(200, Math.max(10, end - Date.now())));
  }
}

async function sendPresenceSafe(sess, state, jid) {
  try {
    if (!sess || !sess.sock || typeof sess.sock.sendPresenceUpdate !== 'function') return false;
    if (!sess.presenceOk) return false;
    if (jid && jid.endsWith('@g.us')) return false; // no presence in groups
    await sess.sock.sendPresenceUpdate(state, jid);
    return true;
  } catch (e) {
    if (sess) {
      sess.presenceOk = false;
      setTimeout(() => { if (sess) sess.presenceOk = true; }, 5 * 60 * 1000);
    }
    return false;
  }
}

function computeTypingMs(msg, delayMs) {
  const base = clamp(Math.ceil(String(msg || '').length / TYPING_MS_PER_CHAR) * 1000, TYPING_MIN_MS, TYPING_MAX_MS);
  const jitter = randomBetween(1 - TYPING_JITTER, 1 + TYPING_JITTER);
  return Math.floor(clamp(base * jitter, TYPING_MIN_MS, Math.floor(delayMs * TYPING_DELAY_FRACTION)));
}

function computeSendDelayMs(b) {
  const mean = b.delayMs;
  const std = Math.max(1500, mean * 0.35);
  return Math.floor(clamp(gaussianRandom(mean, std), MIN_DELAY_SECONDS * 1000, Math.max(MAX_DELAY_SECONDS * 1000, b.delayMs * 2)));
}

function addInvisibleVariation(text) {
  const ZW = ['\u200B', '\u200C', '\u200D', '\uFEFF'];
  const count = 1 + Math.floor(Math.random() * 3);
  let out = text;
  for (let i = 0; i < count; i++) {
    const pos = Math.floor(Math.random() * (out.length + 1));
    const ch = ZW[Math.floor(Math.random() * ZW.length)];
    out = out.slice(0, pos) + ch + out.slice(pos);
  }
  return out;
}

function parseMessagesFile(filePath) {
  const content = fs.readFileSync(filePath, 'utf8');
  const seen = new Set(); const out = [];
  content.split(/\r?\n/).forEach((line) => {
    const t = line.trim();
    if (!t || seen.has(t)) return;
    seen.add(t); out.push(t);
  });
  return out;
}

function normalizeJid(tok) {
  const t = String(tok || '').trim();
  if (!t) return null;
  if (/@g\.us$/i.test(t)) return t;
  if (/@(s\.whatsapp\.net|c\.us)$/i.test(t)) {
    const userPart = t.split('@')[0].replace(/\D/g, '');
    if (!userPart || userPart.length < 8 || userPart.length > 15) return null;
    return userPart + '@s.whatsapp.net';
  }
  const digits = t.replace(/\D/g, '');
  if (!digits || digits.length < 8 || digits.length > 15) return null;
  return digits + '@s.whatsapp.net';
}

function parseNumbers(raw) {
  if (!raw) return [];
  const out = []; const seen = new Set();
  String(raw).split(/[\r\n,;]+/).forEach((tok) => {
    const jid = normalizeJid(tok);
    if (!jid || seen.has(jid)) return;
    seen.add(jid);
    const label = jid.endsWith('@g.us') ? '[G] ' + jid : '[DM] +' + jid.split('@')[0];
    out.push({ jid, label });
  });
  return out;
}

function getReadySenderFromPool(senderIds, rrIndex) {
  if (!Array.isArray(senderIds) || !senderIds.length) return null;
  const len = senderIds.length;
  for (let offset = 0; offset < len; offset++) {
    const sid = senderIds[(rrIndex + offset) % len];
    const s = getSession(sid);
    if (isSocketReady(s) && s.ratePausedUntil <= Date.now()) {
      return { sess: s, nextIndex: (rrIndex + offset + 1) % len };
    }
  }
  return null;
}

async function safeSend(sess, jid, text) {
  let lastErr = null;
  for (let attempt = 0; attempt <= SEND_RETRY; attempt++) {
    try {
      if (!isSocketReady(sess)) throw new Error('socket not ready');
      // onWhatsApp check for DM only
      if (!jid.endsWith('@g.us')) {
        try {
          const [exists] = await sess.sock.onWhatsApp(jid);
          if (!exists || !exists.exists) {
            return { ok: false, error: 'Not on WhatsApp', rateLimit: false, permanent: true };
          }
        } catch (_) {}
      }
      await sess.sock.sendMessage(jid, { text });
      return { ok: true };
    } catch (e) {
      lastErr = e;
      const msg = e && e.message ? e.message : 'unknown';
      const isRate = /rate-overlimit|rate limit|too many|429/i.test(msg);
      const isForbidden = /forbidden|403|not-authorized|blocked/i.test(msg);
      if (isRate || isForbidden) {
        return { ok: false, error: msg, rateLimit: true };
      }
      if (attempt < SEND_RETRY) {
        pushLog('warn', `[S${sess.id}] 🔄 Send retry ${attempt + 1}/${SEND_RETRY} → ${jid}: ${msg}`);
        await sleep(RETRY_WAIT_MS);
      }
    }
  }
  return { ok: false, error: lastErr ? lastErr.message : 'unknown', rateLimit: false };
}

// ╔══════════════════════════════════════════════════════════╗
// ║  VIP WORKER — NEVER STOPS UNTIL stopFlag                 ║
// ╚══════════════════════════════════════════════════════════╝
async function runWorker(leadSess) {
  const b = leadSess.bulk;
  if (!b || b.workerAlive) return;
  b.workerAlive = true;
  b.workerGen = (b.workerGen || 0) + 1;
  const myGen = b.workerGen;

  const senderPool = (b.senderIds && b.senderIds.length) ? b.senderIds : [leadSess.id];
  pushLog('vip', `[S${leadSess.id}] 👑 VIP Worker started (gen ${myGen}) — ${senderPool.map(id => 'S' + id).join(', ')}`);

  let messagesSinceThink = 0;
  let nextThinkAt = Math.floor(randomBetween(THINK_PAUSE_EVERY_MIN, THINK_PAUSE_EVERY_MAX + 1));
  let fatalCrash = false;

  try {
    while (!b.stopFlag) {
      // VIP: stale worker check
      if (b.workerGen !== myGen) {
        pushLog('info', `[S${leadSess.id}] Worker gen ${myGen} superseded by ${b.workerGen} — exiting`);
        return;
      }

      b.lastBeat = Date.now();

      try {
        const anyReady = senderPool.some((id) => {
          const s = getSession(id);
          return isSocketReady(s) && s.ratePausedUntil <= Date.now();
        });

        if (!anyReady) {
          // Wait for a socket to come back
          await sleep(3000);
          continue;
        }

        // Think pause
        if (messagesSinceThink >= nextThinkAt) {
          const pauseMs = Math.floor(randomBetween(THINK_PAUSE_MS_MIN, THINK_PAUSE_MS_MAX));
          pushLog('info', `[S${leadSess.id}] 🧠 Think pause ${(pauseMs / 1000).toFixed(0)}s`);
          await sleepInterruptible(pauseMs, b);
          messagesSinceThink = 0;
          nextThinkAt = Math.floor(randomBetween(THINK_PAUSE_EVERY_MIN, THINK_PAUSE_EVERY_MAX + 1));
          if (b.stopFlag) break;
        }

        for (let mi = 0; mi < b.messages.length && !b.stopFlag; mi++) {
          if (b.workerGen !== myGen) return;

          const msg = b.messages[mi];
          b.msgIndex = mi;
          b.currentMessage = msg;
          const typingMs = computeTypingMs(msg, b.delayMs);

          for (let ti = 0; ti < b.targets.length && !b.stopFlag; ti++) {
            if (b.workerGen !== myGen) return;

            const t = b.targets[ti];
            b.targetIndex = ti;
            b.currentTarget = t.label;
            b.lastBeat = Date.now();

            // Anchored delay
            if (b.lastSendAt) {
              const elapsed = Date.now() - b.lastSendAt;
              const targetDelay = computeSendDelayMs(b);
              const preWait = targetDelay - elapsed - typingMs;
              if (preWait > 0) await sleepInterruptible(preWait, b);
            }
            if (b.stopFlag) break;

            const picked = getReadySenderFromPool(senderPool, b.rrIndex || 0);
            if (!picked) {
              pushLog('warn', `[S${leadSess.id}] ⏸️ No ready sender — waiting 30s`);
              await sleepInterruptible(30000, b);
              break;
            }
            b.rrIndex = picked.nextIndex;
            const activeSender = picked.sess;

            let composerOK = false;
            try {
              const isGroup = t.jid.endsWith('@g.us');
              if (!isGroup) {
                composerOK = await sendPresenceSafe(activeSender, 'composing', t.jid);
                if (composerOK && typingMs > 0) {
                  pushLog('info', `[S${activeSender.id}] ⌨️ Typing ${(typingMs / 1000).toFixed(1)}s → ${t.label}`);
                  await sleepInterruptible(typingMs, b);
                }
              } else {
                const groupPause = Math.floor(randomBetween(1500, 4000));
                await sleepInterruptible(groupPause, b);
              }

              if (b.stopFlag) {
                if (composerOK) await sendPresenceSafe(activeSender, 'paused', t.jid);
                break;
              }

              const finalMsg = addInvisibleVariation(msg);
              const res = await safeSend(activeSender, t.jid, finalMsg);
              b.lastSendAt = Date.now();

              if (composerOK) await sendPresenceSafe(activeSender, 'paused', t.jid);

              if (res.ok) {
                b.sent++;
                messagesSinceThink++;
                pushLog('ok', `[S${activeSender.id} ${maskPhone(activeSender.phone)}] Cycle ${b.cycle + 1} | Msg ${mi + 1}/${b.messages.length} → ${t.label}`);
              } else {
                b.failed++;
                pushLog('err', `[S${activeSender.id}] Msg ${mi + 1} → ${t.label}: ${res.error}`);
                if (res.rateLimit) {
                  activeSender.ratePausedUntil = Date.now() + RATE_PAUSE_MS;
                  pushLog('warn', `[S${activeSender.id}] ⏸️ Rate limit — paused ${RATE_PAUSE_MS / 60000} min`);
                }
              }
            } catch (innerErr) {
              b.failed++;
              pushLog('err', `[S${activeSender.id}] Error → ${t.label}: ${innerErr.message}`);
              if (composerOK) { try { await sendPresenceSafe(activeSender, 'paused', t.jid); } catch (_) {} }
            }

            b.remaining = b.messages.length - (mi + 1);
          }

          if (!senderPool.some((id) => {
            const s = getSession(id);
            return isSocketReady(s) && s.ratePausedUntil <= Date.now();
          }) && !b.stopFlag) break;
        }

        if (!b.stopFlag) {
          b.cycle++;
          b.remaining = b.messages.length;
          b.msgIndex = 0;
          b.targetIndex = 0;
          pushLog('vip', `[S${leadSess.id}] 👑 Cycle ${b.cycle} completed — auto-restarting`);
        }
      } catch (iterationErr) {
        // VIP: DO NOT STOP — log, wait, continue
        pushLog('err', `[S${leadSess.id}] 🚨 Worker iteration error: ${iterationErr.message} — retrying in 5s`);
        await sleep(5000);
        // Loop continues automatically
      }
    }
  } catch (fatalErr) {
    fatalCrash = true;
    pushLog('err', `[S${leadSess.id}] 💥 Worker FATAL: ${fatalErr.message}`);
  } finally {
    b.workerAlive = false;
    if (fatalCrash && !b.stopFlag) {
      // VIP: auto-restart after fatal
      pushLog('heal', `[S${leadSess.id}] 🩹 Worker crashed — auto-restart in 5s`);
      leadSess.workerRestarts = (leadSess.workerRestarts || 0) + 1;
      leadSess.healCount = (leadSess.healCount || 0) + 1;
      leadSess.lastHealAt = Date.now();
      setTimeout(() => {
        if (b.running && !b.stopFlag) runWorker(leadSess);
      }, 5000);
    } else if (b.stopFlag) {
      // Manual stop — this is the ONLY way to stop
      b.running = false;
      b.stopFlag = false;
      b.currentMessage = '';
      b.currentTarget = '';
      pushLog('warn', `[S${leadSess.id}] 🛑 Stopped — Sent: ${b.sent}, Failed: ${b.failed}, Cycles: ${b.cycle}`);
    }
  }
}

// ╔══════════════════════════════════════════════════════════╗
// ║  VIP WATCHDOG — Self-healing every 15s                   ║
// ╚══════════════════════════════════════════════════════════╝
setInterval(() => {
  sessions.forEach((sess) => {
    const b = sess.bulk;
    if (!b || !b.running || b.stopFlag) return;

    // Case 1: Worker died but task is still "running"
    if (!b.workerAlive) {
      pushLog('heal', `[S${sess.id}] 🩹 WATCHDOG: worker dead → restarting`);
      sess.workerRestarts = (sess.workerRestarts || 0) + 1;
      sess.healCount = (sess.healCount || 0) + 1;
      sess.lastHealAt = Date.now();
      runWorker(sess);
      return;
    }

    // Case 2: Worker stuck (no heartbeat for >5min)
    const sinceBeat = Date.now() - (b.lastBeat || 0);
    if (sinceBeat > WORKER_STUCK_THRESHOLD_MS) {
      pushLog('heal', `[S${sess.id}] 🩹 WATCHDOG: worker stuck ${Math.round(sinceBeat / 1000)}s → force restart`);
      sess.healCount = (sess.healCount || 0) + 1;
      sess.lastHealAt = Date.now();
      // Force generation bump to kill old worker
      b.workerGen = (b.workerGen || 0) + 1;
      b.workerAlive = false;
      setTimeout(() => {
        if (b.running && !b.stopFlag) runWorker(sess);
      }, 1000);
    }
  });
}, WATCHDOG_INTERVAL_MS);

// ╔══════════════════════════════════════════════════════════╗
// ║  VIP SOCKET — Infinite auto-reconnect                    ║
// ╚══════════════════════════════════════════════════════════╝
async function openSocketForSession(sess, resetRetries = false) {
  clearReconnectTimer(sess);
  destroySocket(sess);

  if (resetRetries) {
    sess.pairingRetries = 0;
    sess.reconnectAttempts = 0;
  }
  sess.isPaired = false;
  sess.isConnecting = true;
  sess.pairingRequested = false;
  sess.lastError = null;
  sess.presenceOk = true;
  sess.qrRaw = 
