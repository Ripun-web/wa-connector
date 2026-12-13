'use strict'; 

/**
 * WX-APX WhatsApp API v7
 * - Express 5 API + static dashboard from /public
 * - Baileys WhatsApp session (QR + phone-number pairing)
 * - Text, media (image/video/audio/voice/document/sticker), location sending
 * - Live events (SSE), message history, media download
 * - OTP service, full reset controls, signed sessions with "log out everywhere"
 */

const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');
const pino = require('pino');
const qrcode = require('qrcode');
const baileys = require('@whiskeysockets/baileys');
const pkg = require('./package.json');

const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  Browsers,
  jidNormalizedUser,
  delay,
  downloadMediaMessage,
  normalizeMessageContent,
  getContentType,
  fetchLatestBaileysVersion
} = baileys;

/* ------------------------------------------------------------------ */
/* Config                                                              */
/* ------------------------------------------------------------------ */
const env = (k, d) => (process.env[k] === undefined || process.env[k] === '' ? d : process.env[k]);
const num = (k, d) => { const v = Number(env(k, NaN)); return Number.isFinite(v) ? v : d; };
const flag = (k, d) => { const v = String(env(k, d)).toLowerCase(); return !['0', 'false', 'no', 'off'].includes(v); };

const PORT = num('PORT', 3000);
const HOST = env('HOST', '0.0.0.0');
const AUTH_DIR = env('AUTH_DIR', path.join(__dirname, 'auth'));
const DATA_DIR = env('DATA_DIR', path.join(__dirname, 'data'));
const DEFAULT_COUNTRY = String(env('DEFAULT_COUNTRY', 'IN')).toUpperCase();
const SEND_DELAY_MS = num('SEND_DELAY_MS', 2000);
const TYPING_SIMULATION = flag('TYPING_SIMULATION', 'true');
const MAX_MEDIA_MB = num('MAX_MEDIA_MB', 50);
const MAX_MEDIA_BYTES = Math.floor(MAX_MEDIA_MB * 1024 * 1024);
const MAX_TEXT_LENGTH = num('MAX_TEXT_LENGTH', 4096);
const HISTORY_LIMIT = Math.max(100, num('HISTORY_LIMIT', 2000));
const RAW_CACHE_LIMIT = 400;
const OTP_LENGTH = 6;
const OTP_TTL_MS = num('OTP_TTL_MS', 5 * 60 * 1000);
const OTP_COOLDOWN_MS = num('OTP_COOLDOWN_MS', 60 * 1000);
const OTP_MAX_PER_HOUR = num('OTP_MAX_PER_HOUR', 5);
const OTP_MAX_VERIFY_ATTEMPTS = num('OTP_MAX_VERIFY_ATTEMPTS', 5);
const OTP_TEMPLATE = env('OTP_TEMPLATE', 'Your verification code is {code}. It expires in {minutes} minutes. Do not share this code.');
const CONNECTOR_API_KEY = String(env('CONNECTOR_API_KEY', ''));
const ADMIN_PASSWORD = String(env('ADMIN_PASSWORD', ''));
const SESSION_TTL_MS = num('SESSION_TTL_MS', 12 * 60 * 60 * 1000);
const COOKIE_SECURE = String(env('COOKIE_SECURE', 'auto')).toLowerCase();
const BROWSER_NAME = env('WA_BROWSER_NAME', 'Chrome');
const SESSION_SECRET_GIVEN = !!env('SESSION_SECRET', '');
const SESSION_SECRET = String(env('SESSION_SECRET', crypto.randomBytes(32).toString('hex')));

fs.mkdirSync(AUTH_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });

const logger = pino({ level: env('LOG_LEVEL', 'info') });

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, value) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}
function sha256(v) { return crypto.createHash('sha256').update(String(v)).digest(); }
function safeEqual(a, b) { return crypto.timingSafeEqual(sha256(a), sha256(b)); }
function truthy(v) { return v === true || ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase()); }
function toNumber(v) {
  if (v && typeof v === 'object' && typeof v.toNumber === 'function') return v.toNumber();
  return Number(v) || 0;
}

/* ------------------------------------------------------------------ */
/* Security state (session epoch lets us "log out everywhere")         */
/* ------------------------------------------------------------------ */
const SEC_FILE = path.join(DATA_DIR, 'security.json');
const security = readJson(SEC_FILE, { epoch: 1 });
function bumpEpoch() {
  security.epoch = (Number(security.epoch) || 1) + 1;
  try { writeJson(SEC_FILE, security); } catch (e) { logger.warn({ err: e.message }, 'Could not persist session epoch'); }
}

function readCookie(req, name) {
  const raw = String(req.headers.cookie || '');
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > -1 && part.slice(0, i).trim() === name) {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return ''; }
    }
  }
  return '';
}
function signSession(payload) { return crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('hex'); }
function makeSessionToken() {
  const payload = [Date.now(), crypto.randomBytes(18).toString('hex'), security.epoch].join('.');
  return payload + '.' + signSession(payload);
}
function validSession(req) {
  const parts = readCookie(req, 'rbwa_session').split('.');
  if (parts.length !== 4 || !/^\d+$/.test(parts[0]) || !/^\d+$/.test(parts[2])) return false;
  const issued = Number(parts[0]);
  if (Date.now() - issued > SESSION_TTL_MS || issued > Date.now() + 60000) return false;
  if (Number(parts[2]) !== Number(security.epoch)) return false;
  return safeEqual(parts[3], signSession(parts.slice(0, 3).join('.')));
}
function validApiKey(req) {
  if (!CONNECTOR_API_KEY) return false;
  const bearer = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const supplied = String(req.get('x-api-key') || bearer || '');
  return !!supplied && safeEqual(supplied, CONNECTOR_API_KEY);
}
function cookieOptions(req) {
  const secure = COOKIE_SECURE === 'auto' ? !!req.secure : COOKIE_SECURE === 'true';
  return { httpOnly: true, secure, sameSite: 'strict', path: '/' };
}

/* ------------------------------------------------------------------ */
/* WhatsApp runtime state                                              */
/* ------------------------------------------------------------------ */
let sock = null;
let connectPromise = null;
let connectionState = 'initializing';
let manualDisconnect = false;
let reconnectTimer = null;
let reconnectAttempts = 0;
let lastSendAt = 0;
let lastPairingCodeAt = 0;
let qrText = null;
let qrPng = null;
let qrDataUrl = null;
let qrExpiresAt = 0;
let me = null;
let waVersion = null;
const startedAt = Date.now();
const stats = { sent: 0, received: 0, failed: 0, otpSent: 0, otpVerified: 0 };

