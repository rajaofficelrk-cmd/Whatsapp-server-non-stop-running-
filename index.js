const makeWASocket = require('@whiskeysockets/baileys').default;
const { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, fetchLatestWaWebVersion, Browsers } = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const express = require('express');
const pino = require('pino');
const fs = require('fs');
const path = require('path');
const multer = require('multer');

let QRCode = null;
try { QRCode = require('qrcode'); console.log('✅ QR fallback enabled'); } catch (_) { console.log('⚠ qrcode missing'); }

process.on('uncaughtException', (err) => console.error('🚨 GUARD:', err && err.message ? err.message : err));
process.on('unhandledRejection', (err) => console.error('🚨 GUARD:', err && err.message ? err.message : err));

const TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN || 'YAHAN_APNA_TOKEN_DALO';
const TELEGRAM_OWNER_ID = process.env.TELEGRAM_OWNER_ID || 'YAHAN_APNA_CHAT_ID_DALO';
let tgBot = null;

const PORT = process.env.SERVER_PORT || process.env.PORT || 25029;
const HOST = '0.0.0.0';

const MIN_DELAY_SECONDS = 3;
const DEFAULT_DELAY_SECONDS = 10;
const MAX_DELAY_SECONDS = 60;
const TYPING_MIN_MS = 1500;
const TYPING_MAX_MS = 7000;
const TYPING_MS_PER_CHAR = 30;
const TYPING_DELAY_FRACTION = 0.7;
const TYPING_JITTER = 0.25;
const THINK_PAUSE_EVERY_MIN = 15;
const THINK_PAUSE_EVERY_MAX = 25;
const THINK_PAUSE_MS_MIN = 15000;
const THINK_PAUSE_MS_MAX = 45000;
const RATE_PAUSE_MS = 5 * 60 * 1000;

const SEND_RETRY = 2;
const RETRY_WAIT_MS = 2500;
const WATCHDOG_INTERVAL_MS = 15000;
const WORKER_STUCK_THRESHOLD_MS = 5 * 60 * 1000;
const PAIRING_RETRY_LIMIT = 8;
const RECONNECT_DELAYS = [3000, 5000, 10000, 20000, 30000, 60000];

const CLEANUP = {
  MAX_LOGS: 300,
  TRIM_THRESHOLD: 250,
  UPLOAD_MAX_AGE_MS: 10 * 60 * 1000,
  GROUP_CACHE_MAX_AGE_MS: 60 * 60 * 1000,
  ORPHAN_AUTH_MAX_AGE_MS: 7 * 24 * 60 * 60 * 1000,
  MEMORY_WARN_MB: 400,
  INTERVAL_MS: 5 * 60 * 1000,
};
let lastCleanupAt = 0;
const cleanupStats = { uploadsDeleted: 0, logsTrimmed: 0, cachesCleared: 0, authDirsRemoved: 0, totalRuns: 0 };
let serverStartTime = Date.now();

const serverPassword = process.env.SERVER_PASSWORD || 'RKRAJA';
console.log('\n╔══════════════════════════════════════╗');
console.log('║  👑 RK RAJA XWD — VIP MODE ACTIVE    ║');
console.log('║  🔐 STOP PASSWORD: ' + serverPassword + '           ║');
console.log('╚══════════════════════════════════════╝\n');

const sessions = new Map();

function createSessionState(sid) {
  return {
    id: String(sid), sock: null, isPaired: false, phone: null,
    pairingCode: null, isConnecting: false, pairingRequested: false,
    pairingRetries: 0, connectedAt: null, lastError: null,
    authDir: `auth_info_baileys_${sid}`, groupsCache: {}, bulk: null,
    sessionStartedAt: Date.now(), reconnectTimer: null,
    reconnectAttempts: 0, lastReconnectAt: 0, ratePausedUntil: 0,
    presenceOk: true, qrRaw: null, qrDataUrl: null, qrUpdatedAt: 0,
    healCount: 0, workerRestarts: 0, lastHealAt: 0,
  };
}

function getSession(sid) {
  if (sid === undefined || sid === null) sid = '1';
  return sessions.get(String(sid));
}
function clearReconnectTimer(sess) {
  if (sess && sess.reconnectTimer) { clearTimeout(sess.reconnectTimer); sess.reconnectTimer = null; }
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
  try { if (sess && sess.authDir && fs.existsSync(sess.authDir)) fs.rmSync(sess.authDir, { recursive: true, force: true }); } catch (_) {}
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
    });
  });
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

const logs = { list: [], id: 0 };
function pushLog(type, msg) {
  logs.list.push({ id: ++logs.id, ts: Date.now(), type, msg });
  if (logs.list.length > CLEANUP.MAX_LOGS) logs.list.splice(0, logs.list.length - CLEANUP.MAX_LOGS);
  const icons = { ok: '✅', err: '❌', warn: '⚠️', info: 'ℹ️', vip: '👑', heal: '🩹' };
  console.log(`${icons[type] || '•'} ${msg}`);
}
function formatUptime(ms) {
  const s = Math.floor(ms / 1000);
  return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function isSocketReady(sess) { return !!(sess && sess.sock && sess.isPaired); }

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
    if (jid && jid.endsWith('@g.us')) return false;
    await sess.sock.sendPresenceUpdate(state, jid);
    return true;
  } catch (e) {
    if (sess) { sess.presenceOk = false; setTimeout(() => { if (sess) sess.presenceOk = true; }, 5 * 60 * 1000); }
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
    if (isSocketReady(s) && s.ratePausedUntil <= Date.now()) return { sess: s, nextIndex: (rrIndex + offset + 1) % len };
  }
  return null;
}

async function getGroupMentionData(sess, jid) {
  try {
    const cache = sess.groupsCache[jid] || (sess.groupsCache[jid] = { id: jid, name: '', size: 0 });
    const now = Date.now();
    if (Array.isArray(cache.participantIds) && cache.participantFetchedAt && now - cache.participantFetchedAt < 10 * 60 * 1000) return cache.participantIds;
    if (!sess.sock || typeof sess.sock.groupMetadata !== 'function') return [];
    const meta = await sess.sock.groupMetadata(jid);
    const ids = []; const seen = new Set();
    (meta.participants || []).forEach((p) => {
      const id = p && (p.id || p.lid || p.phoneNumber);
      if (id && !seen.has(id)) { seen.add(id); ids.push(id); }
    });
    cache.participantIds = ids; cache.participantFetchedAt = now; cache.size = ids.length;
    return ids;
  } catch (_) { return []; }
}

