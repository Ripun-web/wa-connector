'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const pino = require('pino');
const qrcode = require('qrcode');
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, Browsers, jidNormalizedUser, delay } = require('@whiskeysockets/baileys');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const OTP_LENGTH = 6;
const OTP_TTL_MS = Number(process.env.OTP_TTL_MS || 5 * 60 * 1000);
const OTP_COOLDOWN_MS = Number(process.env.OTP_COOLDOWN_MS || 60 * 1000);
const OTP_MAX_PER_HOUR = Number(process.env.OTP_MAX_PER_HOUR || 5);
const OTP_MAX_VERIFY_ATTEMPTS = Number(process.env.OTP_MAX_VERIFY_ATTEMPTS || 5);
const SEND_DELAY_MS = Number(process.env.SEND_DELAY_MS || 3000);
const AUTH_DIR = process.env.AUTH_DIR || path.join(__dirname, 'auth');
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const QR_FILE = path.join(DATA_DIR, 'qr.png');

fs.mkdirSync(AUTH_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });
const logger = pino({ level: process.env.LOG_LEVEL || 'info' });
app.use(express.json({ limit: process.env.JSON_LIMIT || '1mb' }));
app.use(express.urlencoded({ extended: false, limit: process.env.JSON_LIMIT || '1mb' }));

// Optional shared-secret protection for API routes. Set CONNECTOR_API_KEY in Render.
const CONNECTOR_API_KEY = String(process.env.CONNECTOR_API_KEY || '');
app.use((req, res, next) => {
  if (!CONNECTOR_API_KEY || req.path === '/' || req.path === '/health' || req.path === '/api') return next();
  const supplied = String(req.get('x-api-key') || req.get('authorization')?.replace(/^Bearer\s+/i, '') || '');
  const a = Buffer.from(supplied);
  const b = Buffer.from(CONNECTOR_API_KEY);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ success: false, error: 'Unauthorized: invalid or missing API key' });
  }
  next();
});

let sock = null;
let connectPromise = null;
let connectionState = 'initializing';
let manualDisconnect = false;
let reconnectTimer = null;
let reconnectAttempts = 0;
let lastSendAt = 0;
let qr = null;
let qrExpiresAt = 0;
const otpStore = new Map();