/* ------------------------------------------------------------------ */
/* Live events (Server-Sent Events)                                    */
/* ------------------------------------------------------------------ */
const sseClients = new Set();
function emit(event, data) {
  if (!sseClients.size) return;
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of sseClients) { try { c.res.write(payload); } catch { /* closed */ } }
}
function closeAllStreams() {
  for (const c of sseClients) { try { c.res.end(); } catch { /* closed */ } }
  sseClients.clear();
}

/* ------------------------------------------------------------------ */
/* Messages store (ring buffer + raw cache for quoting / downloads)    */
/* ------------------------------------------------------------------ */
const MSG_FILE = path.join(DATA_DIR, 'messages.json');
const messages = new Map();
const rawCache = new Map();
const redactTexts = new Set(); // OTP texts being sent right now; never stored in history
let persistTimer = null;
for (const rec of readJson(MSG_FILE, [])) if (rec && rec.id) messages.set(rec.id, rec);

function persistMessagesSoon() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(flushMessages, 1500);
  persistTimer.unref?.();
}
function flushMessages() {
  try { writeJson(MSG_FILE, [...messages.values()]); } catch (e) { logger.warn({ err: e.message }, 'Could not persist messages'); }
}
const STATUS_RANK = { failed: 0, queued: 1, sent: 2, delivered: 3, read: 4 };
function recordMessage(rec, { silent = false } = {}) {
  const prev = messages.get(rec.id);
  let merged = rec;
  if (prev) {
    const keepPrev = prev.status && (STATUS_RANK[prev.status] ?? 0) > (STATUS_RANK[rec.status] ?? 0);
    merged = { ...prev, ...rec, status: keepPrev ? prev.status : (rec.status || prev.status) };
    if (prev.redacted) merged.text = prev.text;
  }
  messages.delete(rec.id);
  messages.set(rec.id, merged);
  while (messages.size > HISTORY_LIMIT) messages.delete(messages.keys().next().value);
  persistMessagesSoon();
  if (!silent) emit('message', merged);
  return merged;
}
function cacheRaw(m) {
  const id = m?.key?.id;
  if (!id) return;
  rawCache.delete(id);
  rawCache.set(id, m);
  while (rawCache.size > RAW_CACHE_LIMIT) rawCache.delete(rawCache.keys().next().value);
}
function summarize(m) {
  const key = m?.key || {};
  if (!key.id || !key.remoteJid || key.remoteJid === 'status@broadcast') return null;
  let content = m.message;
  try { content = normalizeMessageContent ? normalizeMessageContent(m.message) : m.message; } catch { /* keep raw */ }
  if (!content) return null;
  const type = getContentType ? getContentType(content) : Object.keys(content)[0];
  const node = content[type] || {};
  const rec = {
    id: key.id,
    jid: key.remoteJid,
    fromMe: !!key.fromMe,
    name: m.pushName || '',
    participant: key.participant || '',
    ts: toNumber(m.messageTimestamp) || Math.floor(Date.now() / 1000),
    kind: 'other',
    text: ''
  };
  switch (type) {
    case 'conversation': rec.kind = 'text'; rec.text = content.conversation || ''; break;
    case 'extendedTextMessage': rec.kind = 'text'; rec.text = node.text || ''; break;
    case 'imageMessage': rec.kind = 'image'; rec.text = node.caption || ''; rec.mime = node.mimetype; rec.size = toNumber(node.fileLength); break;
    case 'videoMessage': rec.kind = node.gifPlayback ? 'gif' : 'video'; rec.text = node.caption || ''; rec.mime = node.mimetype; rec.size = toNumber(node.fileLength); break;
    case 'audioMessage': rec.kind = node.ptt ? 'voice' : 'audio'; rec.mime = node.mimetype; rec.size = toNumber(node.fileLength); break;
    case 'documentMessage': rec.kind = 'document'; rec.text = node.caption || ''; rec.mime = node.mimetype; rec.fileName = node.fileName || ''; rec.size = toNumber(node.fileLength); break;
    case 'stickerMessage': rec.kind = 'sticker'; rec.mime = node.mimetype; rec.size = toNumber(node.fileLength); break;
    case 'locationMessage': rec.kind = 'location'; rec.lat = node.degreesLatitude; rec.lng = node.degreesLongitude; rec.text = node.name || ''; break;
    case 'contactMessage': rec.kind = 'contact'; rec.text = node.displayName || ''; break;
    case 'reactionMessage': case 'protocolMessage': case 'senderKeyDistributionMessage': case 'messageContextInfo': return null;
    default: rec.text = '[' + String(type || 'message').replace(/Message$/, '') + ']';
  }
  if (rec.fromMe) rec.status = 'sent';
  return rec;
}

/* ------------------------------------------------------------------ */
/* Phone / JID helpers                                                 */
/* ------------------------------------------------------------------ */
function normalizePhone(value) {
  let n = String(value || '').replace(/\D/g, '');
  if (n.length === 10 && DEFAULT_COUNTRY === 'IN') n = '91' + n;
  return n;
}
function resolveTarget(input) {
  const raw = String(input || '').trim();
  if (/@(g\.us|s\.whatsapp\.net|lid)$/.test(raw)) return raw;
  const phone = normalizePhone(raw);
  if (phone.length < 8 || phone.length > 15) throw new HttpError(400, 'Enter a valid phone number with country code (digits only).');
  return jidNormalizedUser(`${phone}@s.whatsapp.net`);
}
function jidUser(jid) { return String(jid || '').split('@')[0].split(':')[0]; }

/* ------------------------------------------------------------------ */
/* QR handling (kept in memory, no temp files)                         */
/* ------------------------------------------------------------------ */
async function setQR(value) {
  qrText = value;
  qrExpiresAt = Date.now() + 5 * 60 * 1000;
  try {
    qrPng = await qrcode.toBuffer(value, { width: 600, margin: 2 });
    qrDataUrl = await qrcode.toDataURL(value, { width: 420, margin: 2 });
  } catch (e) { logger.warn({ err: e.message }, 'QR generation failed'); }
  emit('qr', { dataUrl: qrDataUrl, expiresAt: qrExpiresAt });
  emitStatus();
}
function clearQR() {
  qrText = qrPng = qrDataUrl = null;
  qrExpiresAt = 0;
}
const qrReady = () => !!qrText && qrExpiresAt > Date.now();