function buildGroupMentionPrefix(participantIds) {
  const mentions = []; const tags = []; const seen = new Set();
  (participantIds || []).forEach((jid) => {
    if (!jid || seen.has(jid)) return;
    seen.add(jid);
    mentions.push(jid);
    const user = String(jid).split('@')[0].split(':')[0];
    tags.push('@' + user);
  });
  return { prefix: tags.length ? tags.join(' ') + '\n\n' : '', mentions };
}

async function safeSend(sess, jid, text, mentions) {
  let lastErr = null;
  for (let attempt = 0; attempt <= SEND_RETRY; attempt++) {
    try {
      if (!isSocketReady(sess)) throw new Error('socket not ready');
      if (!jid.endsWith('@g.us')) {
        try {
          const [exists] = await sess.sock.onWhatsApp(jid);
          if (!exists || !exists.exists) return { ok: false, error: 'Not on WhatsApp', rateLimit: false, permanent: true };
        } catch (_) {}
      }
      const payload = { text };
      if (Array.isArray(mentions) && mentions.length) payload.mentions = mentions;
      await sess.sock.sendMessage(jid, payload);
      return { ok: true };
    } catch (e) {
      lastErr = e;
      const msg = e && e.message ? e.message : 'unknown';
      const isRate = /rate-overlimit|rate limit|too many|429/i.test(msg);
      const isForbidden = /forbidden|403|not-authorized|blocked/i.test(msg);
      if (isRate || isForbidden) return { ok: false, error: msg, rateLimit: true };
      if (attempt < SEND_RETRY) { pushLog('warn', `[S${sess.id}] 🔄 Retry ${attempt + 1}/${SEND_RETRY} → ${jid}: ${msg}`); await sleep(RETRY_WAIT_MS); }
    }
  }
  return { ok: false, error: lastErr ? lastErr.message : 'unknown', rateLimit: false };
}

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
      if (b.workerGen !== myGen) return;
      b.lastBeat = Date.now();
      try {
        const anyReady = senderPool.some((id) => {
          const s = getSession(id);
          return isSocketReady(s) && s.ratePausedUntil <= Date.now();
        });
        if (!anyReady) { await sleep(3000); continue; }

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
          b.msgIndex = mi; b.currentMessage = msg;
          const typingMs = computeTypingMs(msg, b.delayMs);

          for (let ti = 0; ti < b.targets.length && !b.stopFlag; ti++) {
            if (b.workerGen !== myGen) return;
            const t = b.targets[ti];
            b.targetIndex = ti; b.currentTarget = t.label; b.lastBeat = Date.now();

            if (b.lastSendAt) {
              const elapsed = Date.now() - b.lastSendAt;
              const targetDelay = computeSendDelayMs(b);
              const preWait = targetDelay - elapsed - typingMs;
              if (preWait > 0) await sleepInterruptible(preWait, b);
            }
            if (b.stopFlag) break;

            const picked = getReadySenderFromPool(senderPool, b.rrIndex || 0);
            if (!picked) { pushLog('warn', `[S${leadSess.id}] ⏸️ No ready sender — wait 30s`); await sleepInterruptible(30000, b); break; }
            b.rrIndex = picked.nextIndex;
            const activeSender = picked.sess;

            let composerOK = false;
            try {
              const isGroup = t.jid.endsWith('@g.us');
              let mentionPrefix = ''; let mentions = [];

              if (!isGroup) {
                composerOK = await sendPresenceSafe(activeSender, 'composing', t.jid);
                if (composerOK && typingMs > 0) {
                  pushLog('info', `[S${activeSender.id}] ⌨️ Typing ${(typingMs / 1000).toFixed(1)}s → ${t.label}`);
                  await sleepInterruptible(typingMs, b);
                }
              } else {
                if (b.mentionAll) {
                  const pids = await getGroupMentionData(activeSender, t.jid);
                  if (pids.length) {
                    const built = buildGroupMentionPrefix(pids);
                    mentionPrefix = built.prefix; mentions = built.mentions;
                    pushLog('vip', `[S${activeSender.id}] 👥 Auto-mention ${mentions.length} members → ${t.label}`);
                  }
                }
                const groupPause = Math.floor(randomBetween(1500, 4000));
                await sleepInterruptible(groupPause, b);
              }

              if (b.stopFlag) { if (composerOK) await sendPresenceSafe(activeSender, 'paused', t.jid); break; }

              const finalMsg1 = mentionPrefix + addInvisibleVariation(msg);
              const res = await safeSend(activeSender, t.jid, finalMsg1, mentions);
              b.lastSendAt = Date.now();
              if (composerOK) await sendPresenceSafe(activeSender, 'paused', t.jid);

              if (res.ok) {
                b.sent++; messagesSinceThink++;
                pushLog('ok', `[S${activeSender.id} ${maskPhone(activeSender.phone)}] Cycle ${b.cycle + 1} | Msg ${mi + 1}/${b.messages.length} → ${t.label}${b.doubleSend ? ' (1/2)' : ''}`);
              } else {
                b.failed++;
                pushLog('err', `[S${activeSender.id}] Msg ${mi + 1} → ${t.label}: ${res.error}`);
                if (res.rateLimit) { activeSender.ratePausedUntil = Date.now() + RATE_PAUSE_MS; pushLog('warn', `[S${activeSender.id}] ⏸️ Rate limit — paused ${RATE_PAUSE_MS / 60000} min`); }
              }

              if (b.doubleSend && res.ok && !b.stopFlag) {
                await sleepInterruptible(Math.floor(randomBetween(1500, 3500)), b);
                if (!b.stopFlag) {
                  const finalMsg2 = mentionPrefix + addInvisibleVariation(msg);
                  const res2 = await safeSend(activeSender, t.jid, finalMsg2, mentions);
                  b.lastSendAt = Date.now();
                  if (res2.ok) {
                    b.sent++; messagesSinceThink++;
                    pushLog('ok', `[S${activeSender.id} ${maskPhone(activeSender.phone)}] Cycle ${b.cycle + 1} | Msg ${mi + 1}/${b.messages.length} → ${t.label} (2/2)`);
                  } else {
                    b.failed++;
                    pushLog('err', `[S${activeSender.id}] Msg ${mi + 1} (2/2) → ${t.label}: ${res2.error}`);
                    if (res2.rateLimit) { activeSender.ratePausedUntil = Date.now() + RATE_PAUSE_MS; pushLog('warn', `[S${activeSender.id}] ⏸️ Rate limit — paused ${RATE_PAUSE_MS / 60000} min`); }
                  }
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
          b.cycle++; b.remaining = b.messages.length; b.msgIndex = 0; b.targetIndex = 0;
          pushLog('vip', `[S${leadSess.id}] 👑 Cycle ${b.cycle} completed — auto-restarting`);
        }
      } catch (iterationErr) {
        pushLog('err', `[S${leadSess.id}] 🚨 Worker iteration error: ${iterationErr.message} — retry 5s`);
        await sleep(5000);
      }
    }
  } catch (fatalErr) {
    fatalCrash = true;
    pushLog('err', `[S${leadSess.id}] 💥 Worker FATAL: ${fatalErr.message}`);
  } finally {
    b.workerAlive = false;
    if (fatalCrash && !b.stopFlag) {
      pushLog('heal', `[S${leadSess.id}] 🩹 Worker crashed — auto-restart 5s`);
      leadSess.workerRestarts = (leadSess.workerRestarts || 0) + 1;
      leadSess.healCount = (leadSess.healCount || 0) + 1;
      leadSess.lastHealAt = Date.now();
      setTimeout(() => { if (b.running && !b.stopFlag) runWorker(leadSess); }, 5000);
    } else if (b.stopFlag) {
      b.running = false; b.stopFlag = false; b.currentMessage = ''; b.currentTarget = '';
      pushLog('warn', `[S${leadSess.id}] 🛑 Stopped — Sent: ${b.sent}, Failed: ${b.failed}, Cycles: ${b.cycle}`);
    }
  }
}