function normalizePhone(value) {
  let n = String(value || '').replace(/\D/g, '');
  if (n.length === 10 && (process.env.DEFAULT_COUNTRY || 'IN') === 'IN') n = '91' + n;
  return n;
}
function jid(phone) { return jidNormalizedUser(`${normalizePhone(phone)}@s.whatsapp.net`); }
function randomOtp() { return crypto.randomInt(0, 1000000).toString().padStart(OTP_LENGTH, '0'); }
function cleanupOtps() {
  const now = Date.now();
  for (const [phone, item] of otpStore) {
    item.history = item.history.filter(t => now - t < 60 * 60 * 1000);
    if (item.expiresAt < now && item.history.length === 0) otpStore.delete(phone);
  }
}
function canRequestOtp(phone) {
  cleanupOtps();
  const item = otpStore.get(phone);
  if (!item) return { ok: true };
  const now = Date.now();
  if (item.lastSentAt && now - item.lastSentAt < OTP_COOLDOWN_MS) {
    return { ok: false, error: `Please wait ${Math.ceil((OTP_COOLDOWN_MS - (now - item.lastSentAt)) / 1000)} seconds before requesting another OTP.` };
  }
  if (item.history.length >= OTP_MAX_PER_HOUR) return { ok: false, error: 'OTP hourly limit reached for this number.' };
  return { ok: true };
}
async function sendText(phone, text) {
  if (!sock || connectionState !== 'connected') throw new Error('WhatsApp is not connected yet. Check the connection status and scan the QR code if pairing is required.');
  const elapsed = Date.now() - lastSendAt;
  if (elapsed < SEND_DELAY_MS) await delay(SEND_DELAY_MS - elapsed);
  await sock.sendMessage(jid(phone), { text });
  lastSendAt = Date.now();
}
async function makeQR(value) {
  qr = value;
  qrExpiresAt = Date.now() + 5 * 60 * 1000;
  try { await qrcode.toFile(QR_FILE, value, { width: 600, margin: 2 }); } catch (e) { logger.warn({ err: e.message }, 'QR file generation failed'); }
}
function clearQR() {
  qr = null;
  qrExpiresAt = 0;
  try { if (fs.existsSync(QR_FILE)) fs.unlinkSync(QR_FILE); } catch {}
}
async function connect() {
  if (connectionState === 'connected' && sock) return { alreadyConnected: true };
  if (sock && connectionState === 'connecting') return { alreadyConnecting: true };
  if (connectPromise) return connectPromise;

  manualDisconnect = false;
  clearTimeout(reconnectTimer);
  connectionState = 'connecting';

  connectPromise = (async () => {
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const newSock = makeWASocket({
      auth: state,
      logger: pino({ level: 'silent' }),
      browser: Browsers.ubuntu('RB WhatsApp Connector'),
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false
    });
    sock = newSock;
    newSock.ev.on('creds.update', saveCreds);
    newSock.ev.on('connection.update', async ({ connection, lastDisconnect, qr: nextQr }) => {
      if (nextQr) await makeQR(nextQr);
      if (connection === 'connecting') connectionState = 'connecting';
      if (connection === 'open') {
        connectionState = 'connected';
        reconnectAttempts = 0;
        clearQR();
        logger.info('WhatsApp connected');
      }
      if (connection === 'close') {
        const code = lastDisconnect?.error?.output?.statusCode;
        if (sock === newSock) sock = null;
        connectionState = code === DisconnectReason.loggedOut ? 'loggedOut' : 'disconnected';
        clearQR();
        if (!manualDisconnect && code !== DisconnectReason.loggedOut) {
          reconnectAttempts++;
          const wait = Math.min(30000, 1000 * Math.max(1, reconnectAttempts));
          clearTimeout(reconnectTimer);
          reconnectTimer = setTimeout(() => connect().catch(e => logger.error({ err: e.message }, 'Reconnect failed')), wait);
        }
      }
    });
    return { started: true };
  })().catch(error => {
    connectionState = 'disconnected';
    if (sock) sock = null;
    throw error;
  }).finally(() => { connectPromise = null; });

  return connectPromise;
}

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/api', (req, res) => res.json({ name: 'RB WhatsApp Connector', version: '7.0.0', features: ['Dashboard', 'QR connection', 'OTP service', 'send message', 'health/status', 'optional API key authentication', 'automatic reconnect'], auth: CONNECTOR_API_KEY ? 'API key required' : 'API key authentication disabled', note: 'Use only for legitimate, consented messaging.' }));
app.get('/health', (req, res) => res.json({ success: true, service: 'rb-wa-connector', connected: connectionState === 'connected', state: connectionState, uptime: process.uptime() }));
app.get('/status', (req, res) => res.json({ success: true, connected: connectionState === 'connected', connecting: connectionState === 'connecting', state: connectionState, qrAvailable: !!qr && qrExpiresAt > Date.now(), qrExpiresAt: qrExpiresAt || null, reconnectAttempts }));
app.get('/qr', (req, res) => { if (!qr || qrExpiresAt <= Date.now()) return res.status(404).json({ success: false, error: 'QR not available' }); res.type('text/plain').send(qr); });
app.get('/qr.png', (req, res) => { if (!fs.existsSync(QR_FILE) || qrExpiresAt <= Date.now()) return res.status(404).json({ success: false, error: 'QR not available' }); res.sendFile(QR_FILE); });
app.post('/connect', async (req, res) => { try { const result = await connect(); if (result.alreadyConnected) return res.json({ success: true, alreadyConnected: true, connected: true, message: 'WhatsApp is already connected. No QR scan is needed.' }); if (result.alreadyConnecting) return res.json({ success: true, connecting: true, message: 'WhatsApp connection is already starting. Please wait for the QR code.' }); res.json({ success: true, connecting: true, message: 'Connection started. Wait for the QR code if this account is not already linked.' }); } catch (e) { res.status(500).json({ success: false, error: e.message }); } });
app.post('/send-message', async (req, res) => {
  const phone = normalizePhone(req.body.phone); const text = String(req.body.message || '').trim();
  if (!phone || !text) return res.status(400).json({ success: false, error: 'phone and message are required' });
  try { await sendText(phone, text); res.json({ success: true, phone }); } catch (e) { res.status(400).json({ success: false, error: e.message }); }
});