/* ------------------------------------------------------------------ */
/* Status snapshot                                                     */
/* ------------------------------------------------------------------ */
let queued = 0;
function statusSnapshot() {
  return {
    success: true,
    connected: connectionState === 'connected',
    connecting: connectionState === 'connecting',
    state: connectionState,
    qrAvailable: qrReady(),
    qrExpiresAt: qrExpiresAt || null,
    reconnectAttempts,
    me,
    uptime: process.uptime(),
    version: pkg.version,
    node: process.version,
    memoryMb: Math.round(process.memoryUsage().rss / 1048576),
    stats: { ...stats, queue: queued, history: messages.size },
    limits: { maxMediaMb: MAX_MEDIA_MB, maxTextLength: MAX_TEXT_LENGTH, sendDelayMs: SEND_DELAY_MS },
    otp: { ttlMs: OTP_TTL_MS, cooldownMs: OTP_COOLDOWN_MS, maxPerHour: OTP_MAX_PER_HOUR }
  };
}
function emitStatus() { emit('status', statusSnapshot()); }
setInterval(() => { if (sseClients.size) emitStatus(); }, 5000).unref();
setInterval(() => emit('ping', { t: Date.now() }), 25000).unref();

/* ------------------------------------------------------------------ */
/* WhatsApp connection                                                 */
/* ------------------------------------------------------------------ */
function wipeAuth() {
  try { fs.rmSync(AUTH_DIR, { recursive: true, force: true }); } catch (e) { logger.error({ err: e.message }, 'Could not clear auth files'); throw e; }
  fs.mkdirSync(AUTH_DIR, { recursive: true });
}
async function latestVersion() {
  if (waVersion) return waVersion;
  if (typeof fetchLatestBaileysVersion !== 'function') return undefined;
  try {
    const r = await Promise.race([fetchLatestBaileysVersion(), delay(4000).then(() => null)]);
    if (r && Array.isArray(r.version)) { waVersion = r.version; return waVersion; }
  } catch { /* use bundled version */ }
  return undefined;
}
function scheduleReconnect(wait) {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => connect().catch(e => logger.error({ err: e.message }, 'Reconnect failed')), wait);
}

async function connect() {
  if (connectionState === 'connected' && sock) return { alreadyConnected: true };
  if (sock && connectionState === 'connecting') return { alreadyConnecting: true };
  if (connectPromise) return connectPromise;

  manualDisconnect = false;
  clearTimeout(reconnectTimer);
  connectionState = 'connecting';
  emitStatus();

  connectPromise = (async () => {
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const version = await latestVersion();
    const newSock = makeWASocket({
      auth: state,
      ...(version ? { version } : {}),
      logger: pino({ level: 'silent' }),
      browser: Browsers.ubuntu(BROWSER_NAME),
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
      syncFullHistory: false,
      getMessage: async key => rawCache.get(key?.id)?.message
    });
    sock = newSock;
    newSock.ev.on('creds.update', saveCreds);

    newSock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
      if (qr) await setQR(qr);
      if (connection === 'connecting') { connectionState = 'connecting'; emitStatus(); }
      if (connection === 'open') {
        connectionState = 'connected';
        reconnectAttempts = 0;
        clearQR();
        const id = newSock.user?.id || '';
        me = { id, number: jidUser(id), name: newSock.user?.name || '' };
        logger.info({ number: me.number }, 'WhatsApp connected');
        emitStatus();
      }
      if (connection === 'close') {
        if (sock && sock !== newSock) return; // stale socket
        const code = lastDisconnect?.error?.output?.statusCode;
        sock = null;
        me = null;
        clearQR();
        if (manualDisconnect) {
          connectionState = 'disconnected';
        } else if (code === DisconnectReason.loggedOut) {
          connectionState = 'loggedOut';
          logger.warn('Logged out from phone; clearing session and preparing a fresh QR');
          try { wipeAuth(); } catch { /* logged above */ }
          scheduleReconnect(1500);
        } else {
          connectionState = 'disconnected';
          reconnectAttempts++;
          scheduleReconnect(Math.min(30000, 1000 * reconnectAttempts));
        }
        emitStatus();
      }
    });

    newSock.ev.on('messages.upsert', ({ messages: list, type }) => {
      for (const m of list || []) {
        const rec = summarize(m);
        if (!rec) continue;
        const live = type === 'notify';
        if (rec.fromMe && rec.text && redactTexts.has(rec.text)) {
          rec.text = 'Verification code sent';
          rec.redacted = true;
        } else {
          cacheRaw(m);
        }
        if (!rec.fromMe && live) stats.received++;
        recordMessage(rec, { silent: !live && rec.ts < Math.floor(Date.now() / 1000) - 300 });
      }
    });
    newSock.ev.on('messages.update', updates => {
      for (const u of updates || []) {
        const id = u?.key?.id;
        const status = u?.update?.status;
        const rec = id && messages.get(id);
        if (!rec || !rec.fromMe || status == null) continue;
        const map = { 0: 'failed', 1: 'queued', 2: 'sent', 3: 'delivered', 4: 'read', 5: 'read' };
        const next = map[status];
        if (next && next !== rec.status) { rec.status = next; persistMessagesSoon(); emit('ack', { id, status: next }); }
      }
    });
    return { started: true };
  })().catch(error => {
    connectionState = 'disconnected';
    sock = null;
    emitStatus();
    throw error;
  }).finally(() => { connectPromise = null; });

  return connectPromise;
}

async function resetWhatsApp({ reconnect = true } = {}) {
  manualDisconnect = true;
  clearTimeout(reconnectTimer);
  const current = sock;
  sock = null;
  me = null;
  connectionState = 'disconnecting';
  emitStatus();
  try { if (current) await Promise.race([current.logout(), delay(8000)]); } catch (e) { logger.warn({ err: e.message }, 'WhatsApp logout returned an error'); }
  try { current?.end?.(undefined); } catch { /* already closed */ }
  try { wipeAuth(); } catch {
    connectionState = 'disconnected';
    emitStatus();
    throw new HttpError(500, 'Logged out, but the saved session files could not be cleared. Check storage permissions.');
  }
  clearQR();
  reconnectAttempts = 0;
  connectionState = 'disconnected';
  emitStatus();
  if (reconnect) {
    setTimeout(() => {
      if (sock || connectionState === 'connecting') return;
      try { wipeAuth(); } catch { /* already reported */ } // drop any credential write that raced the first wipe
      connect().catch(e => logger.error({ err: e.message }, 'Reconnect after reset failed'));
    }, 1000);
  }
}

/* ------------------------------------------------------------------ */
/* Send queue (serialised, rate-limited)                               */
/* ------------------------------------------------------------------ */
let queueChain = Promise.resolve();
function enqueue(task) {
  queued++;
  emitStatus();
  const run = queueChain.then(async () => {
    const wait = SEND_DELAY_MS - (Date.now() - lastSendAt);
    if (wait > 0) await delay(wait);
    try { return await task(); } finally { lastSendAt = Date.now(); }
  });
  queueChain = run.catch(() => {});
  return run.finally(() => { queued--; emitStatus(); });
}
function requireConnected() {
  if (!sock || connectionState !== 'connected') {
    throw new HttpError(409, 'WhatsApp is not connected. Open Connect and link your device first.');
  }
}