setInterval(() => {
  sessions.forEach((sess) => {
    const b = sess.bulk;
    if (!b || !b.running || b.stopFlag) return;
    if (!b.workerAlive) {
      pushLog('heal', `[S${sess.id}] 🩹 WATCHDOG: worker dead → restart`);
      sess.workerRestarts = (sess.workerRestarts || 0) + 1;
      sess.healCount = (sess.healCount || 0) + 1;
      sess.lastHealAt = Date.now();
      runWorker(sess);
      return;
    }
    const sinceBeat = Date.now() - (b.lastBeat || 0);
    if (sinceBeat > WORKER_STUCK_THRESHOLD_MS) {
      pushLog('heal', `[S${sess.id}] 🩹 WATCHDOG: worker stuck ${Math.round(sinceBeat / 1000)}s → force restart`);
      sess.healCount = (sess.healCount || 0) + 1;
      sess.lastHealAt = Date.now();
      b.workerGen = (b.workerGen || 0) + 1;
      b.workerAlive = false;
      setTimeout(() => { if (b.running && !b.stopFlag) runWorker(sess); }, 1000);
    }
  });
}, WATCHDOG_INTERVAL_MS);

async function openSocketForSession(sess, resetRetries = false) {
  clearReconnectTimer(sess);
  destroySocket(sess);

  if (resetRetries) { sess.pairingRetries = 0; sess.reconnectAttempts = 0; }
  sess.isPaired = false; sess.isConnecting = true;
  sess.pairingRequested = false; sess.lastError = null;
  sess.presenceOk = true; sess.qrRaw = null; sess.qrDataUrl = null;

  fs.mkdirSync(sess.authDir, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(sess.authDir);
  let version;
  try { if (typeof fetchLatestWaWebVersion === 'function') ({ version } = await fetchLatestWaWebVersion()); } catch (_) {}
  if (!version) ({ version } = await fetchLatestBaileysVersion());
  console.log(`[S${sess.id}] WA Web version: ${version.join('.')}`);

  const browserTuple = Browsers && Browsers.wa_web ? Browsers.wa_web('Chrome') : (Browsers && Browsers.ubuntu ? Browsers.ubuntu('Chrome') : ['Ubuntu', 'Chrome', '20.0.04']);

  const sock = makeWASocket({
    version, auth: state, printQRInTerminal: false,
    logger: pino({ level: 'silent' }), browser: browserTuple,
    mobile: false, syncFullHistory: false, markOnlineOnConnect: false,
    connectTimeoutMs: 90000, defaultQueryTimeoutMs: 90000,
    keepAliveIntervalMs: 25000, qrTimeout: 90000,
    generateHighQualityLinkPreview: false,
  });

  sess.sock = sock;
  sock.ev.on('creds.update', async () => { try { await saveCreds(); } catch (_) {} });

  sock.ev.on('groups.upsert', (groups) => {
    groups.forEach((g) => {
      const pids = (g.participants || []).map(p => p && (p.id || p.lid || p.phoneNumber)).filter(Boolean);
      sess.groupsCache[g.id] = { id: g.id, name: g.subject || '', size: g.participants ? g.participants.length : 0, participantIds: pids, participantFetchedAt: Date.now() };
    });
  });
  sock.ev.on('groups.update', (updates) => {
    updates.forEach((u) => {
      if (sess.groupsCache[u.id]) { if (u.subject) sess.groupsCache[u.id].name = u.subject; }
      else if (u.id) sess.groupsCache[u.id] = { id: u.id, name: u.subject || '', size: 0 };
    });
  });

  const triggerPairingIfNeeded = async () => {
    if (sess.sock !== sock) return;
    if (sock.authState?.creds?.registered) return;
    if (!sess.phone || sess.pairingRequested) return;
    sess.pairingRequested = true;
    try {
      await sleep(700);
      if (sess.sock !== sock || sock.authState?.creds?.registered) { sess.pairingRequested = false; return; }
      const rawCode = await sock.requestPairingCode(sess.phone);
      if (sess.sock !== sock) return;
      sess.pairingCode = rawCode ? String(rawCode).trim() : null;
      sess.lastError = null;
      console.log(`\n📱 [S${sess.id}] PAIRING CODE for ${sess.phone}: ${sess.pairingCode}\n`);
      pushLog('vip', `[S${sess.id}] 👑 Pairing code: ${sess.pairingCode}`);
      if (tgBot && TELEGRAM_OWNER_ID && !TELEGRAM_OWNER_ID.includes('YAHAN')) {
        try { tgBot.sendMessage(TELEGRAM_OWNER_ID, `📱 *Pairing Code [Session ${sess.id}]*\n\nNumber: \`${sess.phone}\`\nCode: \`${sess.pairingCode}\``, { parse_mode: 'Markdown' }); } catch (_) {}
      }
    } catch (err) {
      if (sess.sock !== sock) return;
      sess.pairingRequested = false; sess.pairingCode = null;
      sess.lastError = err?.message || 'Pairing failed';
      pushLog('err', `[S${sess.id}] Pairing code error: ${sess.lastError}`);
    }
  };

  sock.ev.on('connection.update', async (update) => {
    if (sess.sock !== sock) return;
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      sess.qrRaw = qr; sess.qrUpdatedAt = Date.now();
      if (QRCode) { try { sess.qrDataUrl = await QRCode.toDataURL(qr, { width: 260, margin: 1 }); } catch (_) {} }
    }

    if ((connection === 'connecting' || qr) && !sock.authState?.creds?.registered) triggerPairingIfNeeded();

    if (connection === 'open') {
      clearReconnectTimer(sess);
      try { await saveCreds(); } catch (_) {}
      sess.isPaired = true; sess.pairingCode = null; sess.pairingRequested = false;
      sess.pairingRetries = 0; sess.reconnectAttempts = 0; sess.isConnecting = false;
      sess.connectedAt = new Date().toISOString(); sess.lastError = null;
      sess.qrRaw = null; sess.qrDataUrl = null;

      const authedPhone = sock?.user?.id ? sock.user.id.split(':')[0].split('@')[0] : sess.phone;
      if (authedPhone) sess.phone = authedPhone;

      pushLog('vip', `[S${sess.id}] 👑 VIP connected (${sess.phone || 'unknown'})`);
      if (tgBot && TELEGRAM_OWNER_ID && !TELEGRAM_OWNER_ID.includes('YAHAN')) {
        try { tgBot.sendMessage(TELEGRAM_OWNER_ID, `👑 *VIP Connected [S${sess.id}]*\n\nNumber: \`${sess.phone || 'unknown'}\``, { parse_mode: 'Markdown' }); } catch (_) {}
      }

      setTimeout(async () => {
        try {
          if (sess.sock === sock && typeof sock.groupFetchAllParticipating === 'function') {
            const all = await sock.groupFetchAllParticipating();
            Object.values(all).forEach((g) => {
              const pids = (g.participants || []).map(p => p && (p.id || p.lid || p.phoneNumber)).filter(Boolean);
              sess.groupsCache[g.id] = { id: g.id, name: g.subject || '', size: g.participants ? g.participants.length : 0, participantIds: pids, participantFetchedAt: Date.now() };
            });
            pushLog('info', `[S${sess.id}] Loaded ${Object.keys(sess.groupsCache).length} groups`);
          }
        } catch (_) {}
      }, 3000);

      if (sess.bulk && sess.bulk.running && !sess.bulk.workerAlive && !sess.bulk.stopFlag) {
        pushLog('heal', `[S${sess.id}] 🩹 Reconnected — resuming bulk`);
        setTimeout(() => runWorker(sess), 1000);
      }
    }

    if (connection === 'close') {
      const boomErr = new Boom(lastDisconnect?.error);
      const statusCode = boomErr?.output?.statusCode;
      const reasonText = lastDisconnect?.error?.message || boomErr?.message || 'unknown';
      const isLoggedOut = statusCode === DisconnectReason.loggedOut;
      const wasRegistered = !!sock.authState?.creds?.registered;

      pushLog('warn', `[S${sess.id}] Connection closed (code=${statusCode || 'unknown'}, reason=${reasonText})`);
      sess.isPaired = false; sess.isConnecting = false; sess.pairingRequested = false;
      destroySocket(sess);

      if (isLoggedOut) {
        wipeAuthDir(sess); sess.pairingCode = null; sess.pairingRetries = 0;
        sess.phone = null; sess.reconnectAttempts = 0;
        if (sess.bulk && sess.bulk.running) sess.bulk.stopFlag = true;
        pushLog('warn', `[S${sess.id}] 🔒 Logged out permanently`);
        return;
      }

      if (wasRegistered && sess.phone) {
        sess.reconnectAttempts = (sess.reconnectAttempts || 0) + 1;
        const delayIdx = Math.min(sess.reconnectAttempts - 1, RECONNECT_DELAYS.length - 1);
        const delay = RECONNECT_DELAYS[delayIdx];
        clearReconnectTimer(sess); sess.lastReconnectAt = Date.now();
        pushLog('heal', `[S${sess.id}] 🩹 VIP auto-reconnect #${sess.reconnectAttempts} in ${delay / 1000}s`);
        sess.reconnectTimer = setTimeout(() => {
          if (!sess.isConnecting && sess.phone && sess.sock !== sock) {
            openSocketForSession(sess, false).catch((e) => {
              pushLog('err', `[S${sess.id}] Reconnect error: ${e.message}`);
              sess.reconnectTimer = setTimeout(() => openSocketForSession(sess, false).catch(() => {}), 10000);
            });
          }
        }, delay);
        return;
      }

      sess.pairingCode = null;
      if (!wasRegistered && sess.phone && sess.pairingRetries < PAIRING_RETRY_LIMIT) {
        sess.pairingRetries += 1;
        clearReconnectTimer(sess);
        pushLog('info', `[S${sess.id}] Re-initiating pairing socket (${sess.pairingRetries}/${PAIRING_RETRY_LIMIT})...`);
        sess.reconnectTimer = setTimeout(() => {
          if (!sess.isConnecting && !sess.isPaired && sess.phone) openSocketForSession(sess, false).catch((e) => console.error(e.message));
        }, 1500);
      } else {
        sess.lastError = `Pairing closed (code=${statusCode || 'unknown'}) — tap Refresh Code`;
      }
    }
  });
}