async function requestOtp(req, res) {
  const phone = normalizePhone(req.body.phone);
  if (!phone || phone.length < 10) return res.status(400).json({ success: false, error: 'Valid phone number is required' });
  const limit = canRequestOtp(phone);
  if (!limit.ok) return res.status(429).json({ success: false, error: limit.error });
  const code = randomOtp(); const now = Date.now();
  const item = otpStore.get(phone) || { history: [], verifyAttempts: 0 };
  item.codeHash = crypto.createHash('sha256').update(code).digest('hex');
  item.expiresAt = now + OTP_TTL_MS; item.lastSentAt = now; item.verifyAttempts = 0; item.history.push(now); otpStore.set(phone, item);
  try {
    await sendText(phone, `Your verification OTP is ${code}. It expires in ${Math.ceil(OTP_TTL_MS / 60000)} minutes. Do not share this code.`);
    res.json({ success: true, message: 'OTP sent successfully', expiresIn: OTP_TTL_MS / 1000 });
  } catch (e) { item.history.pop(); otpStore.set(phone, item); res.status(400).json({ success: false, error: e.message }); }
}
function verifyOtp(req, res) {
  const phone = normalizePhone(req.body.phone); const code = String(req.body.otp || '').trim(); const item = otpStore.get(phone);
  if (!item || !item.codeHash || Date.now() > item.expiresAt) return res.status(400).json({ success: false, verified: false, error: 'OTP expired or not found' });
  if (item.verifyAttempts >= OTP_MAX_VERIFY_ATTEMPTS) { otpStore.delete(phone); return res.status(429).json({ success: false, verified: false, error: 'Too many verification attempts. Request a new OTP.' }); }
  item.verifyAttempts++;
  const hash = crypto.createHash('sha256').update(code).digest('hex');
  const valid = crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(item.codeHash));
  if (!valid) { otpStore.set(phone, item); return res.status(400).json({ success: false, verified: false, error: 'Invalid OTP' }); }
  otpStore.delete(phone); res.json({ success: true, verified: true });
}
app.post('/otp/request', requestOtp);
app.post('/send-otp', requestOtp);
app.post('/otp/verify', verifyOtp);
app.post('/verify-otp', verifyOtp);
app.post('/disconnect', async (req, res) => {
  manualDisconnect = true;
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  const current = sock;
  sock = null;
  connectionState = 'disconnecting';
  try {
    if (current) await current.logout();
  } catch (e) {
    logger.warn({ err: e.message }, 'WhatsApp logout returned an error');
  }
  try { fs.rmSync(AUTH_DIR, { recursive: true, force: true }); } catch (e) {
    logger.error({ err: e.message }, 'Could not clear WhatsApp auth files');
    connectionState = 'disconnected';
    return res.status(500).json({ success: false, error: 'Logged out, but could not clear saved session files. Check storage permissions.' });
  }
  clearQR();
  connectionState = 'disconnected';
  res.json({ success: true, message: 'WhatsApp session logged out. Start connection again to generate a fresh QR code.', state: connectionState });
});

app.listen(PORT, () => logger.info(`RB WhatsApp Connector listening on port ${PORT}`));
connect().catch(e => logger.error({ err: e.message }, 'Initial connection failed'));
process.on('SIGTERM', () => { try { sock?.end?.(new Error('SIGTERM')); } catch {} process.exit(0); });
process.on('SIGINT', () => { try { sock?.end?.(new Error('SIGINT')); } catch {} process.exit(0); });