async function deliver(jid, content, meta = {}) {
  requireConnected();
  const options = {};
  if (meta.quotedId && rawCache.has(meta.quotedId)) options.quoted = rawCache.get(meta.quotedId);
  let result;
  const redact = meta.redactText;
  if (redact) redactTexts.add(redact);
  try {
    result = await enqueue(async () => {
      requireConnected();
      if (TYPING_SIMULATION) {
        try {
          await sock.presenceSubscribe(jid);
          await sock.sendPresenceUpdate(meta.ptt ? 'recording' : 'composing', jid);
          await delay(300 + Math.floor(Math.random() * 500));
          await sock.sendPresenceUpdate('paused', jid);
        } catch { /* presence is best effort */ }
      }
      return sock.sendMessage(jid, content, options);
    });
  } catch (e) {
    stats.failed++;
    if (e instanceof HttpError) throw e;
    logger.warn({ err: e.message }, 'Send failed');
    throw new HttpError(502, 'WhatsApp could not send this message: ' + e.message);
  } finally {
    if (redact) setTimeout(() => redactTexts.delete(redact), 15000).unref();
  }
  stats.sent++;
  const id = result?.key?.id || crypto.randomUUID();
  if (result?.key?.id && !redact) cacheRaw(result);
  const rec = recordMessage({
    id,
    jid,
    fromMe: true,
    name: '',
    ts: Math.floor(Date.now() / 1000),
    kind: meta.kind || 'text',
    text: meta.text || '',
    mime: meta.mime,
    fileName: meta.fileName,
    size: meta.size,
    lat: meta.lat,
    lng: meta.lng,
    status: 'sent'
  });
  return rec;
}

/* ------------------------------------------------------------------ */
/* Media helpers                                                       */
/* ------------------------------------------------------------------ */
const EXT_MIME = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  mp4: 'video/mp4', mov: 'video/quicktime', '3gp': 'video/3gpp', mkv: 'video/x-matroska', webm: 'video/webm',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav',
  pdf: 'application/pdf', txt: 'text/plain', csv: 'text/csv', json: 'application/json', zip: 'application/zip',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
};
function cleanMime(value) { return String(value || '').split(';')[0].trim().toLowerCase(); }
function guessMime(fileName) {
  const ext = String(fileName || '').split('.').pop().toLowerCase();
  return EXT_MIME[ext] || 'application/octet-stream';
}
function safeFileName(name) {
  const n = String(name || '').replace(/[\\/\u0000-\u001f]/g, '_').trim().slice(0, 180);
  return n || '';
}
function decodeHeaderValue(v) { try { return decodeURIComponent(String(v || '')); } catch { return String(v || ''); } }

function detectKind(mime, requested) {
  const r = String(requested || '').toLowerCase();
  if (['image', 'video', 'audio', 'document', 'sticker'].includes(r)) return r;
  if (/^image\/(jpeg|png|gif|webp)$/.test(mime)) return 'image';
  if (/^video\/(mp4|quicktime|3gpp)$/.test(mime)) return 'video';
  if (/^audio\//.test(mime)) return 'audio';
  return 'document';
}
function buildMedia({ buffer, mimetype, fileName, caption, kind, ptt, gif, viewOnce }) {
  const k = detectKind(mimetype, kind);
  const cap = caption ? String(caption).slice(0, MAX_TEXT_LENGTH) : undefined;
  let content;
  if (k === 'image') content = { image: buffer, mimetype, caption: cap };
  else if (k === 'video') content = { video: buffer, mimetype, caption: cap, gifPlayback: !!gif };
  else if (k === 'audio') {
    const isOgg = /ogg|opus/.test(mimetype);
    content = { audio: buffer, ptt: !!ptt, mimetype: ptt && isOgg ? 'audio/ogg; codecs=opus' : mimetype };
  } else if (k === 'sticker') {
    if (mimetype !== 'image/webp') throw new HttpError(400, 'Stickers must be WebP images.');
    content = { sticker: buffer };
  } else content = { document: buffer, mimetype, fileName: fileName || 'file', caption: cap };
  if (viewOnce && (k === 'image' || k === 'video')) content.viewOnce = true;
  const outKind = k === 'audio' && ptt ? 'voice' : (k === 'video' && gif ? 'gif' : k);
  return { content, kind: outKind };
}

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  if (net.isIPv6(ip)) {
    const l = ip.toLowerCase();
    if (l === '::1' || l === '::' || l.startsWith('fc') || l.startsWith('fd') || l.startsWith('fe80')) return true;
    const m = l.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    return m ? isPrivateIp(m[1]) : false;
  }
  return true;
}
async function assertPublicHost(url) {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) { if (isPrivateIp(host)) throw new HttpError(400, 'That address is private and cannot be fetched.'); return; }
  let addrs;
  try { addrs = await dns.lookup(host, { all: true }); } catch { throw new HttpError(400, 'Could not resolve the media link host.'); }
  if (!addrs.length || addrs.some(a => isPrivateIp(a.address))) throw new HttpError(400, 'That address is private and cannot be fetched.');
}
async function fetchRemote(raw) {
  let url;
  try { url = new URL(String(raw)); } catch { throw new HttpError(400, 'Enter a valid media link.'); }
  for (let hop = 0; hop < 4; hop++) {
    if (!/^https?:$/.test(url.protocol)) throw new HttpError(400, 'Media links must start with http:// or https://');
    await assertPublicHost(url);
    let r;
    try { r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(25000), headers: { 'user-agent': 'RB-WA-Connector/' + pkg.version } }); }
    catch (e) { throw new HttpError(400, 'Could not download the media link: ' + (e.name === 'TimeoutError' ? 'timed out' : e.message)); }
    if ([301, 302, 303, 307, 308].includes(r.status)) {
      const loc = r.headers.get('location');
      if (!loc) throw new HttpError(400, 'The media link redirected without a destination.');
      url = new URL(loc, url);
      continue;
    }
    if (!r.ok) throw new HttpError(400, 'The media link returned HTTP ' + r.status + '.');
    if (Number(r.headers.get('content-length') || 0) > MAX_MEDIA_BYTES) throw new HttpError(413, `Media is larger than the ${MAX_MEDIA_MB} MB limit.`);
    const chunks = [];
    let total = 0;
    for await (const chunk of r.body) {
      total += chunk.length;
      if (total > MAX_MEDIA_BYTES) throw new HttpError(413, `Media is larger than the ${MAX_MEDIA_MB} MB limit.`);
      chunks.push(chunk);
    }
    const fileName = safeFileName(decodeURIComponent(url.pathname.split('/').pop() || ''));
    return { buffer: Buffer.concat(chunks), mime: cleanMime(r.headers.get('content-type')), fileName };
  }
  throw new HttpError(400, 'The media link redirected too many times.');
}