async function connectSession(sid, phone, freshPair = false) {
  let sess = getSession(sid);
  if (!sess) { sess = createSessionState(sid); sessions.set(String(sid), sess); }
  const cleanPhone = phone ? String(phone).replace(/\D/g, '') : '';
  if (freshPair && !cleanPhone) throw new Error('Valid phone number required');

  if (freshPair) {
    clearReconnectTimer(sess); destroySocket(sess); wipeAuthDir(sess);
    sess.pairingCode = null; sess.phone = cleanPhone;
    await openSocketForSession(sess, true);
  } else {
    if (sess.isConnecting || sess.isPaired) return;
    if (cleanPhone) sess.phone = cleanPhone;
    await openSocketForSession(sess, false);
  }
}

async function autoLoadSessions() {
  try {
    const dirs = fs.readdirSync(__dirname).filter((d) => d.startsWith('auth_info_baileys_'));
    if (!dirs.length) { console.log('📂 No saved sessions'); return; }
    console.log(`📂 Found ${dirs.length} saved session(s) — auto connecting...`);
    for (const dir of dirs) {
      const sid = dir.replace('auth_info_baileys_', '');
      const credsFile = path.join(__dirname, dir, 'creds.json');
      if (!fs.existsSync(credsFile)) continue;
      let creds = {};
      try { creds = JSON.parse(fs.readFileSync(credsFile, 'utf8')); } catch (_) {}
      const phone = creds.me && creds.me.id ? creds.me.id.split(':')[0].split('@')[0] : null;
      let sess = getSession(sid);
      if (!sess) { sess = createSessionState(sid); sessions.set(sid, sess); }
      sess.phone = phone;
      pushLog('info', `🔄 Auto-loading Session ${sid}${phone ? ' (' + phone + ')' : ''}...`);
      connectSession(sid, phone, false).catch((e) => { pushLog('err', `[S${sid}] Auto-load failed: ${e.message}`); });
      await sleep(1500);
    }
  } catch (e) { console.error('Auto-load error:', e.message); }
}

async function runAutoCleanup(reason = 'scheduled') {
  let changed = false;
  try {
    if (logs.list.length > CLEANUP.TRIM_THRESHOLD) {
      const toRemove = logs.list.length - CLEANUP.MAX_LOGS + 50;
      if (toRemove > 0) { logs.list.splice(0, toRemove); cleanupStats.logsTrimmed += toRemove; changed = true; }
    }
    const uploadsDir = path.join(__dirname, 'uploads');
    if (fs.existsSync(uploadsDir)) {
      for (const f of fs.readdirSync(uploadsDir)) {
        const fp = path.join(uploadsDir, f);
        try {
          const stat = fs.statSync(fp);
          if (Date.now() - stat.mtimeMs > CLEANUP.UPLOAD_MAX_AGE_MS) { fs.unlinkSync(fp); cleanupStats.uploadsDeleted += 1; changed = true; }
        } catch (_) {}
      }
    }
    sessions.forEach((sess) => {
      Object.keys(sess.groupsCache).forEach((gid) => {
        const g = sess.groupsCache[gid];
        if (g.participantFetchedAt && Date.now() - g.participantFetchedAt > CLEANUP.GROUP_CACHE_MAX_AGE_MS) {
          delete g.participantIds; delete g.participantFetchedAt; cleanupStats.cachesCleared += 1; changed = true;
        }
      });
    });
    try {
      const dirs = fs.readdirSync(__dirname).filter(d => d.startsWith('auth_info_baileys_'));
      for (const dir of dirs) {
        const sid = dir.replace('auth_info_baileys_', '');
        if (!sessions.has(sid)) {
          try {
            const stat = fs.statSync(path.join(__dirname, dir));
            if (Date.now() - stat.mtimeMs > CLEANUP.ORPHAN_AUTH_MAX_AGE_MS) {
              fs.rmSync(path.join(__dirname, dir), { recursive: true, force: true });
              cleanupStats.authDirsRemoved += 1; changed = true;
            }
          } catch (_) {}
        }
      }
    } catch (_) {}
    const memMB = process.memoryUsage().rss / 1024 / 1024;
    if (memMB > CLEANUP.MEMORY_WARN_MB) {
      pushLog('warn', `⚠️ High memory ${memMB.toFixed(0)}MB — clearing caches`);
      sessions.forEach((sess) => {
        Object.keys(sess.groupsCache).forEach((gid) => {
          const g = sess.groupsCache[gid];
          if (g.participantIds) { delete g.participantIds; delete g.participantFetchedAt; cleanupStats.cachesCleared += 1; changed = true; }
        });
      });
    }
    lastCleanupAt = Date.now();
    cleanupStats.totalRuns += 1;
    if (changed) pushLog('heal', `🧹 Auto-cleanup (${reason}): uploads=${cleanupStats.uploadsDeleted} logs=${cleanupStats.logsTrimmed} caches=${cleanupStats.cachesCleared} authDirs=${cleanupStats.authDirsRemoved}`);
  } catch (e) { console.error('Auto-cleanup error:', e.message); }
}
setInterval(() => runAutoCleanup('scheduled'), CLEANUP.INTERVAL_MS);

const app = express();
app.use(express.json());

const HTML_PATH = path.join(__dirname, 'index.html');
let DASHBOARD_HTML = '';
try {
  DASHBOARD_HTML = fs.readFileSync(HTML_PATH, 'utf8');
  console.log('✅ index.html loaded (' + DASHBOARD_HTML.length + ' bytes)');
} catch (e) {
  console.error('❌ index.html missing:', e.message);
}

app.get('/', (req, res) => {
  if (!DASHBOARD_HTML) {
    return res.status(500).type('html').send('<html><body style="background:#000;color:#ffd700;font-family:monospace;padding:40px"><h1>❌ index.html missing</h1><p>Upload <b>index.html</b> to repo root and redeploy.</p><p>Health: <a href="/health" style="color:#fff">/health</a></p></body></html>');
  }
  res.type('html').send(DASHBOARD_HTML);
});