/* ------------------------------------------------------------------ */
/* App + middleware                                                    */
/* ------------------------------------------------------------------ */
const app = express();
app.disable('x-powered-by');
const trust = String(env('TRUST_PROXY', '1'));
app.set('trust proxy', /^\d+$/.test(trust) ? Number(trust) : trust === 'true');

app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
  });
  next();
});

const jsonParser = express.json({ limit: env('JSON_LIMIT', '1mb') });
app.use((req, res, next) => (req.path === '/send-media' || req.path === '/send-csv' ? next() : jsonParser(req, res, next)));
app.use(express.urlencoded({ extended: false, limit: '100kb' }));

app.get('/', (req, res) => {
  res.set('Cache-Control', 'no-cache').sendFile(path.join(__dirname, 'index.html'));
});

const wrap = fn => (req, res) => Promise.resolve(fn(req, res)).catch(e => {
  const status = e.status || 500;
  if (status >= 500) logger.error({ err: e.message, path: req.path }, 'Request failed');
  if (!res.headersSent) res.status(status).json({ success: false, ...(e.verified === false ? { verified: false } : {}), error: status >= 500 && !(e instanceof HttpError) ? 'Unexpected server error.' : e.message });
});

/* ---- Auth routes ---------------------------------------------------- */
const loginAttempts = new Map();
setInterval(() => { const now = Date.now(); for (const [ip, s] of loginAttempts) if (s.resetAt <= now) loginAttempts.delete(ip); }, 60000).unref();

app.post('/login', (req, res) => {
  if (!ADMIN_PASSWORD) return res.status(503).json({ success: false, error: 'Dashboard password is not configured. Set ADMIN_PASSWORD in the server environment.' });
  const ip = String(req.ip || req.socket.remoteAddress || 'unknown');
  const now = Date.now();
  const state = loginAttempts.get(ip) || { count: 0, resetAt: now + 15 * 60 * 1000, blockedUntil: 0 };
  if (state.resetAt <= now) { state.count = 0; state.resetAt = now + 15 * 60 * 1000; state.blockedUntil = 0; }
  if (state.blockedUntil > now) return res.status(429).json({ success: false, error: 'Too many login attempts. Try again in a few minutes.' });
  if (!safeEqual(String(req.body?.password || ''), ADMIN_PASSWORD)) {
    state.count++;
    if (state.count >= 8) state.blockedUntil = now + 15 * 60 * 1000;
    loginAttempts.set(ip, state);
    return res.status(401).json({ success: false, error: 'Incorrect password.' });
  }
  loginAttempts.delete(ip);
  res.cookie('rbwa_session', makeSessionToken(), { ...cookieOptions(req), maxAge: SESSION_TTL_MS });
  res.json({ success: true, authenticated: true, expiresIn: SESSION_TTL_MS / 1000 });
});
app.post('/logout', (req, res) => {
  res.clearCookie('rbwa_session', cookieOptions(req));
  res.json({ success: true });
});
app.get('/auth/status', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, authenticated: validSession(req), passwordConfigured: !!ADMIN_PASSWORD });
});
app.get('/health', (req, res) => res.json({ success: true, service: 'rb-wa-connector', version: pkg.version, connected: connectionState === 'connected', state: connectionState, uptime: process.uptime() }));

/* ---- Auth gate ------------------------------------------------------- */
app.use((req, res, next) => {
  const session = validSession(req);
  if (session) {
    // CSRF defence in depth: state-changing requests must come from this origin.
    const origin = req.get('origin');
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && origin) {
      let host = '';
      try { host = new URL(origin).host; } catch { /* invalid */ }
      if (host !== req.get('host')) return res.status(403).json({ success: false, error: 'Cross-origin request blocked.' });
    }
    return next();
  }
  const browserRequest = !!req.get('origin') || !!req.get('sec-fetch-site');
  if (!browserRequest && validApiKey(req)) return next();
  return res.status(401).json({ success: false, error: 'Login required.' });
});

/* ---- Info / status --------------------------------------------------- */
app.get('/api', (req, res) => res.json({
  name: 'WX-APX WhatsApp API',
  version: pkg.version,
  auth: CONNECTOR_API_KEY ? 'Session cookie or X-API-Key' : 'Session cookie (API key disabled)',
  endpoints: ['GET /status', 'GET /events', 'GET /messages', 'GET /messages/:id/media', 'POST /connect', 'POST /pair-phone', 'POST /send-message', 'POST /send-media', 'POST /send-location', 'POST /check-number', 'POST /send-otp', 'POST /verify-otp', 'POST /reset/whatsapp', 'POST /reset/messages', 'POST /reset/otp', 'POST /logout-all', 'POST /reset/all'],
  note: 'Use only for legitimate, consented messaging.'
}));
app.get('/status', (req, res) => { res.set('Cache-Control', 'no-store'); res.json(statusSnapshot()); });
app.get('/qr', (req, res) => {
  if (!qrReady()) return res.status(404).json({ success: false, error: 'QR not available' });
  res.type('text/plain').send(qrText);
});
app.get('/qr.png', (req, res) => {
  if (!qrReady() || !qrPng) return res.status(404).json({ success: false, error: 'QR not available' });
  res.set('Cache-Control', 'no-store').type('image/png').send(qrPng);
});
app.get('/events', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  res.write('retry: 3000\n\n');
  const client = { res };
  sseClients.add(client);
  res.write(`event: status\ndata: ${JSON.stringify(statusSnapshot())}\n\n`);
  if (qrReady() && qrDataUrl) res.write(`event: qr\ndata: ${JSON.stringify({ dataUrl: qrDataUrl, expiresAt: qrExpiresAt })}\n\n`);
  req.on('close', () => sseClients.delete(client));
});

/* ---- Connection ------------------------------------------------------ */
app.post('/connect', wrap(async (req, res) => {
  const result = await connect();
  if (result.alreadyConnected) return res.json({ success: true, alreadyConnected: true, connected: true, message: 'WhatsApp is already connected. No QR scan is needed.' });
  if (result.alreadyConnecting) return res.json({ success: true, connecting: true, message: 'Connection is already starting. The QR code will appear shortly.' });
  res.json({ success: true, connecting: true, message: 'Connection started. Scan the QR code if this account is not linked yet.' });
}));

app.post('/pair-phone', wrap(async (req, res) => {
  const phone = String(req.body?.phone || '').replace(/\D/g, '');
  if (!/^\d{10,15}$/.test(phone)) throw new HttpError(400, 'Enter a valid phone number with country code, digits only (example: 919876543210).');
  if (connectionState === 'connected') throw new HttpError(409, 'WhatsApp is already connected. Unlink the current session before pairing another number.');
  if (Date.now() - lastPairingCodeAt < 60000) throw new HttpError(429, 'Please wait 60 seconds before requesting another pairing code.');
  await connect();
  const deadline = Date.now() + 12000;
  while (!sock && Date.now() < deadline) await delay(300);
  if (!sock) throw new HttpError(503, 'WhatsApp socket is not ready yet. Wait a few seconds and try again.');
  if (typeof sock.requestPairingCode !== 'function') throw new HttpError(501, 'Phone-number pairing is not supported by the installed Baileys version.');
  await delay(1500);
  lastPairingCodeAt = Date.now();
  const code = await sock.requestPairingCode(phone);
  res.json({ success: true, code: String(code).match(/.{1,4}/g)?.join('-') || String(code), message: 'Enter this code in WhatsApp > Linked devices > Link with phone number.' });
}));

/* ---- Sending --------------------------------------------------------- */
app.post('/send-message', wrap(async (req, res) => {
  const b = req.body || {};
  const text = String(b.message ?? b.text ?? '').trim();
  if (!(b.to || b.phone)) throw new HttpError(400, 'Recipient is required.');
  if (!text) throw new HttpError(400, 'Message text is required.');
  if (text.length > MAX_TEXT_LENGTH) throw new HttpError(400, `Message is longer than ${MAX_TEXT_LENGTH} characters.`);
  const jid = resolveTarget(b.to || b.phone);
  const rec = await deliver(jid, { text }, { kind: 'text', text, quotedId: b.quotedId });
  res.json({ success: true, phone: jidUser(jid), to: jid, id: rec.id, message: rec });
}));

const bigJson = express.json({ limit: Math.ceil(MAX_MEDIA_BYTES * 1.4) + 8192 });
const rawBody = express.raw({
  limit: MAX_MEDIA_BYTES + 1024,
  type: r => {
    const ct = String(r.headers['content-type'] || '').toLowerCase();
    return !!ct && !/^(application\/json|application\/x-www-form-urlencoded|multipart\/)/.test(ct);
  }
});
app.post('/send-media', bigJson, rawBody, wrap(async (req, res) => {
  const binary = Buffer.isBuffer(req.body);
  if (!binary && /^multipart\//i.test(req.get('content-type') || '')) {
    throw new HttpError(415, 'multipart/form-data is not supported. Send the raw file as the request body (see the API tab) or JSON with base64/url.');
  }
  const q = binary ? req.query : (req.body || {});
  const to = q.to || q.phone;
  if (!to) throw new HttpError(400, 'Recipient is required.');
  const jid = resolveTarget(to);

  let buffer; let mimetype; let fileName;
  if (binary) {
    buffer = req.body;
    fileName = safeFileName(decodeHeaderValue(req.get('x-file-name') || q.fileName || q.filename));
    mimetype = cleanMime(q.mimetype) || cleanMime(req.get('content-type'));
  } else if (q.base64 || q.data) {
    let b64 = String(q.base64 || q.data);
    const m = b64.match(/^data:([^;,]+)[^,]*,/);
    if (m) { mimetype = cleanMime(m[1]); b64 = b64.slice(m[0].length); }
    buffer = Buffer.from(b64, 'base64');
    fileName = safeFileName(q.fileName || q.filename);
    mimetype = cleanMime(q.mimetype) || mimetype;
  } else if (q.url) {
    const remote = await fetchRemote(q.url);
    buffer = remote.buffer;
    fileName = safeFileName(q.fileName || q.filename) || remote.fileName;
    mimetype = cleanMime(q.mimetype) || remote.mime;
  } else {
    throw new HttpError(400, 'Provide a file (binary body), or JSON with base64 or url.');
  }
  if (!buffer || !buffer.length) throw new HttpError(400, 'The file is empty.');
  if (buffer.length > MAX_MEDIA_BYTES) throw new HttpError(413, `File is larger than the ${MAX_MEDIA_MB} MB limit.`);
  if (!mimetype || mimetype === 'application/octet-stream') mimetype = guessMime(fileName);

  const { content, kind } = buildMedia({
    buffer, mimetype, fileName, caption: q.caption, kind: q.kind,
    ptt: truthy(q.ptt), gif: truthy(q.gif), viewOnce: truthy(q.viewOnce)
  });
  const rec = await deliver(jid, content, {
    kind, text: q.caption ? String(q.caption).slice(0, MAX_TEXT_LENGTH) : '', mime: mimetype,
    fileName: fileName || undefined, size: buffer.length, quotedId: q.quotedId, ptt: truthy(q.ptt)
  });
  res.json({ success: true, phone: jidUser(jid), to: jid, id: rec.id, kind, size: buffer.length, message: rec });
}));


/* ---- Consent-based CSV messaging ------------------------------------ */
function parseCsvTable(input) {
  const text = String(input || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      if (quoted && text[i + 1] === '"') { field += '"'; i++; }
      else quoted = !quoted;
    } else if (ch === ',' && !quoted) {
      row.push(field); field = '';
    } else if ((ch === '\n' || ch === '\r') && !quoted) {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some(v => String(v).trim() !== '')) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some(v => String(v).trim() !== '')) rows.push(row);
  if (quoted) throw new HttpError(400, 'CSV contains an unclosed quoted field.');
  if (rows.length < 2) throw new HttpError(400, 'CSV must include a header and at least one recipient row.');
  const headers = rows.shift().map(v => String(v).trim().toLowerCase());
  const phoneIndex = headers.findIndex(v => ['phone', 'to', 'number', 'mobile'].includes(v));
  const messageIndex = headers.findIndex(v => ['message', 'text', 'body'].includes(v));
  const consentIndex = headers.findIndex(v => ['consent', 'opt_in', 'opt-in', 'permission'].includes(v));
  if (phoneIndex < 0) throw new HttpError(400, 'CSV needs a phone (or to/number/mobile) column.');
  if (consentIndex < 0) throw new HttpError(400, 'CSV must include a consent column. Only rows with yes/true/1 are eligible.');
  return rows.map(cells => ({
    phone: String(cells[phoneIndex] || '').trim(),
    message: messageIndex >= 0 ? String(cells[messageIndex] || '').trim() : '',
    consent: /^(yes|true|1|y)$/i.test(String(cells[consentIndex] || '').trim())
  })).filter(r => r.phone);
}