app.get('/health', (req, res) => res.json({
  status: 'vip_ok',
  sessions: sessions.size,
  uptime: formatUptime(Date.now() - serverStartTime),
  running: [...sessions.values()].filter((s) => s.bulk && s.bulk.running).length,
  memory: {
    rssMB: Number((process.memoryUsage().rss / 1024 / 1024).toFixed(1)),
    heapUsedMB: Number((process.memoryUsage().heapUsed / 1024 / 1024).toFixed(1)),
  },
  logsCount: logs.list.length,
  lastCleanupAgoSec: lastCleanupAt ? Math.floor((Date.now() - lastCleanupAt) / 1000) : null,
}));

app.get('/api/cleanup/status', (req, res) => res.json({
  lastCleanupAt,
  lastCleanupAgoSec: lastCleanupAt ? Math.floor((Date.now() - lastCleanupAt) / 1000) : null,
  stats: cleanupStats,
  memory: {
    rssMB: Number((process.memoryUsage().rss / 1024 / 1024).toFixed(1)),
    heapUsedMB: Number((process.memoryUsage().heapUsed / 1024 / 1024).toFixed(1)),
  },
  logsCount: logs.list.length,
}));

app.post('/api/cleanup/run', async (req, res) => {
  await runAutoCleanup('manual');
  res.json({ success: true, stats: cleanupStats });
});

const upload = multer({ dest: 'uploads/' });
try { fs.mkdirSync('uploads', { recursive: true }); } catch (_) {}

app.get('/api/sessions', (req, res) => res.json({ sessions: getAllSessionsInfo() }));