app.post('/send-csv', bigJson, wrap(async (req, res) => {
  requireConnected();
  const body = req.body || {};
  const csv = body.csv || body.csvText || '';
  const rows = parseCsvTable(csv);
  if (rows.length > 50) throw new HttpError(413, 'Maximum 50 recipients per CSV request. Split larger files into smaller batches.');
  const defaultMessage = String(body.message || '').trim().slice(0, MAX_TEXT_LENGTH);
  const mediaInput = body.media && typeof body.media === 'object' ? body.media : null;
  let mediaBuffer = null, mediaMime = '', mediaName = '';
  if (mediaInput) {
    if (mediaInput.url) {
      const remote = await fetchRemote(mediaInput.url);
      mediaBuffer = remote.buffer;
      mediaMime = cleanMime(mediaInput.mimetype) || remote.mime;
      mediaName = safeFileName(mediaInput.fileName || mediaInput.filename) || remote.fileName;
    } else if (mediaInput.base64 || mediaInput.data) {
      let encoded = String(mediaInput.base64 || mediaInput.data);
      const dataUri = encoded.match(/^data:([^;,]+)[^,]*,/);
      if (dataUri) { mediaMime = cleanMime(dataUri[1]); encoded = encoded.slice(dataUri[0].length); }
      mediaBuffer = Buffer.from(encoded, 'base64');
      mediaMime = cleanMime(mediaInput.mimetype) || mediaMime;
      mediaName = safeFileName(mediaInput.fileName || mediaInput.filename);
    } else {
      throw new HttpError(400, 'CSV media must include a url or base64 field.');
    }
    if (!mediaBuffer?.length) throw new HttpError(400, 'CSV media file is empty or invalid.');
    if (mediaBuffer.length > MAX_MEDIA_BYTES) throw new HttpError(413, 'CSV media exceeds the configured media size limit.');
    if (!mediaMime || mediaMime === 'application/octet-stream') mediaMime = guessMime(mediaName);
  }

  const results = [];
  for (const row of rows) {
    if (!row.consent) {
      results.push({ phone: row.phone, status: 'skipped', reason: 'No explicit consent' });
      continue;
    }
    const message = (row.message || defaultMessage).slice(0, MAX_TEXT_LENGTH);
    try {
      const jid = resolveTarget(row.phone);
      let rec;
      if (mediaBuffer) {
        const { content, kind } = buildMedia({
          buffer: mediaBuffer, mimetype: mediaMime, fileName: mediaName,
          caption: message, kind: mediaInput.kind
        });
        rec = await deliver(jid, content, {
          kind, text: message, mime: mediaMime, fileName: mediaName || undefined,
          size: mediaBuffer.length
        });
      } else {
        if (!message) throw new HttpError(400, 'No message provided for this recipient.');
        rec = await deliver(jid, { text: message }, { kind: 'text', text: message });
      }
      results.push({ phone: row.phone, status: 'sent', id: rec.id });
    } catch (error) {
      results.push({ phone: row.phone, status: 'failed', error: error.message });
    }
  }
  const sent = results.filter(r => r.status === 'sent').length;
  const failed = results.filter(r => r.status === 'failed').length;
  const skipped = results.filter(r => r.status === 'skipped').length;
  res.json({ success: failed === 0, total: rows.length, sent, failed, skipped, results });
}));

app.post('/send-location', wrap(async (req, res) => {
  const b = req.body || {};
  const lat = Number(b.latitude); const lng = Number(b.longitude);
  if (!(b.to || b.phone)) throw new HttpError(400, 'Recipient is required.');
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) throw new HttpError(400, 'Enter a valid latitude and longitude.');
  const jid = resolveTarget(b.to || b.phone);
  const name = String(b.name || '').slice(0, 120);
  const rec = await deliver(jid, { location: { degreesLatitude: lat, degreesLongitude: lng, name, address: String(b.address || '').slice(0, 200) } }, { kind: 'location', text: name, lat, lng });
  res.json({ success: true, to: jid, id: rec.id, message: rec });
}));

app.post('/check-number', wrap(async (req, res) => {
  requireConnected();
  const phone = normalizePhone(req.body?.phone);
  if (phone.length < 8 || phone.length > 15) throw new HttpError(400, 'Enter a valid phone number with country code.');
  const [result] = (await sock.onWhatsApp(phone)) || [];
  res.json({ success: true, phone, exists: !!result?.exists, jid: result?.jid || null });
}));

/* ---- Message history + media ---------------------------------------- */
app.get('/messages', (req, res) => {
  const limit = Math.min(1000, Math.max(1, Number(req.query.limit) || 500));
  const jid = req.query.jid ? String(req.query.jid) : '';
  let list = [...messages.values()];
  if (jid) list = list.filter(m => m.jid === jid);
  res.set('Cache-Control', 'no-store').json({ success: true, messages: list.slice(-limit) });
});
const INLINE_OK = /^(image\/(jpeg|png|gif|webp)|video\/(mp4|webm|quicktime|3gpp)|audio\/[\w.+-]+|application\/pdf)$/;
app.get('/messages/:id/media', wrap(async (req, res) => {
  const raw = rawCache.get(req.params.id);
  if (!raw) throw new HttpError(404, 'This media is no longer cached on the server. Only recent messages can be downloaded.');
  if (!sock) throw new HttpError(409, 'WhatsApp is not connected.');
  let buf;
  try { buf = await downloadMediaMessage(raw, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage }); }
  catch (e) { throw new HttpError(502, 'Could not download this media from WhatsApp: ' + e.message); }
  const rec = messages.get(req.params.id) || {};
  const mime = cleanMime(rec.mime);
  const inline = INLINE_OK.test(mime);
  const name = safeFileName(rec.fileName) || ('media-' + req.params.id);
  res.set({
    'Content-Type': inline ? mime : 'application/octet-stream',
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(name)}`,
    'Content-Security-Policy': "sandbox; default-src 'none'",
    'Cache-Control': 'private, max-age=3600'
  });
  res.send(buf);
}));

/* ---- OTP ------------------------------------------------------------- */
const otpStore = new Map();
function cleanupOtps() {
  const now = Date.now();
  for (const [phone, item] of otpStore) {
    item.history = item.history.filter(t => now - t < 3600000);
    if (item.expiresAt < now && item.history.length === 0) otpStore.delete(phone);
  }
}
async function requestOtp(req, res) {
  const phone = normalizePhone(req.body?.phone);
  if (phone.length < 8 || phone.length > 15) throw new HttpError(400, 'Valid phone number is required.');
  cleanupOtps();
  const now = Date.now();
  const item = otpStore.get(phone) || { history: [], verifyAttempts: 0 };
  if (item.lastSentAt && now - item.lastSentAt < OTP_COOLDOWN_MS) {
    throw new HttpError(429, `Please wait ${Math.ceil((OTP_COOLDOWN_MS - (now - item.lastSentAt)) / 1000)} seconds before requesting another OTP.`);
  }
  if (item.history.length >= OTP_MAX_PER_HOUR) throw new HttpError(429, 'OTP hourly limit reached for this number.');
  requireConnected();
  const code = crypto.randomInt(0, 10 ** OTP_LENGTH).toString().padStart(OTP_LENGTH, '0');
  const snapshot = { ...item, history: [...item.history] };
  item.codeHash = crypto.createHash('sha256').update(code).digest('hex');
  item.expiresAt = now + OTP_TTL_MS;
  item.lastSentAt = now;
  item.verifyAttempts = 0;
  item.history.push(now);
  otpStore.set(phone, item);
  const text = OTP_TEMPLATE.replace('{code}', code).replace('{minutes}', String(Math.ceil(OTP_TTL_MS / 60000)));
  try {
    const jid = resolveTarget(phone);
    await deliver(jid, { text }, { kind: 'text', text: 'Verification code sent', redactText: text });
    stats.otpSent++;
  } catch (e) {
    if (snapshot.codeHash) otpStore.set(phone, snapshot); else otpStore.delete(phone);
    throw e;
  }
  // The code itself is never stored in message history.
  res.json({ success: true, message: 'OTP sent successfully', expiresIn: OTP_TTL_MS / 1000 });
}
async function verifyOtp(req, res) {
  const phone = normalizePhone(req.body?.phone);
  const code = String(req.body?.otp || '').trim();
  const item = otpStore.get(phone);
  if (!item || !item.codeHash || Date.now() > item.expiresAt) throw Object.assign(new HttpError(400, 'OTP expired or not found.'), { verified: false });
  if (item.verifyAttempts >= OTP_MAX_VERIFY_ATTEMPTS) { otpStore.delete(phone); throw Object.assign(new HttpError(429, 'Too many verification attempts. Request a new OTP.'), { verified: false }); }
  item.verifyAttempts++;
  const hash = crypto.createHash('sha256').update(code).digest('hex');
  if (!crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(item.codeHash))) throw Object.assign(new HttpError(400, 'Invalid OTP.'), { verified: false });
  otpStore.delete(phone);
  stats.otpVerified++;
  res.json({ success: true, verified: true });
}
app.post('/otp/request', wrap(requestOtp));
app.post('/send-otp', wrap(requestOtp));
app.post('/otp/verify', wrap(verifyOtp));
app.post('/verify-otp', wrap(verifyOtp));

/* ---- Reset / logout controls ---------------------------------------- */
function clearMessages() {
  messages.clear();
  rawCache.clear();
  clearTimeout(persistTimer);
  try { fs.rmSync(MSG_FILE, { force: true }); } catch { /* nothing to remove */ }
  emit('messages-cleared', {});
}
app.post('/logout-all', (req, res) => {
  bumpEpoch();
  res.clearCookie('rbwa_session', cookieOptions(req));
  emit('logout', {});
  setTimeout(closeAllStreams, 200).unref();
  res.json({ success: true, message: 'All dashboard sessions were signed out.' });
});
app.post('/reset/whatsapp', wrap(async (req, res) => {
  await resetWhatsApp({ reconnect: req.body?.reconnect !== false });
  res.json({ success: true, state: connectionState, message: 'WhatsApp was unlinked and the saved session was erased. A fresh QR code is being prepared.' });
}));
app.post('/disconnect', wrap(async (req, res) => {
  await resetWhatsApp({ reconnect: false });
  res.json({ success: true, state: connectionState, message: 'WhatsApp session logged out. Start the connection again to get a fresh QR code.' });
}));
app.post('/reset/messages', (req, res) => {
  clearMessages();
  stats.sent = stats.received = stats.failed = 0;
  emitStatus();
  res.json({ success: true, message: 'Chat history and counters were cleared.' });
});
app.post('/reset/otp', (req, res) => {
  otpStore.clear();
  stats.otpSent = stats.otpVerified = 0;
  emitStatus();
  res.json({ success: true, message: 'All OTP codes, cooldowns and hourly limits were cleared.' });
});
app.post('/reset/all', wrap(async (req, res) => {
  if (!ADMIN_PASSWORD || !safeEqual(String(req.body?.password || ''), ADMIN_PASSWORD)) throw new HttpError(403, 'Password is incorrect.');
  if (req.body?.confirm !== 'RESET') throw new HttpError(400, 'Type RESET to confirm a factory reset.');
  await resetWhatsApp({ reconnect: true });
  clearMessages();
  otpStore.clear();
  loginAttempts.clear();
  stats.sent = stats.received = stats.failed = stats.otpSent = stats.otpVerified = 0;
  bumpEpoch();
  res.clearCookie('rbwa_session', cookieOptions(req));
  emit('logout', {});
  setTimeout(closeAllStreams, 200).unref();
  res.json({ success: true, message: 'Factory reset complete. Sign in again to continue.' });
}));

/* ---- Errors ---------------------------------------------------------- */
app.use('/api', (req, res) => res.status(404).json({ success: false, error: 'Not found' }));
app.use((req, res) => {
  if (req.method === 'GET' && req.accepts('html')) return res.status(404).sendFile(path.join(__dirname, 'index.html'));
  res.status(404).json({ success: false, error: 'Not found' });
});
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (res.headersSent) return next(err);
  if (err.type === 'entity.too.large') return res.status(413).json({ success: false, error: `Request is larger than the ${MAX_MEDIA_MB} MB limit.` });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ success: false, error: 'Request body is not valid JSON.' });
  logger.error({ err: err.message }, 'Unhandled error');
  res.status(err.status || 500).json({ success: false, error: 'Unexpected server error.' });
});

/* ------------------------------------------------------------------ */
/* Boot + shutdown                                                     */
/* ------------------------------------------------------------------ */
const server = app.listen(PORT, HOST, () => {
  logger.info(`WX-APX WhatsApp API v${pkg.version} listening on http://${HOST}:${PORT}`);
  if (!ADMIN_PASSWORD) logger.warn('ADMIN_PASSWORD is not set: dashboard login is disabled until you configure it.');
  if (!SESSION_SECRET_GIVEN) logger.warn('SESSION_SECRET is not set: sessions will reset on every restart.');
});
connect().catch(e => logger.error({ err: e.message }, 'Initial connection failed'));

process.on('unhandledRejection', e => logger.error({ err: String(e?.message || e) }, 'Unhandled rejection'));
process.on('uncaughtException', e => logger.error({ err: String(e?.message || e) }, 'Uncaught exception'));
function shutdown(signal) {
  logger.info({ signal }, 'Shutting down');
  flushMessages();
  closeAllStreams();
  try { sock?.end?.(undefined); } catch { /* ignore */ }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