app.post('/api/pair', async (req, res) => {
  try {
    const body = req.body || {};
    const { sessionId } = body;
    const rawPhone = body.phone || body.number || body.phoneNumber;
    const cleanPhone = rawPhone ? String(rawPhone).replace(/\D/g, '') : '';
    if (!cleanPhone || !/^\d{10,15}$/.test(cleanPhone)) return res.status(400).json({ success: false, error: 'Invalid phone number' });

    let sid = sessionId ? String(sessionId) : null;
    const byPhone = [...sessions.values()].find((s) => s.phone === cleanPhone && s.id !== sid);
    if (byPhone) sid = byPhone.id;
    if (!sid) {
      let n = 1;
      while (sessions.has(String(n))) n += 1;
      try {
        fs.readdirSync(__dirname).filter((d) => d.startsWith('auth_info_baileys_')).forEach((d) => {
          const num = Number(d.replace('auth_info_baileys_', ''));
          if (!Number.isNaN(num) && num >= n) n = num + 1;
        });
      } catch (_) {}
      sid = String(n);
    }
    let sess = sessions.get(sid);
    if (!sess) { sess = createSessionState(sid); sessions.set(sid, sess); }
    if (sess.isPaired) return res.status(400).json({ success: false, error: `Already paired (Session ${sid})` });

    connectSession(sid, cleanPhone, true).catch((e) => { sess.lastError = e.message; sess.isConnecting = false; });

    let code = null;
    for (let i = 0; i < 25; i++) {
      await sleep(1000);
      if (sess.pairingCode) { code = sess.pairingCode; break; }
      if (sess.isPaired) break;
      if (sess.lastError) break;
    }
    if (!code) {
      pushLog('warn', `[S${sid}] Pairing retry on fresh socket`);
      sess.lastError = null; sess.pairingCode = null;
      await connectSession(sid, cleanPhone, true).catch((e) => { sess.lastError = e.message; });
      for (let i = 0; i < 25; i++) {
        await sleep(1000);
        if (sess.pairingCode) { code = sess.pairingCode; break; }
        if (sess.isPaired) break;
        if (sess.lastError) break;
      }
    }
    if (!code) return res.status(200).json({ success: false, sessionId: sid, error: sess.lastError || 'Pairing code not ready — press Get Pairing Code again' });
    res.json({ success: true, sessionId: sid, code });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.post('/api/pair/refresh', async (req, res) => {
  try {
    const { sessionId } = req.body || {};
    const sid = String(sessionId || '1');
    const sess = getSession(sid);
    if (!sess) return res.status(404).json({ success: false, error: 'Session not found' });
    if (sess.isPaired) return res.json({ success: true, paired: true });

    pushLog('info', `[S${sid}] Refreshing pairing code`);

    if (sess.sock && !sess.sock.authState?.creds?.registered && sess.phone) {
      try {
        const rawCode = await sess.sock.requestPairingCode(sess.phone);
        if (rawCode) {
          sess.pairingCode = String(rawCode).trim();
          sess.lastError = null;
          pushLog('vip', `[S${sid}] 👑 Code refreshed: ${sess.pairingCode}`);
          return res.json({ success: true, code: sess.pairingCode, sessionId: sid });
        }
      } catch (e) { pushLog('warn', `[S${sid}] Same-socket refresh failed: ${e.message}`); }
    }

    if (!sess.phone) return res.status(400).json({ success: false, error: 'Phone not set' });
    sess.lastError = null; sess.pairingCode = null; sess.pairingRetries = 0;
    await connectSession(sid, sess.phone, true).catch((e) => { sess.lastError = e.message; });

    let code = null;
    for (let i = 0; i < 25; i++) {
      await sleep(1000);
      if (sess.pairingCode) { code = sess.pairingCode; break; }
      if (sess.isPaired) break;
      if (sess.lastError) break;
    }
    if (sess.isPaired) return res.json({ success: true, paired: true });
    if (!code) return res.status(200).json({ success: false, sessionId: sid, error: sess.lastError || 'Could not generate' });
    res.json({ success: true, code, sessionId: sid });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.get('/api/qr', async (req, res) => {
  try {
    const sid = String(req.query.sessionId || '1');
    const sess = getSession(sid);
    if (!sess) return res.status(404).json({ success: false, error: 'Session not found' });
    if (sess.isPaired) return res.json({ success: true, paired: true });
    if (!sess.qrDataUrl) return res.status(200).json({ success: false, error: 'QR not ready' });
    res.json({ success: true, qrDataUrl: sess.qrDataUrl, sessionId: sid, updatedAt: sess.qrUpdatedAt });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.post('/api/logout', async (req, res) => {
  try {
    const { sessionId, password } = req.body || {};
    if (password !== serverPassword) return res.status(401).json({ success: false, error: '🔐 Wrong password' });
    const sid = String(sessionId || '1');
    const sess = getSession(sid);
    if (!sess) return res.status(400).json({ success: false, error: 'Session not found' });
    clearReconnectTimer(sess);
    if (sess.bulk && sess.bulk.running) sess.bulk.stopFlag = true;
    if (sess.sock) { try { await sess.sock.logout(); } catch (_) {} }
    destroySocket(sess); wipeAuthDir(sess); sessions.delete(sid);
    pushLog('warn', `[S${sid}] Logged out`);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.get('/api/groups', async (req, res) => {
  try {
    const sid = String(req.query.sessionId || '1');
    const sess = getSession(sid);
    if (!sess || !sess.isPaired || !sess.sock) return res.status(400).json({ success: false, error: 'Session not paired' });
    const map = new Map();
    Object.values(sess.groupsCache).forEach((g) => map.set(g.id, g));
    if (typeof sess.sock.groupFetchAllParticipating === 'function') {
      try {
        const all = await sess.sock.groupFetchAllParticipating();
        Object.values(all).forEach((g) => {
          const pids = (g.participants || []).map(p => p && (p.id || p.lid || p.phoneNumber)).filter(Boolean);
          map.set(g.id, { id: g.id, name: g.subject || '', size: g.participants ? g.participants.length : 0, participantIds: pids, participantFetchedAt: Date.now() });
        });
      } catch (_) {}
    }
    const groups = [...map.values()].filter((g) => g.id && g.id.endsWith('@g.us')).sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    groups.forEach((g) => { sess.groupsCache[g.id] = g; });
    res.json({ success: true, groups });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.post('/api/bulk/start', upload.single('file'), async (req, res) => {
  try {
    const { sessionId, senderIds, groupIds, numbers, hater, lastHater, delay, doubleSend, mentionAll } = req.body || {};
    let parsedSenders = [];
    try { parsedSenders = JSON.parse(senderIds || '[]'); } catch (_) {}
    if (!Array.isArray(parsedSenders) || !parsedSenders.length) { if (sessionId) parsedSenders = [String(sessionId)]; }
    parsedSenders = [...new Set(parsedSenders.map((x) => String(x).trim()).filter(Boolean))];

    const readySenders = parsedSenders.filter((id) => isSocketReady(getSession(id)));
    if (!readySenders.length) { if (req.file) try { fs.unlinkSync(req.file.path); } catch (_) {} return res.status(400).json({ success: false, error: 'Need at least one paired sender' }); }

    const leadSid = readySenders[0];
    const sess = getSession(leadSid);

    const anyRunning = [...sessions.values()].some((s) => s.bulk && s.bulk.running);
    if (anyRunning) { if (req.file) try { fs.unlinkSync(req.file.path); } catch (_) {} return res.status(400).json({ success: false, error: 'Task already running' }); }
    if (!req.file) return res.status(400).json({ success: false, error: 'Upload .txt file' });

    let messages = [];
    try { messages = parseMessagesFile(req.file.path); } finally { try { fs.unlinkSync(req.file.path); } catch (_) {} }
    if (!messages.length) return res.status(400).json({ success: false, error: 'No valid messages' });

    let parsedGroups = [];
    try { parsedGroups = JSON.parse(groupIds || '[]'); } catch (_) {}

    const targets = []; const seen = new Set();
    const numberTargets = parseNumbers(numbers || '');
    numberTargets.forEach((n) => { if (seen.has(n.jid)) return; seen.add(n.jid); targets.push({ jid: n.jid, label: n.label }); });
    parsedGroups.forEach((jid) => {
      if (!jid || seen.has(jid)) return;
      seen.add(jid);
      const meta = sess.groupsCache[jid];
      targets.push({ jid, label: meta && meta.name ? `[G] ${meta.name}` : `[G] ${jid}` });
    });

    if (!targets.length) return res.status(400).json({ success: false, error: 'No targets' });

    let delaySec = parseInt(delay) || DEFAULT_DELAY_SECONDS;
    if (delaySec < MIN_DELAY_SECONDS) delaySec = MIN_DELAY_SECONDS;
    const waitMs = delaySec * 1000;
    const prefix = hater && hater.trim() ? hater.trim() + '\n\n' : '';
    const suffix = lastHater && lastHater.trim() ? '\n\n' + lastHater.trim() : '';
    const preparedMessages = messages.map((m) => prefix + m + suffix);

    const isDouble = String(doubleSend) === 'false' ? false : true;
    const isMention = String(mentionAll) === 'false' ? false : true;

    sess.bulk = {
      running: true, stopFlag: false,
      senderIds: readySenders, rrIndex: 0,
      sent: 0, failed: 0, blocked: 0,
      total: messages.length, remaining: messages.length,
      cycle: 0, msgIndex: 0, targetIndex: 0, totalTargets: targets.length,
      currentMessage: '', currentTarget: '',
      targets, messages: preparedMessages, delayMs: waitMs,
      workerAlive: false, lastBeat: Date.now(), startedAt: Date.now(),
      lastSendAt: null, workerGen: 0,
      doubleSend: isDouble, mentionAll: isMention,
    };

    const groupCount = targets.filter((t) => t.jid.endsWith('@g.us')).length;
    const numCount = targets.length - groupCount;
    pushLog('vip', `[S${leadSid}] 👑 VIP Task started — ${readySenders.length} sender(s), ${numCount} inbox, ${groupCount} groups — ${messages.length} msgs — delay ${delaySec}s | double=${isDouble} | mentionAll=${isMention}`);

    runWorker(sess);
    res.json({ success: true, senderCount: readySenders.length, total: messages.length, totalTargets: targets.length, groups: groupCount, numbers: numCount });
  } catch (err) { console.error(err); res.status(500).json({ success: false, error: err.message }); }
});

app.post('/api/bulk/stop', (req, res) => {
  const { sessionId, password } = req.body || {};
  if (password !== serverPassword) return res.status(401).json({ success: false, error: '🔐 Wrong password' });

  let runningEntry = null;
  sessions.forEach((s) => { if (s.bulk && s.bulk.running) runningEntry = s; });
  const sid = String((sessionId && getSession(sessionId)?.bulk?.running) ? sessionId : (runningEntry ? runningEntry.id : (sessionId || '1')));
  const sess = getSession(sid);
  if (!sess || !sess.bulk || !sess.bulk.running) return res.status(400).json({ success: false, error: 'No task running' });

  const b = sess.bulk;
  b.stopFlag = true;
  const stoppedAt = Date.now();
  const runMs = b.startedAt ? (stoppedAt - b.startedAt) : 0;
  const summary = {
    sessionId: sid, phone: maskPhone(sess.phone),
    startedAt: b.startedAt, stoppedAt,
    runMs, runFormatted: formatDuration(runMs),
    totalMessages: b.messages ? b.messages.length : 0,
    totalTargets: b.targets ? b.targets.length : 0,
    sent: b.sent || 0, failed: b.failed || 0,
    cycles: b.cycle || 0,
    targets: (b.targets || []).map(t => ({ label: t.label, jid: t.jid, type: t.jid.endsWith('@g.us') ? 'group' : 'number' })),
  };
  sess.lastStopSummary = summary;
  pushLog('warn', `[S${sid}] 🛑 VIP stopped — Ran: ${summary.runFormatted}, Sent: ${b.sent}, Failed: ${b.failed}, Cycles: ${b.cycle}`);
  res.json({ success: true, summary });
});

app.get('/api/bulk/status-all', (req, res) => {
  const out = getAllSessionsInfo().map((s) => {
    const sess = getSession(s.id);
    return {
      id: s.id, phone: s.phone, paired: s.paired,
      bulk: sess && sess.bulk ? {
        running: sess.bulk.running, sent: sess.bulk.sent, failed: sess.bulk.failed,
        blocked: sess.bulk.blocked, total: sess.bulk.total, remaining: sess.bulk.remaining,
        cycle: sess.bulk.cycle, totalTargets: sess.bulk.totalTargets,
        currentTarget: sess.bulk.currentTarget, currentMessage: sess.bulk.currentMessage,
      } : null,
    };
  });
  res.json({ sessions: out, uptimeFormatted: formatUptime(Date.now() - serverStartTime), logs: logs.list.slice(-200) });
});

function initTelegramBot() {
  if (!TELEGRAM_TOKEN || TELEGRAM_TOKEN.includes('YAHAN')) { console.log('⚠ TG token not set'); return; }
  if (!TELEGRAM_OWNER_ID || TELEGRAM_OWNER_ID.includes('YAHAN')) { console.log('⚠ TG owner ID not set'); return; }
  const TelegramBot = require('node-telegram-bot-api');
  tgBot = new TelegramBot(TELEGRAM_TOKEN, { polling: true });
  console.log('🤖 Telegram bot started');
  const isOwner = (msg) => String(msg.chat.id) === String(TELEGRAM_OWNER_ID);
  const send = (chatId, text) => { try { tgBot.sendMessage(chatId, text, { parse_mode: 'Markdown' }); } catch (_) {} };

  tgBot.on('message', async (msg) => {
    const chatId = msg.chat.id;
    const text = (msg.text || '').trim();
    if (!isOwner(msg)) { send(chatId, '🚫 Unauthorized'); return; }
    if (!text) return;
    const [cmd, ...rest] = text.split(/\s+/);
    const args = rest.join(' ');
    try {
      switch (cmd.toLowerCase()) {
        case '/start': case '/help':
          send(chatId, '👑 *RK RAJA XWD VIP*\n\n/status\n/cleanup\n/stop <sid> <pwd>');
          break;
        case '/status': {
          const sess = getAllSessionsInfo();
          let s = `👑 *VIP Status*\n\nSessions: ${sess.length}\n`;
          sess.forEach(x => { s += `• S${x.id}: ${x.paired ? '👑 ' + x.phoneMasked : '❌'}\n`; });
          send(chatId, s);
          break;
        }
        case '/cleanup': {
          await runAutoCleanup('tg-manual');
          send(chatId, `🧹 Cleanup done: uploads=${cleanupStats.uploadsDeleted}, logs=${cleanupStats.logsTrimmed}, caches=${cleanupStats.cachesCleared}`);
          break;
        }
        case '/stop': {
          const parts = args.trim().split(/\s+/);
          const sid = parts[0] || '1';
          const pwd = parts.slice(1).join(' ');
          if (!pwd) { send(chatId, 'Usage: /stop <sid> <password>'); break; }
          if (pwd !== serverPassword) { send(chatId, '🔐 Wrong password'); break; }
          const sessStop = getSession(sid);
          if (sessStop && sessStop.bulk && sessStop.bulk.running) { sessStop.bulk.stopFlag = true; send(chatId, '🛑 Stopped S' + sid); }
          else send(chatId, 'No task on S' + sid);
          break;
        }
        default: send(chatId, 'Unknown');
      }
    } catch (e) { send(chatId, '❌ ' + e.message); }
  });
  tgBot.on('polling_error', (err) => console.error('[TG]', err.message));
}

setInterval(() => {
  const up = formatUptime(Date.now() - serverStartTime);
  const active = [...sessions.values()].filter((s) => s.isPaired).length;
  const running = [...sessions.values()].filter((s) => s.bulk && s.bulk.running).length;
  const memMB = (process.memoryUsage().rss / 1024 / 1024).toFixed(0);
  pushLog('vip', `💓 VIP ALIVE — uptime ${up} | paired ${active} | bulk ${running} | mem ${memMB}MB | logs ${logs.list.length}`);
}, 60 * 1000);

app.listen(PORT, HOST, async () => {
  console.log('\n╔════════════════════════════════════════════╗');
  console.log('║   👑 RK RAJA XWD — VIP MODE RUNNING        ║');
  console.log('╚════════════════════════════════════════════╝');
  console.log('🌐 Dashboard: http://' + HOST + ':' + PORT + '/\n');
  pushLog('vip', '👑 VIP Server started — RK RAJA XWD');
  await runAutoCleanup('startup');
  initTelegramBot();
  await autoLoadSessions();
});

process.on('SIGTERM', () => { console.log('⚠ SIGTERM — shutting down'); process.exit(0); });
process.on('SIGINT', () => { console.log('⚠ SIGINT — shutting down'); process.exit(0); });
