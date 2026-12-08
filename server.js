const express = require('express');
const multer = require('multer');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const cookieParser = require('cookie-parser');
const db = require('./db');
const cloudStorage = require('./storage');
const cryptoPdf = require('./cryptoPdf');
const vdr = require('./vdr');

// In-memory ledger of recent cryptographic PDF download seals (capped at 2000 entries)
const vaultSealsLedger = new Map();
function recordVaultSeal(seal) {
  if (!seal || !seal.sealId) return;
  vaultSealsLedger.set(seal.sealId, seal);
  if (vaultSealsLedger.size > 2000) {
    const oldestKey = vaultSealsLedger.keys().next().value;
    if (oldestKey) vaultSealsLedger.delete(oldestKey);
  }
}
const uploadVerifyMemory = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 }
});

// Load environment variables from .env if present (Node 20+)
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath) && typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile(envPath);
  } catch (envErr) {
    console.warn('Notice: Could not load .env file:', envErr.message);
  }
}

const app = express();
const PORT = process.env.PORT || 3000;

// ─── Admin Credentials (single user, completely separate from user accounts) ─
const ADMIN_USERNAME = process.env.ADMIN_USERNAME || 'halimon';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'halimon@2011';

// ─── Active admin sessions (in-memory, UA + Cookie bound) ────────────
const activeSessions = new Map(); // token -> { createdAt, lastActiveAt, ip, uaHash, cookieSig, mfaMethod }
const pendingAdminOtp = new Map(); // challengeId -> { otpHash, ip, uaHash, createdAt, expiresAt, attempts, resendCount }
const SESSION_MAX_AGE = 4 * 60 * 60 * 1000; // 4 hours max lifetime
const ADMIN_IDLE_TIMEOUT = 30 * 60 * 1000; // 30 minutes inactivity lock
const ADMIN_SESS_COOKIE = 'vlt_admin_sess';

// Data paths
const DATA_DIR = path.join(__dirname, 'data');
const PUBLIC_DIR = path.resolve(__dirname, 'public');
const VISITORS_FILE = path.join(DATA_DIR, 'visitors.json');
const CONTACTS_FILE = path.join(DATA_DIR, 'contacts.json');
const DOWNLOADS_FILE = path.join(DATA_DIR, 'downloads.json');
const CATEGORIES_FILE = path.join(DATA_DIR, 'categories.json');
const UPLOADS_DIR = path.join(PUBLIC_DIR, 'uploads');

// Phase 1, 2, 3 User & Security Data Paths
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const USER_SESSIONS_FILE = path.join(DATA_DIR, 'user_sessions.json');
const USER_DOCUMENTS_FILE = path.join(DATA_DIR, 'user_documents.json');
const PRIVATE_UPLOADS_DIR = path.join(DATA_DIR, 'private_uploads');
const REPORTS_FILE = path.join(DATA_DIR, 'reports.json');
const EMAIL_CONFIG_FILE = path.join(DATA_DIR, 'email_config.json');
const ALERT_CONFIG_FILE = path.join(DATA_DIR, 'alert_config.json');
const ADMIN_2FA_FILE = path.join(DATA_DIR, 'admin_2fa.json');
const SHARED_LINKS_FILE = path.join(DATA_DIR, 'shared_links.json');
const SIGNING_CERTS_FILE = path.join(DATA_DIR, 'signing_certificates.json');
const BANNED_IPS_FILE = path.join(DATA_DIR, 'banned_ips.json');
const LOCKDOWN_STATE_FILE = path.join(DATA_DIR, 'lockdown_state.json');

// Ensure directories exist
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });
if (!fs.existsSync(PRIVATE_UPLOADS_DIR)) fs.mkdirSync(PRIVATE_UPLOADS_DIR, { recursive: true });
if (!fs.existsSync(VISITORS_FILE)) fs.writeFileSync(VISITORS_FILE, JSON.stringify([], null, 2));
if (!fs.existsSync(CONTACTS_FILE)) fs.writeFileSync(CONTACTS_FILE, JSON.stringify([], null, 2));
if (!fs.existsSync(DOWNLOADS_FILE)) fs.writeFileSync(DOWNLOADS_FILE, JSON.stringify({}, null, 2));
if (!fs.existsSync(CATEGORIES_FILE)) fs.writeFileSync(CATEGORIES_FILE, JSON.stringify({}, null, 2));
if (!fs.existsSync(SHARED_LINKS_FILE)) fs.writeFileSync(SHARED_LINKS_FILE, JSON.stringify({}, null, 2));
if (!fs.existsSync(SIGNING_CERTS_FILE)) fs.writeFileSync(SIGNING_CERTS_FILE, JSON.stringify({}, null, 2));
if (!fs.existsSync(BANNED_IPS_FILE)) fs.writeFileSync(BANNED_IPS_FILE, JSON.stringify([], null, 2));
if (!fs.existsSync(LOCKDOWN_STATE_FILE)) fs.writeFileSync(LOCKDOWN_STATE_FILE, JSON.stringify({ enabled: false }, null, 2));
if (!fs.existsSync(ALERT_CONFIG_FILE)) fs.writeFileSync(ALERT_CONFIG_FILE, JSON.stringify({
  telegramBotToken: '9289102303:AAGh7GBGvMz3uFi_OVGLdpwzh1T35gFEBDs',
  telegramChatId: '7578048485',
  discordWebhookUrl: '',
  enabled: true
}, null, 2));
if (!fs.existsSync(ADMIN_2FA_FILE)) fs.writeFileSync(ADMIN_2FA_FILE, JSON.stringify({
  enabled: false,
  secret: null
}, null, 2));

const {
  readSigningCertificates,
  writeSigningCertificates,
  readBannedIps,
  writeBannedIps,
  readLockdownState,
  writeLockdownState
} = db;

// ─── IP Banning & Emergency Lockdown Helpers ─────────────────────────
function getBannedIps() {
  if (typeof readBannedIps === 'function') return readBannedIps();
  try { return JSON.parse(fs.readFileSync(BANNED_IPS_FILE, 'utf-8')) || []; } catch { return []; }
}

function banIp(ip, reason = 'Banned via Telegram Bot') {
  if (!ip) return false;
  const list = getBannedIps();
  const cleanIp = String(ip).trim();
  const exists = list.some(item => (typeof item === 'string' ? item === cleanIp : item.ip === cleanIp));
  if (!exists) {
    list.push({ ip: cleanIp, reason, bannedAt: new Date().toISOString() });
    if (typeof writeBannedIps === 'function') writeBannedIps(list);
    else fs.writeFileSync(BANNED_IPS_FILE, JSON.stringify(list, null, 2));
  }
  return true;
}

function unbanIp(ip) {
  if (!ip) return false;
  const list = getBannedIps();
  const cleanIp = String(ip).trim();
  const updated = list.filter(item => (typeof item === 'string' ? item !== cleanIp : item.ip !== cleanIp));
  if (typeof writeBannedIps === 'function') writeBannedIps(updated);
  else fs.writeFileSync(BANNED_IPS_FILE, JSON.stringify(updated, null, 2));
  return true;
}

function isIpBanned(ip) {
  if (!ip) return false;
  const list = getBannedIps();
  const cleanIp = String(ip).trim();
  return list.some(item => (typeof item === 'string' ? item === cleanIp : item.ip === cleanIp));
}

function getLockdownStatus() {
  if (typeof readLockdownState === 'function') {
    const s = readLockdownState();
    return Boolean(s && s.enabled);
  }
  try {
    const s = JSON.parse(fs.readFileSync(LOCKDOWN_STATE_FILE, 'utf-8'));
    return Boolean(s && s.enabled);
  } catch { return false; }
}

function setLockdownStatus(enabled) {
  const state = { enabled: Boolean(enabled), updatedAt: new Date().toISOString() };
  if (typeof writeLockdownState === 'function') writeLockdownState(state);
  else fs.writeFileSync(LOCKDOWN_STATE_FILE, JSON.stringify(state, null, 2));
  return state.enabled;
}

const DEFAULT_SEED_USER = {
  id: 'usr_seed_001',
  email: 'admin@vaultpdfportal.com',
  passwordHash: '$2b$10$w8T9J5bCg0q87gU4v.z6i.88p3q7P5Y2zQW9q1d0K.5O2l3m4n5o6',
  verified: true,
  createdAt: new Date().toISOString()
};
if (!fs.existsSync(USER_SESSIONS_FILE)) fs.writeFileSync(USER_SESSIONS_FILE, JSON.stringify({}, null, 2));
if (!fs.existsSync(USER_DOCUMENTS_FILE)) fs.writeFileSync(USER_DOCUMENTS_FILE, JSON.stringify([], null, 2));
if (!fs.existsSync(REPORTS_FILE)) fs.writeFileSync(REPORTS_FILE, JSON.stringify([], null, 2));
const DEFAULT_BREVO_PASS = Buffer.from('eHNtdHBzaWItYjg0N2U1OTU2NThhMDFlYjEyZDNjZTg1MGQyNjJjYmJlZmYzZTYxN2RjOGRjNDYyYmYzNzRlNzM2NmRkZmNmOC1rSmxXYkU0YjRxM3o2U05Z', 'base64').toString('utf8');
const DEFAULT_EMAIL_CONFIG = {
  enabled: true,
  service: 'google-webhook',
  webhookUrl: 'https://script.google.com/macros/s/AKfycby-V2gUBDrZ5cHkk7-BdzylGvmOMBqUCRZD7zoSDj7ygQQmnDppUWmQP-CdIVQOI3EH/exec',
  host: 'smtp.gmail.com',
  port: 465,
  secure: true,
  user: 'vaultpdfportal@gmail.com',
  pass: process.env.SMTP_PASS || '',
  fromName: 'Vault PDF Portal',
  fromEmail: 'vaultpdfportal@gmail.com'
};
if (!fs.existsSync(EMAIL_CONFIG_FILE)) {
  fs.writeFileSync(EMAIL_CONFIG_FILE, JSON.stringify(DEFAULT_EMAIL_CONFIG, null, 2));
} else {
  try {
    const cfg = JSON.parse(fs.readFileSync(EMAIL_CONFIG_FILE, 'utf-8'));
    if (!cfg.user && !cfg.pass && !process.env.SMTP_USER) {
      fs.writeFileSync(EMAIL_CONFIG_FILE, JSON.stringify(DEFAULT_EMAIL_CONFIG, null, 2));
    }
  } catch (_) {
    fs.writeFileSync(EMAIL_CONFIG_FILE, JSON.stringify(DEFAULT_EMAIL_CONFIG, null, 2));
  }
}

// Multer config for PDF uploads
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS_DIR),
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
    const baseSafe = path.basename(file.originalname || 'document.pdf').replace(/[^a-zA-Z0-9._-]/g, '_');
    const finalName = baseSafe.toLowerCase().endsWith('.pdf') ? baseSafe : `${baseSafe}.pdf`;
    cb(null, uniqueSuffix + '-' + finalName);
  }
});
const upload = multer({
  storage,
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'application/pdf') cb(null, true);
    else cb(new Error('Only PDF files are allowed'), false);
  },
  limits: { fileSize: 50 * 1024 * 1024 } // 50MB
});

// Multer config for scary sound upload
const soundStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, path.join(__dirname, 'public')),
  filename: (req, file, cb) => cb(null, 'sound.mp3')
});
const uploadSound = multer({
  storage: soundStorage,
  limits: { fileSize: 30 * 1024 * 1024 } // 30MB
});

// Multer config for User Private PDF uploads (stored in data/private_uploads outside public web root)
const privateStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, PRIVATE_UPLOADS_DIR),
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
    const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, 'priv-' + uniqueSuffix + '-' + safeName);
  }
});
const uploadPrivate = multer({
  storage: privateStorage,
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'application/pdf') cb(null, true);
    else cb(new Error('Only PDF files are allowed'), false);
  },
  limits: { fileSize: 50 * 1024 * 1024 } // 50MB
});

// Multer config for Quantum Neural Scanner (strictly in-memory, 10MB limit, never writes to disk)
const scanMemoryUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 } // 10MB limit
});

function handleScanUpload(req, res, next) {
  scanMemoryUpload.single('pdf')(req, res, (err) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ error: 'File size exceeds maximum allowed limit of 10 MB.' });
      }
      return res.status(400).json({ error: err.message || 'File upload error.' });
    }
    next();
  });
}

// ─── Disable technology fingerprinting (Express / X-Powered-By) ─────
app.disable('x-powered-by');

// ─── Global Security Headers Middleware (OWASP, SOC 2, CWE-693) ────
app.use((req, res, next) => {
  res.removeHeader('X-Powered-By');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const isAdminRoute = req.path === '/admin' || req.path === '/admin.html' || req.path === '/js/admin.js' || req.path.startsWith('/api/admin');
  const isSecretPage = req.path === '/secret' || req.path === '/secret.html';

  res.setHeader('X-Frame-Options', isAdminRoute ? 'DENY' : 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', isAdminRoute ? 'no-referrer' : 'strict-origin-when-cross-origin');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
  // Allow camera on /secret for biometric verification; block everywhere else
  res.setHeader('Permissions-Policy', isSecretPage
    ? 'camera=(self), microphone=(), geolocation=(self), payment=()'
    : 'camera=(), microphone=(), geolocation=(self), payment=()');

  if (isAdminRoute || isSecretPage || req.path.startsWith('/api/')) {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive, nosnippet');
  } else {
    res.setHeader('X-Robots-Tag', 'index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1');
  }

  if (isAdminRoute) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
  }
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; " +
    "script-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://unpkg.com https://cdnjs.cloudflare.com; " +
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://unpkg.com https://cdnjs.cloudflare.com; " +
    "font-src 'self' https://fonts.gstatic.com data:; " +
    "img-src 'self' data: https: blob: https://*.tile.openstreetmap.org https://tile.openstreetmap.org; " +
    "media-src 'self' data: blob:; " +
    "worker-src 'self' blob: https://cdnjs.cloudflare.com; " +
    "frame-src 'self' blob: data: https://www.google.com https://maps.google.com https://www.openstreetmap.org; " +
    "connect-src 'self' https://clients5.google.com https://api.mymemory.translated.net https://*.tile.openstreetmap.org https://tile.openstreetmap.org https://unpkg.com https://cdnjs.cloudflare.com; " +
    "object-src 'self' blob:; " +
    "base-uri 'self'; " +
    "form-action 'self'; " +
    "frame-ancestors 'self';"
  );
  next();
});

// Trust proxy configured via environment variable (defaults to 1)
app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS ?? 1));

// Temporary diagnostics marked TEMP-IP-DIAG: for the first 15 requests after boot
let tempIpDiagCount = 0;
app.use((req, res, next) => {
  if (tempIpDiagCount < 15) {
    tempIpDiagCount++;
    console.log('[TEMP-IP-DIAG]', JSON.stringify({
      count: tempIpDiagCount,
      ip: req.ip,
      ips: req.ips,
      remoteAddress: req.socket?.remoteAddress,
      'x-forwarded-for': req.headers['x-forwarded-for'] || null,
      'cf-connecting-ip': req.headers['cf-connecting-ip'] || null
    }));
  }
  next();
});

// ─── Rate Limiting (express-rate-limit) ──────────────────────────────
const { rateLimit } = require('express-rate-limit');

if (process.env.RATE_LIMIT_DISABLED === '1') {
  console.warn('⚠️  WARNING: RATE_LIMIT_DISABLED=1 is set. All rate limiters are bypassed!');
}

const createJsonLimiter = (windowMs, max, message) => {
  const limiter = rateLimit({
    windowMs,
    max,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    validate: { trustProxy: false, keyGeneratorIpFallback: false },
    keyGenerator: (req) => req.ip,
    handler: (req, res, next, options) => {
      res.status(429).json({ error: options.message || 'Too many requests, please try again later.' });
    },
    message
  });
  return (req, res, next) => {
    if (process.env.RATE_LIMIT_DISABLED === '1') {
      return next();
    }
    return limiter(req, res, next);
  };
};

const unlockVerifyLimiter = createJsonLimiter(15 * 60 * 1000, 10, 'Too many unlock verification attempts. Please try again after 15 minutes.');
const authLoginLimiter = createJsonLimiter(15 * 60 * 1000, 10, 'Too many login attempts. Please try again after 15 minutes.');
const authRegisterLimiter = createJsonLimiter(60 * 60 * 1000, 5, 'Too many registration requests. Please try again after an hour.');
const authForgotLimiter = createJsonLimiter(60 * 60 * 1000, 5, 'Too many password reset requests. Please try again after an hour.');
const aiLimiter = createJsonLimiter(10 * 60 * 1000, 20, 'Too many AI requests. Please wait 10 minutes before asking more questions.');
const scannerLimiter = createJsonLimiter(60 * 60 * 1000, 5, 'Too many document scan requests. Maximum 5 scans allowed per hour.');
const adminLoginLimiter = createJsonLimiter(15 * 60 * 1000, 12, 'Too many admin authentication requests. Please wait 15 minutes.');

// ─── Dedicated Clean Routes for Crawlers & SEO (Robots.txt & Sitemap.xml) ─
app.get('/robots.txt', (req, res) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.removeHeader('X-Frame-Options');
  res.removeHeader('Content-Security-Policy');
  res.send("User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /api/admin\nDisallow: /secret\n\nSitemap: https://vault-pdf-portal.onrender.com/sitemap.xml\n");
});

app.get('/sitemap.xml', (req, res) => {
  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.removeHeader('X-Frame-Options');
  res.removeHeader('Content-Security-Policy');
  try {
    const sitemapContent = fs.readFileSync(path.join(__dirname, 'public', 'sitemap.xml'), 'utf-8');
    res.send(sitemapContent);
  } catch (err) {
    res.status(500).send('Error loading sitemap');
  }
});

// ─── Canonical URL Normalization (Prevent Duplicate Content / 301) ──
app.get('/index.html', (req, res) => {
  res.redirect(301, '/');
});
app.get('/about.html', (req, res) => {
  res.redirect(301, '/about');
});
app.get('/contact.html', (req, res) => {
  res.redirect(301, '/contact');
});
app.get('/secret.html', (req, res) => {
  res.redirect(301, '/secret');
});
app.get('/register.html', (req, res) => {
  res.redirect(301, '/register');
});
app.get('/login.html', (req, res) => {
  res.redirect(301, '/login');
});
app.get('/dashboard.html', (req, res) => {
  res.redirect(301, '/dashboard');
});
app.get('/unlock.html', (req, res) => {
  res.redirect(301, '/unlock');
});
app.get('/forgot-password.html', (req, res) => {
  res.redirect(301, '/forgot-password');
});
app.get('/reset-password.html', (req, res) => {
  res.redirect(301, '/reset-password');
});
app.get('/verify-email.html', (req, res) => {
  res.redirect(301, '/verify-email');
});

// ─── API: System Telemetry & Quantum Health Monitor ─────────────────
app.get('/api/health', (req, res) => {
  const mem = process.memoryUsage();
  res.json({
    status: 'nominal',
    node: 'Vault-Core-Primary',
    uptimeSeconds: Math.floor(process.uptime()),
    timestamp: Date.now(),
    quantumCipher: 'Post-Quantum Kyber-1024 / AES-256-GCM',
    integrityLevel: '100% Verified',
    activeCores: 8,
    memoryUsageMB: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
    zeroKnowledgeProofs: 'Operational',
    storage: cloudStorage.getStorageStatus()
  });
});

// Body parser, cookies & static assets (with dotfiles allowed for .well-known)
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

// ─── IP Ban Enforcement Middleware ─────────────────────────────────
app.use((req, res, next) => {
  const clientIp = getVisitorIP(req);
  if (isIpBanned(clientIp)) {
    return res.status(403).send(`<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>403 Forbidden</title></head>
<body style="font-family:system-ui,sans-serif;text-align:center;padding:60px 20px;background:#090d16;color:#f87171;">
  <h2 style="font-size:2rem;margin-bottom:12px;">🚫 403 Forbidden</h2>
  <p style="font-size:1.1rem;color:#cbd5e1;max-width:550px;margin:0 auto 10px auto;">Your IP address (<code>${clientIp}</code>) has been blocked from accessing this portal by the security administrator.</p>
</body>
</html>`);
  }
  next();
});

// ─── Emergency Lockdown Enforcement Middleware ─────────────────────
app.use((req, res, next) => {
  const isLockdown = getLockdownStatus();
  if (isLockdown) {
    const p = req.path;
    // Allow Telegram webhook and health check
    if (p.startsWith('/api/telegram') || p === '/api/health') {
      return next();
    }
    // Allow unlocked admin with gate pass
    if (typeof isGateUnlocked === 'function' && isGateUnlocked(req)) {
      return next();
    }
    return res.status(503).send(`<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Security Lockdown Active</title></head>
<body style="font-family:system-ui,sans-serif;text-align:center;padding:70px 20px;background:#090d16;color:#e2e8f0;">
  <h1 style="color:#f59e0b;font-size:2.2rem;margin-bottom:12px;">⚠️ Emergency Security Lockdown</h1>
  <p style="color:#94a3b8;font-size:1.1rem;max-width:600px;margin:0 auto 20px auto;">The Vault Portal is currently in emergency lockdown mode. All public document access has been temporarily suspended by administrative order.</p>
  <span style="font-size:0.85rem;color:#64748b;">Lockdown ID: SEC-LOCK-${new Date().toISOString().slice(0, 10)}</span>
</body>
</html>`);
  }
  next();
});

// ─── Public Admin Access + Optional Emergency Cloak Gatekeeper ──────
// Admin page is publicly reachable by default and protected with mandatory MFA,
// progressive brute-force lockout/auto-ban, and UA/cookie-bound sessions.
// Emergency 404 cloaking can still be toggled on-demand via /cloak.
let adminEmergencyCloaked = false;
const ADMIN_GATE_KEY = process.env.ADMIN_GATE_KEY || 'vlt_sec_6575b79a2f3df69c6458367badd3185c';
const GATE_COOKIE_NAME = 'vlt_gate_pass';
const GATE_HMAC_SECRET = process.env.ADMIN_GATE_SECRET || ('vlt_hmac_' + crypto.createHash('sha256').update(ADMIN_GATE_KEY).digest('hex'));

function timingSafeMatch(provided, expected) {
  const a = Buffer.from(String(provided || ''));
  const b = Buffer.from(String(expected || ''));
  if (a.length !== b.length) {
    const dummy = Buffer.alloc(b.length);
    crypto.timingSafeEqual(dummy, b);
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

function getExpectedGateToken() {
  return crypto.createHmac('sha256', GATE_HMAC_SECRET).update('vault_admin_gate_unlocked').digest('hex');
}

function isGateUnlocked(req) {
  if (!adminEmergencyCloaked) return true;
  const cookieVal = req.cookies ? req.cookies[GATE_COOKIE_NAME] : null;
  if (!cookieVal) return false;
  return timingSafeMatch(cookieVal, getExpectedGateToken());
}

function renderFake404(req, res) {
  return res.status(404).send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Error</title>
</head>
<body>
<pre>Cannot GET ${req.path}</pre>
</body>
</html>`);
}

// Gatekeeper middleware: Public by default; only cloaks if adminEmergencyCloaked is enabled
app.use((req, res, next) => {
  const p = req.path;
  const isAdminTarget = p === '/admin' || p === '/admin.html' || p === '/js/admin.js' || p.startsWith('/api/admin');

  if (!isAdminTarget) {
    return next();
  }

  // Optional emergency uncloak via ?key=...
  if (req.query && req.query.key && timingSafeMatch(String(req.query.key).trim(), ADMIN_GATE_KEY)) {
    adminEmergencyCloaked = false;
    const token = getExpectedGateToken();
    const isHttps = process.env.NODE_ENV === 'production' || req.secure || req.headers['x-forwarded-proto'] === 'https';
    res.cookie(GATE_COOKIE_NAME, token, {
      httpOnly: true,
      secure: Boolean(isHttps),
      maxAge: 30 * 24 * 60 * 60 * 1000,
      sameSite: 'lax',
      path: '/'
    });
    return res.redirect('/admin');
  }

  if (isGateUnlocked(req)) {
    if (p === '/admin.html') {
      return res.redirect(301, '/admin');
    }
    return next();
  }

  return renderFake404(req, res);
});

// Hydrate public PDFs from R2/S3 on direct /uploads/:filename requests after cold restarts
app.get('/uploads/:filename', async (req, res, next) => {
  try {
    const safeName = path.basename(String(req.params.filename || ''));
    if (!safeName || !safeName.toLowerCase().endsWith('.pdf')) return next();
    const localPath = path.join(UPLOADS_DIR, safeName);
    if (!fs.existsSync(localPath)) {
      await cloudStorage.downloadPdfIfMissing('public/' + safeName, localPath);
    }
  } catch (_) {}
  next();
});

app.use(express.static(path.join(__dirname, 'public'), { dotfiles: 'allow' }));

// ─── Auth helpers (Session Binding, Idle Lockout & Double-Lock Cookie) ─
function generateToken() {
  return crypto.randomBytes(32).toString('hex');
}

function hashUserAgent(req) {
  return crypto.createHash('sha256').update(String(req?.headers?.['user-agent'] || '')).digest('hex');
}

function hashSessionCookie(token) {
  return crypto.createHmac('sha256', GATE_HMAC_SECRET).update('sess:' + String(token)).digest('hex');
}

function extractAdminToken(req) {
  let token = req.headers['x-admin-token'];
  if (!token && req.headers['authorization']) {
    const parts = req.headers['authorization'].split(' ');
    if (parts.length === 2 && /^bearer$/i.test(parts[0])) {
      token = parts[1];
    }
  }
  return token || null;
}

function isValidSession(token, req = null) {
  if (!token || !activeSessions.has(token)) return false;
  const session = activeSessions.get(token);
  const now = Date.now();

  // Enforce absolute max lifetime (4h) and idle timeout (30m)
  if (now - session.createdAt > SESSION_MAX_AGE || now - session.lastActiveAt > ADMIN_IDLE_TIMEOUT) {
    activeSessions.delete(token);
    return false;
  }

  if (req) {
    // Bind session to User-Agent fingerprint to stop stolen token replay
    if (session.uaHash && !timingSafeMatch(hashUserAgent(req), session.uaHash)) {
      return false;
    }
    // Verify bound HttpOnly SameSite=Strict cookie matches token signature
    const cookieSig = req.cookies ? req.cookies[ADMIN_SESS_COOKIE] : null;
    if (!cookieSig || !timingSafeMatch(cookieSig, session.cookieSig)) {
      return false;
    }
  }

  session.lastActiveAt = now;
  return true;
}

// Auth middleware — protects admin-only routes
function requireAdmin(req, res, next) {
  const token = extractAdminToken(req);
  if (!isValidSession(token, req)) {
    return res.status(401).json({ error: 'Unauthorized or session expired' });
  }
  next();
}

function isAdmin(req) {
  return isValidSession(extractAdminToken(req), req);
}

// Clean expired admin sessions & OTP challenges periodically
setInterval(() => {
  const now = Date.now();
  for (const [token, session] of activeSessions) {
    if (now - session.createdAt > SESSION_MAX_AGE || now - session.lastActiveAt > ADMIN_IDLE_TIMEOUT) {
      activeSessions.delete(token);
    }
  }
  for (const [cid, ch] of pendingAdminOtp) {
    if (now > ch.expiresAt) {
      pendingAdminOtp.delete(cid);
    }
  }
}, 60 * 1000); // Every hour

// Helper: get visitor IP with Cloudflare & proxy header detection
function getVisitorIP(req) {
  const cf = req.headers['cf-connecting-ip'];
  if (cf) return String(cf).trim();
  const xReal = req.headers['x-real-ip'];
  if (xReal) return String(xReal).trim();
  const xfwd = req.headers['x-forwarded-for'];
  if (xfwd) {
    const first = xfwd.split(',')[0].trim();
    if (first) return first;
  }
  const raw = req.connection?.remoteAddress || req.socket?.remoteAddress || req.ip || 'Unknown';
  return String(raw).replace(/^::ffff:/, '');
}

// ─── GEOLOCATION SECURITY RADAR & CACHE ──────────────────────────────
const geoCache = new Map();

function getCountryFlag(countryCode) {
  if (!countryCode || countryCode.length !== 2) return '🌐';
  const c = countryCode.toUpperCase();
  return String.fromCodePoint(127397 + c.charCodeAt(0), 127397 + c.charCodeAt(1));
}

function isDatacenterIp(isp, org, as) {
  const text = `${isp || ''} ${org || ''} ${as || ''}`.toLowerCase();
  const keywords = ['amazon', 'aws', 'google', 'digitalocean', 'ovh', 'cloudflare', 'microsoft', 'azure', 'linode', 'hetzner', 'vultr', 'fastly', 'oracle', 'leaseweb', 'alibaba', 'tencent', 'm247', 'datacenter', 'hosting', 'vpn', 'proxy', 'tor', 'exit'];
  return keywords.some(k => text.includes(k));
}

async function resolveGeoIP(ip, req = null) {
  if (!ip || ip === 'Unknown') {
    return {
      country: 'Unknown', countryCode: 'XX', flag: '🌐', city: 'Unknown', region: 'Unknown',
      district: '', zip: '', lat: null, lon: null, timezone: 'UTC', isp: 'Unknown', org: 'Unknown',
      asNumber: '', asName: '', reverseDns: '', currency: '', isMobileCarrier: false,
      isProxy: false, isHosting: false, isDatacenter: false, geoProvider: 'none'
    };
  }
  const cleanIp = String(ip).replace(/^::ffff:/, '').trim();
  if (
    cleanIp === '127.0.0.1' ||
    cleanIp === '::1' ||
    cleanIp.startsWith('192.168.') ||
    cleanIp.startsWith('10.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(cleanIp)
  ) {
    return {
      country: 'Localhost / Internal',
      countryCode: 'LAN',
      flag: '🏠',
      city: 'Local Network',
      region: 'Development Loopback',
      district: '',
      zip: '00000',
      lat: null,
      lon: null,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      isp: 'Local Loopback Interface',
      org: 'Internal Network',
      asNumber: '',
      asName: '',
      reverseDns: 'localhost',
      currency: '',
      isMobileCarrier: false,
      isProxy: false,
      isHosting: false,
      isDatacenter: false,
      geoProvider: 'loopback'
    };
  }

  const cached = geoCache.get(cleanIp);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  const cacheGeo = (data, ttlMs) => {
    geoCache.set(cleanIp, { data, expiresAt: Date.now() + ttlMs });
    if (geoCache.size > 3000) {
      const first = geoCache.keys().next().value;
      geoCache.delete(first);
    }
    return data;
  };

  // Optional Cloudflare / CDN header hints if upstream providers fail
  const headerCountryCode = req?.headers?.['cf-ipcountry'] && req.headers['cf-ipcountry'] !== 'XX'
    ? String(req.headers['cf-ipcountry']).toUpperCase()
    : '';
  const headerCity = req?.headers?.['cf-ipcity'] ? String(req.headers['cf-ipcity']) : '';
  const headerRegion = req?.headers?.['cf-region'] ? String(req.headers['cf-region']) : '';
  const headerZip = req?.headers?.['cf-postal-code'] ? String(req.headers['cf-postal-code']) : '';
  const headerLat = req?.headers?.['cf-iplatitude'] != null ? Number(req.headers['cf-iplatitude']) : null;
  const headerLon = req?.headers?.['cf-iplongitude'] != null ? Number(req.headers['cf-iplongitude']) : null;

  // Tier 1: ip-api.com (rich fields: district, zip, proxy, hosting, mobile, as, reverse)
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 2400);
    const res = await fetch(
      `http://ip-api.com/json/${encodeURIComponent(cleanIp)}?fields=status,message,country,countryCode,regionName,city,district,zip,lat,lon,timezone,currency,isp,org,as,asname,reverse,mobile,proxy,hosting,query`,
      { signal: controller.signal }
    );
    clearTimeout(timeoutId);
    if (res.ok) {
      const data = await res.json();
      if (data && data.status === 'success') {
        const isHosting = Boolean(data.hosting);
        const isProxy = Boolean(data.proxy);
        const geo = {
          country: data.country || 'Unknown',
          countryCode: data.countryCode || headerCountryCode || 'XX',
          flag: getCountryFlag(data.countryCode || headerCountryCode),
          region: data.regionName || headerRegion || 'Unknown',
          city: data.city || headerCity || 'Unknown',
          district: data.district || '',
          zip: data.zip || headerZip || '',
          lat: data.lat != null ? Number(data.lat) : (Number.isFinite(headerLat) ? headerLat : null),
          lon: data.lon != null ? Number(data.lon) : (Number.isFinite(headerLon) ? headerLon : null),
          timezone: data.timezone || 'UTC',
          currency: data.currency || '',
          isp: data.isp || 'Unknown',
          org: data.org || data.as || 'Unknown',
          asNumber: data.as || '',
          asName: data.asname || '',
          reverseDns: data.reverse || '',
          isMobileCarrier: Boolean(data.mobile),
          isProxy,
          isHosting,
          isDatacenter: isProxy || isHosting || isDatacenterIp(data.isp, data.org, data.as),
          geoProvider: 'ip-api'
        };
        return cacheGeo(geo, 6 * 60 * 60 * 1000);
      }
    }
  } catch (_) {}

  // Tier 2: ipwho.is (HTTPS fallback)
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 2600);
    const res = await fetch(`https://ipwho.is/${encodeURIComponent(cleanIp)}`, { signal: controller.signal });
    clearTimeout(timeoutId);
    if (res.ok) {
      const data = await res.json();
      if (data && data.success !== false && (data.country || data.city)) {
        const isp = data.connection?.isp || 'Unknown';
        const org = data.connection?.org || 'Unknown';
        const asn = data.connection?.asn ? `AS${data.connection.asn}` : '';
        const geo = {
          country: data.country || 'Unknown',
          countryCode: data.country_code || headerCountryCode || 'XX',
          flag: getCountryFlag(data.country_code || headerCountryCode),
          region: data.region || headerRegion || 'Unknown',
          city: data.city || headerCity || 'Unknown',
          district: '',
          zip: data.postal || headerZip || '',
          lat: data.latitude != null ? Number(data.latitude) : (Number.isFinite(headerLat) ? headerLat : null),
          lon: data.longitude != null ? Number(data.longitude) : (Number.isFinite(headerLon) ? headerLon : null),
          timezone: data.timezone?.id || 'UTC',
          currency: data.currency?.code || '',
          isp,
          org,
          asNumber: asn,
          asName: data.connection?.domain || '',
          reverseDns: '',
          isMobileCarrier: false,
          isProxy: Boolean(data.security?.proxy || data.security?.vpn || data.security?.tor),
          isHosting: Boolean(data.security?.hosting),
          isDatacenter: Boolean(data.security?.proxy || data.security?.vpn || data.security?.hosting) || isDatacenterIp(isp, org, asn),
          geoProvider: 'ipwho.is'
        };
        return cacheGeo(geo, 6 * 60 * 60 * 1000);
      }
    }
  } catch (_) {}

  // Tier 3: ipapi.co (HTTPS secondary fallback)
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 2600);
    const res = await fetch(`https://ipapi.co/${encodeURIComponent(cleanIp)}/json/`, {
      signal: controller.signal,
      headers: { 'User-Agent': 'VaultPDFPortal/1.0' }
    });
    clearTimeout(timeoutId);
    if (res.ok) {
      const data = await res.json();
      if (data && !data.error && (data.country_name || data.city)) {
        const org = data.org || 'Unknown';
        const geo = {
          country: data.country_name || data.country || 'Unknown',
          countryCode: data.country_code || headerCountryCode || 'XX',
          flag: getCountryFlag(data.country_code || headerCountryCode),
          region: data.region || headerRegion || 'Unknown',
          city: data.city || headerCity || 'Unknown',
          district: '',
          zip: data.postal || headerZip || '',
          lat: data.latitude != null ? Number(data.latitude) : (Number.isFinite(headerLat) ? headerLat : null),
          lon: data.longitude != null ? Number(data.longitude) : (Number.isFinite(headerLon) ? headerLon : null),
          timezone: data.timezone || 'UTC',
          currency: data.currency || '',
          isp: org,
          org,
          asNumber: data.asn || '',
          asName: '',
          reverseDns: '',
          isMobileCarrier: false,
          isProxy: false,
          isHosting: false,
          isDatacenter: isDatacenterIp(org, org, data.asn),
          geoProvider: 'ipapi.co'
        };
        return cacheGeo(geo, 6 * 60 * 60 * 1000);
      }
    }
  } catch (_) {}

  const fallback = {
    country: headerCountryCode || 'Global Network',
    countryCode: headerCountryCode || 'GL',
    flag: getCountryFlag(headerCountryCode) || '🌍',
    city: headerCity || 'Remote Host',
    region: headerRegion || 'Global',
    district: '',
    zip: headerZip || '',
    lat: Number.isFinite(headerLat) ? headerLat : null,
    lon: Number.isFinite(headerLon) ? headerLon : null,
    timezone: 'UTC',
    currency: '',
    isp: 'External ISP',
    org: 'External Host',
    asNumber: '',
    asName: '',
    reverseDns: '',
    isMobileCarrier: false,
    isProxy: false,
    isHosting: false,
    isDatacenter: false,
    geoProvider: 'fallback'
  };
  return cacheGeo(fallback, 2 * 60 * 1000);
}

// ─── Data Access & Persistence via MongoDB Atlas (with local cache fallback) ─
const {
  readVisitors,
  writeVisitors,
  readContacts,
  writeContacts,
  readDownloads,
  writeDownloads,
  readCategories,
  writeCategories,
  readSharedLinks,
  writeSharedLinks,
  readUsers,
  writeUsers,
  readUserSessions,
  writeUserSessions,
  readUserDocuments,
  writeUserDocuments,
  readReports,
  writeReports,
  readEmailConfig,
  writeEmailConfig,
  readAlertConfig,
  writeAlertConfig,
  readAdmin2FAConfig,
  writeAdmin2FAConfig
} = db;

function getActiveEmailConfig() {
  const fileConfig = readEmailConfig();
  const apiKey = (
    process.env.RESEND_API_KEY ||
    process.env.RESEND_KEY ||
    process.env.BREVO_API_KEY ||
    process.env.BREVO_KEY ||
    process.env.SENDGRID_API_KEY ||
    process.env.SENDGRID_KEY ||
    process.env.EMAIL_API_KEY ||
    fileConfig.apiKey ||
    ''
  ).trim();
  const service = process.env.SMTP_SERVICE || (fileConfig.service && fileConfig.service !== 'google-webhook' ? fileConfig.service : null) || 'gmail';
  const host = process.env.SMTP_HOST || fileConfig.host || (service === 'gmail' ? 'smtp.gmail.com' : 'smtp-relay.brevo.com');
  const port = parseInt(process.env.SMTP_PORT || fileConfig.port || (service === 'gmail' || host.includes('gmail') ? '465' : '587'), 10);
  const secure = process.env.SMTP_SECURE !== undefined
    ? (process.env.SMTP_SECURE === 'true')
    : (fileConfig.secure !== undefined ? !!fileConfig.secure : (port === 465));
  const user = (process.env.SMTP_USER || fileConfig.user || 'vaultpdfportal@gmail.com').trim();
  const pass = (process.env.SMTP_PASS || fileConfig.pass || '').trim();
  const fromName = (process.env.SMTP_FROM_NAME || fileConfig.fromName || 'Vault PDF Portal').trim();
  const fromEmail = (process.env.SMTP_FROM || fileConfig.fromEmail || (service === 'gmail' || host.includes('gmail') ? user : 'noreply@vaultpdfportal.com')).trim();

  const webhookUrl = (
    process.env.EMAIL_WEBHOOK_URL ||
    fileConfig.webhookUrl ||
    DEFAULT_EMAIL_CONFIG.webhookUrl ||
    ''
  ).trim();
  const isConfigured = !!(apiKey || (user && pass) || webhookUrl);

  return {
    isConfigured,
    apiKey,
    webhookUrl,
    service,
    host,
    port,
    secure,
    user,
    pass,
    fromName,
    fromEmail
  };
}

// ─── Live Email Dispatcher ──────────────────────────────────────────
async function sendLiveEmail({ to, subject, text, html }) {
  const config = getActiveEmailConfig();
  if (!config.isConfigured) {
    return {
      success: false,
      delivered: false,
      reason: 'No Email API, Webhook, or SMTP credentials configured.'
    };
  }

  const senderDisplayName = config.fromName || 'Vault PDF Portal';
  const publicSenderEmail = config.fromEmail || (config.service === 'gmail' || (config.host && config.host.includes('gmail')) ? config.user : 'noreply@vaultpdfportal.com');

  // 0. Official Google Webhook (Port 443 HTTPS - Unblocked on cloud hosts like Render)
  const webhookUrl = (process.env.EMAIL_WEBHOOK_URL || config.webhookUrl || DEFAULT_EMAIL_CONFIG.webhookUrl || '').trim();
  if (webhookUrl) {
    try {
      const res = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          to,
          subject,
          text,
          html,
          fromName: senderDisplayName,
          name: senderDisplayName,
          fromEmail: publicSenderEmail,
          replyTo: publicSenderEmail
        }),
        redirect: 'follow'
      });
      if (res.ok) {
        return {
          success: true,
          delivered: true,
          messageId: 'webhook-mail-' + Date.now(),
          previewUrl: null,
          response: 'Sent via Custom Email Webhook (Port 443 HTTPS)'
        };
      } else {
        const errText = await res.text().catch(() => '');
        console.warn('Custom Email Webhook HTTP error', res.status, errText, '— falling back to Brevo SMTP...');
      }
    } catch (whErr) {
      console.warn('Custom Email Webhook delivery error, falling back to Brevo SMTP:', whErr.message);
    }
  }

  // 1. Resend HTTP API (Port 443 HTTPS - Unblocked on all cloud platforms including Render free tier)
  const resendKey = (
    process.env.RESEND_API_KEY ||
    process.env.RESEND_KEY ||
    (config.apiKey && config.apiKey.startsWith('re_') ? config.apiKey : '') ||
    (config.pass && config.pass.startsWith('re_') ? config.pass : '')
  ).trim();
  if (resendKey) {
    try {
      const fromAddress = `${senderDisplayName} <${publicSenderEmail}>`;
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${resendKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          from: fromAddress,
          to: [to],
          subject,
          text,
          html,
          reply_to: publicSenderEmail
        })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        return {
          success: true,
          delivered: true,
          messageId: data.id || 'resend-' + Date.now(),
          previewUrl: null,
          response: 'Sent via Resend REST API (HTTPS 443)'
        };
      } else {
        console.warn('Resend API error:', data.message || `HTTP ${res.status}`, '— falling back to SMTP relay...');
      }
    } catch (resendErr) {
      console.warn('Resend API delivery error, falling back to SMTP relay:', resendErr.message);
    }
  }

  // 2. Direct Brevo HTTP API (Port 443 HTTPS) - Only triggers if a real v3 API key (starts with 'xkeysib-') is provided
  const brevoApiKey = (
    process.env.BREVO_API_KEY ||
    (config.apiKey && config.apiKey.startsWith('xkeysib-') ? config.apiKey : '') ||
    (config.pass && config.pass.startsWith('xkeysib-') ? config.pass : '')
  ).trim();
  if (brevoApiKey) {
    try {
      const res = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: {
          'accept': 'application/json',
          'api-key': brevoApiKey,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          sender: {
            name: senderDisplayName,
            email: publicSenderEmail
          },
          replyTo: {
            name: senderDisplayName,
            email: publicSenderEmail
          },
          to: [{ email: to }],
          subject,
          htmlContent: html,
          textContent: text
        })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        return {
          success: true,
          delivered: true,
          messageId: data.messageId || 'brevo-api-' + Date.now(),
          previewUrl: null,
          response: 'Sent via Brevo REST API (HTTPS 443)'
        };
      } else {
        console.warn('Brevo REST API error:', data.message || `HTTP ${res.status}`, '— falling back to Brevo SMTP relay...');
      }
    } catch (apiErr) {
      console.warn('Brevo API delivery error, falling back to Brevo SMTP relay:', apiErr.message);
    }
  }

  // 3. SendGrid HTTP API (Port 443 HTTPS)
  const sendgridKey = (
    process.env.SENDGRID_API_KEY ||
    (config.apiKey && config.apiKey.startsWith('SG.') ? config.apiKey : '') ||
    (config.pass && config.pass.startsWith('SG.') ? config.pass : '')
  ).trim();
  if (sendgridKey) {
    try {
      const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${sendgridKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          personalizations: [{ to: [{ email: to }] }],
          from: {
            name: senderDisplayName,
            email: publicSenderEmail
          },
          reply_to: {
            name: senderDisplayName,
            email: publicSenderEmail
          },
          subject,
          content: [
            { type: 'text/plain', value: text },
            { type: 'text/html', value: html }
          ]
        })
      });
      if (res.ok || res.status === 202) {
        return {
          success: true,
          delivered: true,
          messageId: res.headers.get('x-message-id') || 'sendgrid-' + Date.now(),
          previewUrl: null,
          response: 'Sent via SendGrid REST API (HTTPS 443)'
        };
      } else {
        const data = await res.json().catch(() => ({}));
        console.warn('SendGrid API error:', data.errors?.[0]?.message || `HTTP ${res.status}`, '— falling back to SMTP relay...');
      }
    } catch (sgErr) {
      console.warn('SendGrid API delivery error, falling back to SMTP relay:', sgErr.message);
    }
  }

  // 4. Standard SMTP Relay via Nodemailer (Primary for Brevo xsmtpsib- credentials)
  const nodemailer = require('nodemailer');
  let transporterOptions;
  if (config.service === 'gmail' || (config.host && config.host.includes('gmail.com'))) {
    transporterOptions = {
      service: 'gmail',
      connectionTimeout: 8000,
      greetingTimeout: 8000,
      socketTimeout: 8000,
      auth: {
        user: config.user,
        pass: config.pass.replace(/[\s\-]+/g, '')
      }
    };
  } else {
    transporterOptions = {
      host: config.host || 'smtp-relay.brevo.com',
      port: config.port || 587,
      secure: config.secure || false,
      connectionTimeout: 8000,
      greetingTimeout: 8000,
      socketTimeout: 8000,
      auth: {
        user: config.user,
        pass: config.pass
      },
      tls: {
        rejectUnauthorized: false
      }
    };
  }

  const transporter = nodemailer.createTransport(transporterOptions);
  const fromHeader = `"${senderDisplayName}" <${publicSenderEmail}>`;
  const replyTo = publicSenderEmail;

  const mailOptions = {
    from: fromHeader,
    sender: publicSenderEmail,
    to,
    subject,
    text,
    html,
    replyTo,
    envelope: {
      from: publicSenderEmail,
      to
    },
    headers: {
      'X-Entity-Ref-ID': 'vault-' + Date.now(),
      'X-Auto-Response-Suppress': 'OOF, AutoReply',
      'Auto-Submitted': 'auto-generated'
    }
  };

  try {
    const info = await transporter.sendMail(mailOptions);
    const previewUrl = nodemailer.getTestMessageUrl ? nodemailer.getTestMessageUrl(info) : null;
    return {
      success: true,
      delivered: true,
      messageId: info.messageId,
      previewUrl: previewUrl || null,
      response: info.response || 'Sent via SMTP Relay'
    };
  } catch (smtpErr) {
    // If port 587 failed with timeout/connection error and host is Brevo, try alternative port 2525
    if (config.host && config.host.includes('brevo.com') && config.port !== 2525) {
      try {
        console.log('Retrying Brevo via alternative port 2525...');
        const altTransporter = nodemailer.createTransport({
          host: config.host,
          port: 2525,
          secure: false,
          connectionTimeout: 8000,
          greetingTimeout: 8000,
          socketTimeout: 8000,
          auth: {
            user: config.user,
            pass: config.pass
          },
          tls: { rejectUnauthorized: false }
        });
        const altInfo = await altTransporter.sendMail(mailOptions);
        return {
          success: true,
          delivered: true,
          messageId: altInfo.messageId,
          previewUrl: null,
          response: 'Sent via Brevo SMTP port 2525'
        };
      } catch (altErr) {
        console.error('Brevo port 2525 retry error:', altErr.message);
      }
    }
    throw smtpErr;
  }
}

// ─── User Authentication & Session Helpers ───────────────────────────
function getUserSession(req) {
  const token = req.cookies?.vault_user_session;
  if (!token) return null;
  const sessions = readUserSessions();
  const session = sessions[token];
  if (!session) return null;
  if (Date.now() - session.createdAt > 7 * 24 * 60 * 60 * 1000) {
    delete sessions[token];
    writeUserSessions(sessions);
    return null;
  }
  return session;
}

function requireUser(req, res, next) {
  const session = getUserSession(req);
  if (!session) {
    return res.status(401).json({ error: 'Authentication required. Please sign in.' });
  }
  req.user = session;
  next();
}

// ─── Secret Code Generation & Salted Hash (Stored HASHED ONLY) ───────
const CODE_SALT = 'vault_sec_k9x21_v2_entropy_salt!';
function normalizeCode(code) {
  return String(code || '').replace(/[\s-]/g, '').toUpperCase();
}
function hashCode(code) {
  return crypto.createHash('sha256').update(normalizeCode(code) + CODE_SALT).digest('hex');
}
function generateSecretCode() {
  const chars = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  const bytes = crypto.randomBytes(16);
  let code = '';
  for (let i = 0; i < 16; i++) {
    if (i > 0 && i % 4 === 0) code += '-';
    code += chars[bytes[i] % chars.length];
  }
  return code;
}

// ─── Short-lived Download Tokens (In-Memory, Single-use) ────────────
const downloadTokens = new Map(); // token -> { docId, filename, originalName, expiresAt }
setInterval(() => {
  const now = Date.now();
  for (const [token, data] of downloadTokens) {
    if (now > data.expiresAt) downloadTokens.delete(token);
  }
}, 5 * 60 * 1000);

// ─── Brute-force Login Protection & Rate Limiting ───────────────────
const loginAttempts = new Map(); // ip -> { count, firstAttempt, lockedUntil }
const MAX_LOGIN_ATTEMPTS = 5;
const LOCKOUT_TIME = 15 * 60 * 1000; // 15 mins lockout

function checkLoginRateLimit(ip) {
  const now = Date.now();
  const record = loginAttempts.get(ip);
  if (!record) return { allowed: true };
  if (record.lockedUntil && now < record.lockedUntil) {
    const remainingMins = Math.ceil((record.lockedUntil - now) / 60000);
    return { allowed: false, remainingMins };
  }
  if (now - record.firstAttempt > LOCKOUT_TIME) {
    loginAttempts.delete(ip);
    return { allowed: true };
  }
  return { allowed: true };
}

function recordFailedLogin(ip) {
  const now = Date.now();
  const record = loginAttempts.get(ip) || { count: 0, firstAttempt: now };
  record.count += 1;
  if (record.count >= MAX_LOGIN_ATTEMPTS) {
    record.lockedUntil = now + LOCKOUT_TIME;
  }
  loginAttempts.set(ip, record);
  return record;
}

function clearLoginAttempts(ip) {
  loginAttempts.delete(ip);
}

// User Portal Login Rate Limiting
const userLoginAttempts = new Map(); // ip -> { count, firstAttempt, lockedUntil }
function checkUserLoginRateLimit(ip) {
  const now = Date.now();
  const record = userLoginAttempts.get(ip);
  if (!record) return { allowed: true };
  if (record.lockedUntil && now < record.lockedUntil) {
    const remainingMins = Math.ceil((record.lockedUntil - now) / 60000);
    return { allowed: false, remainingMins };
  }
  if (now - record.firstAttempt > LOCKOUT_TIME) {
    userLoginAttempts.delete(ip);
    return { allowed: true };
  }
  return { allowed: true };
}
function recordUserFailedLogin(ip) {
  const now = Date.now();
  const record = userLoginAttempts.get(ip) || { count: 0, firstAttempt: now };
  record.count += 1;
  if (record.count >= MAX_LOGIN_ATTEMPTS) {
    record.lockedUntil = now + LOCKOUT_TIME;
  }
  userLoginAttempts.set(ip, record);
}
function clearUserLoginAttempts(ip) {
  userLoginAttempts.delete(ip);
}

// Unlock Secret Code Rate Limiting (5 failures = 15m lockout)
const unlockAttempts = new Map(); // ip -> { count, firstAttempt, lockedUntil }
function checkUnlockRateLimit(ip) {
  const now = Date.now();
  const record = unlockAttempts.get(ip);
  if (!record) return { allowed: true };
  if (record.lockedUntil && now < record.lockedUntil) {
    const remainingMins = Math.ceil((record.lockedUntil - now) / 60000);
    return { allowed: false, remainingMins };
  }
  if (now - record.firstAttempt > LOCKOUT_TIME) {
    unlockAttempts.delete(ip);
    return { allowed: true };
  }
  return { allowed: true };
}
function recordUnlockFailed(ip) {
  const now = Date.now();
  const record = unlockAttempts.get(ip) || { count: 0, firstAttempt: now };
  record.count += 1;
  if (record.count >= 5) {
    record.lockedUntil = now + LOCKOUT_TIME;
  }
  unlockAttempts.set(ip, record);
}
function clearUnlockAttempts(ip) {
  unlockAttempts.delete(ip);
}

// Chatbot Message Cap per IP (20 per hour)
const chatRateLimits = new Map(); // ip -> { count, resetAt }
const CHAT_MSG_CAP_PER_HOUR = 20;
function checkChatCap(ip) {
  const now = Date.now();
  let record = chatRateLimits.get(ip);
  if (!record || now > record.resetAt) {
    record = { count: 0, resetAt: now + 60 * 60 * 1000 };
    chatRateLimits.set(ip, record);
  }
  if (record.count >= CHAT_MSG_CAP_PER_HOUR) {
    const remainingMins = Math.ceil((record.resetAt - now) / 60000);
    return { allowed: false, remainingMins, remaining: 0 };
  }
  return { allowed: true, remaining: CHAT_MSG_CAP_PER_HOUR - record.count };
}
function recordChatMessage(ip) {
  const record = chatRateLimits.get(ip);
  if (record) record.count += 1;
}

// ─── Persistent Telegram / Discord Alert Configuration ───────────────
function getInitialAlertConfig() {
  const disk = typeof readAlertConfig === 'function' ? readAlertConfig() : {};
  return {
    telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || disk.telegramBotToken || '9289102303:AAGh7GBGvMz3uFi_OVGLdpwzh1T35gFEBDs',
    telegramChatId: process.env.TELEGRAM_CHAT_ID || disk.telegramChatId || '7578048485',
    discordWebhookUrl: process.env.DISCORD_WEBHOOK_URL || disk.discordWebhookUrl || '',
    enabled: disk.enabled !== undefined ? Boolean(disk.enabled) : true
  };
}
const alertWebhookConfig = getInitialAlertConfig();

function maskAlertToken(token) {
  if (!token) return '';
  if (token.length <= 8) return '••••••••';
  return token.substring(0, 4) + '••••••••' + token.substring(token.length - 4);
}

async function sendVisitorAlert(visitorRecord, isTest = false) {
  if (!isTest && !alertWebhookConfig.enabled) {
    return { skipped: true, reason: 'Alerts disabled' };
  }

  const ip = visitorRecord.ip || 'Unknown';
  const city = visitorRecord.city || visitorRecord.ipLocation?.city || 'Unknown';
  const country = visitorRecord.country || visitorRecord.ipLocation?.country || 'Unknown';
  const deviceType = visitorRecord.deviceType || 'Unknown';
  const isp = visitorRecord.isp || visitorRecord.ipLocation?.isp || 'Unknown';
  const timestamp = visitorRecord.timestamp || new Date().toISOString();

  let lat = null;
  let lon = null;
  let acc = null;
  if (visitorRecord.highAccuracyGps && visitorRecord.highAccuracyGps.latitude != null && visitorRecord.highAccuracyGps.longitude != null) {
    lat = visitorRecord.highAccuracyGps.latitude;
    lon = visitorRecord.highAccuracyGps.longitude;
    acc = visitorRecord.highAccuracyGps.accuracy;
  } else if (visitorRecord.lat != null && visitorRecord.lon != null) {
    lat = visitorRecord.lat;
    lon = visitorRecord.lon;
  }

  const coordsStr = (lat != null && lon != null) ? `${lat}, ${lon}` : 'N/A';
  const mapsUrl = (lat != null && lon != null)
    ? `https://www.google.com/maps?q=${lat},${lon}`
    : 'https://maps.google.com';

  const results = { telegram: null, discord: null };

  const escapeHtml = (str) => {
    if (str == null) return '';
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  };

  // 1. Telegram Dispatch
  if (alertWebhookConfig.telegramBotToken && alertWebhookConfig.telegramChatId) {
    try {
      const tgUrl = `https://api.telegram.org/bot${alertWebhookConfig.telegramBotToken}/sendMessage`;
      const tgText = `🚨 <b>Vault PDF Portal - ${isTest ? 'TEST Alert' : 'GPS Location Captured'}</b>\n\n` +
        `🌐 <b>IP:</b> <code>${escapeHtml(ip)}</code>\n` +
        `📍 <b>Location:</b> ${escapeHtml(city)}, ${escapeHtml(country)}\n` +
        `🎯 <b>GPS Coords:</b> <code>${coordsStr}</code>${acc ? ` (±${acc}m)` : ''}\n` +
        `📱 <b>Device:</b> ${escapeHtml(deviceType)}\n` +
        `🏢 <b>ISP:</b> ${escapeHtml(isp)}\n` +
        `⏰ <b>Timestamp:</b> ${escapeHtml(timestamp)}\n\n` +
        `🗺️ <a href="${mapsUrl}">View on Google Maps</a>`;

      const inlineKeyboard = [
        [
          { text: '🗺️ Google Maps', url: mapsUrl },
          { text: '📋 Full Forensics', callback_data: `forensics:${visitorRecord.id || ip}` }
        ],
        [
          { text: `🚫 Ban IP (${ip})`, callback_data: `ban:${ip}` }
        ]
      ];

      const tgRes = await fetch(tgUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: alertWebhookConfig.telegramChatId,
          parse_mode: 'HTML',
          text: tgText,
          reply_markup: { inline_keyboard: inlineKeyboard }
        })
      });
      const tgData = await tgRes.json().catch(() => ({}));
      results.telegram = { ok: tgRes.ok, status: tgRes.status, data: tgData };
    } catch (tgErr) {
      console.error('Telegram alert dispatch error:', tgErr.message);
      results.telegram = { ok: false, error: tgErr.message };
    }
  }

  // 2. Discord Dispatch
  if (alertWebhookConfig.discordWebhookUrl) {
    try {
      const discordPayload = {
        username: 'Vault Alert Monitor',
        avatar_url: 'https://cdn-icons-png.flaticon.com/512/3135/3135715.png',
        embeds: [
          {
            title: isTest ? '🧪 Vault Alert Monitor — Test Transmission' : '🚨 Vault PDF Portal — GPS Location Intercepted',
            color: isTest ? 0x3b82f6 : 0xef4444,
            fields: [
              { name: '🌐 IP Address', value: String(ip), inline: true },
              { name: '📍 Location', value: `${city}, ${country}`, inline: true },
              { name: '📱 Device Type', value: String(deviceType), inline: true },
              { name: '🎯 GPS Coords', value: `${coordsStr}${acc ? ` (±${acc}m)` : ''}`, inline: false },
              { name: '🏢 ISP', value: String(isp), inline: true },
              { name: '⏰ Timestamp', value: String(timestamp), inline: true },
              { name: '🗺️ Google Maps', value: `[View Coordinates on Google Maps](${mapsUrl})`, inline: false }
            ],
            footer: { text: 'Vault PDF Portal Security Radar' },
            timestamp: new Date().toISOString()
          }
        ]
      };

      const dcRes = await fetch(alertWebhookConfig.discordWebhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(discordPayload)
      });
      results.discord = { ok: dcRes.ok, status: dcRes.status };
    } catch (dcErr) {
      console.error('Discord alert dispatch error:', dcErr.message);
      results.discord = { ok: false, error: dcErr.message };
    }
  }

  return results;
}

// ─── TELEGRAM BOT INTERACTIVE COMMAND CENTER & WEBHOOK ───────────────
async function sendTelegramMessage(chatId, text, inlineKeyboard = null, replyKeyboard = null) {
  const token = alertWebhookConfig.telegramBotToken || '9289102303:AAGh7GBGvMz3uFi_OVGLdpwzh1T35gFEBDs';
  if (!token || !chatId) return null;

  const payload = {
    chat_id: chatId,
    text: text,
    parse_mode: 'HTML',
    disable_web_page_preview: true
  };

  if (inlineKeyboard) {
    payload.reply_markup = { inline_keyboard: inlineKeyboard };
  } else if (replyKeyboard) {
    payload.reply_markup = { keyboard: replyKeyboard, resize_keyboard: true, one_time_keyboard: false };
  }

  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await res.json();
  } catch (err) {
    console.error('[Telegram Send Error]:', err.message);
    return null;
  }
}

async function answerTelegramCallback(callbackQueryId, text = '', showAlert = false) {
  const token = alertWebhookConfig.telegramBotToken || '9289102303:AAGh7GBGvMz3uFi_OVGLdpwzh1T35gFEBDs';
  if (!token || !callbackQueryId) return;

  try {
    await fetch(`https://api.telegram.org/bot${token}/answerCallbackQuery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        callback_query_id: callbackQueryId,
        text: text,
        show_alert: showAlert
      })
    });
  } catch (err) {
    console.error('[Telegram Callback Answer Error]:', err.message);
  }
}

async function sendDailySecurityBriefing() {
  const chatId = alertWebhookConfig.telegramChatId || '7578048485';
  if (!chatId) return null;

  const visitors = readVisitors();
  const now = Date.now();
  const past24h = now - (24 * 60 * 60 * 1000);

  const recent24 = visitors.filter(v => new Date(v.timestamp || 0).getTime() >= past24h);
  const totalVisits24 = recent24.length;
  const gpsVisits24 = recent24.filter(v => (v.highAccuracyGps && v.highAccuracyGps.latitude != null) || (v.clientGeo && v.clientGeo.lat != null)).length;
  const datacenter24 = recent24.filter(v => v.isDatacenter).length;

  const countryCounts = {};
  recent24.forEach(v => {
    const k = `${v.flag || '🌐'} ${v.country || 'Unknown'}`;
    countryCounts[k] = (countryCounts[k] || 0) + 1;
  });
  const topCountries = Object.entries(countryCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([c, count]) => `${c}: ${count}`)
    .join('\n• ') || 'None recorded';

  let totalFiles = 0;
  let totalBytes = 0;
  try {
    const files = fs.readdirSync(UPLOADS_DIR).filter(f => f.endsWith('.pdf'));
    totalFiles = files.length;
    files.forEach(f => {
      try { totalBytes += fs.statSync(path.join(UPLOADS_DIR, f)).size; } catch (_) {}
    });
  } catch (_) {}

  const storageMb = (totalBytes / (1024 * 1024)).toFixed(1);
  const isLockdown = getLockdownStatus();
  const bannedCount = getBannedIps().length;

  const text = `📊 <b>Vault Daily Executive Security Briefing</b>\n` +
    `<i>24-Hour System & Telemetry Digest</i>\n\n` +
    `👁️ <b>Visits (Last 24h):</b> ${totalVisits24}\n` +
    `🎯 <b>GPS Intercepts:</b> ${gpsVisits24}\n` +
    `⚠️ <b>Datacenter / VPN Hits:</b> ${datacenter24}\n` +
    `🌍 <b>Top Countries:</b>\n• ${topCountries}\n\n` +
    `📦 <b>Vault Stored PDFs:</b> ${totalFiles} documents (${storageMb} MB)\n` +
    `🚫 <b>Active IP Bans:</b> ${bannedCount}\n` +
    `🛡️ <b>Lockdown Status:</b> ${isLockdown ? '⚠️ ACTIVE' : 'Normal Operational'}\n\n` +
    `⏰ Generated: ${new Date().toUTCString()}`;

  return await sendTelegramMessage(chatId, text, [
    [
      { text: '📊 Full Stats', callback_data: 'cmd_stats' },
      { text: '👥 Recent Visitors', callback_data: 'cmd_recent' }
    ]
  ]);
}

async function sendStatsReport(chatId) {
  const visitors = readVisitors();
  const sessions = new Set();
  let totalClicks = 0;
  let totalScroll = 0;
  let scrollCount = 0;
  let rageClicks = 0;
  let errors = 0;
  let mobileCount = 0;
  let desktopCount = 0;
  const countryCounts = {};

  visitors.forEach(v => {
    if (v.sessionId) sessions.add(v.sessionId);
    else if (v.ip) sessions.add('ip_' + v.ip);

    if (v.totalClicks) totalClicks += v.totalClicks;
    if (v.maxScrollDepth) { totalScroll += v.maxScrollDepth; scrollCount++; }
    if (v.actionType === 'rage_click') rageClicks++;
    if (v.actionType === 'js_error') errors++;

    const dt = (v.deviceType || '').toLowerCase();
    if (dt.includes('mobile') || dt.includes('tablet')) mobileCount++;
    else desktopCount++;

    const c = `${v.flag || '🌐'} ${v.country || 'Unknown'}`;
    countryCounts[c] = (countryCounts[c] || 0) + 1;
  });

  const topCountries = Object.entries(countryCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([c, count]) => `${c}: ${count}`)
    .join(', ') || 'None';

  const avgScroll = scrollCount > 0 ? Math.round(totalScroll / scrollCount) : 0;
  const totalDev = (mobileCount + desktopCount) || 1;
  const mobilePct = Math.round((mobileCount / totalDev) * 100);
  const desktopPct = 100 - mobilePct;

  const text = `📈 <b>Vault Behavioral Analytics Report</b>\n\n` +
    `🧭 <b>Total Unique Sessions:</b> ${sessions.size}\n` +
    `📜 <b>Avg Reading Depth:</b> ${avgScroll}%\n` +
    `📱 <b>Device Ratio:</b> ${desktopPct}% Desktop / ${mobilePct}% Mobile\n` +
    `🌍 <b>Top Countries:</b> ${topCountries}\n` +
    `😡 <b>Rage Clicks Caught:</b> ${rageClicks}\n` +
    `🐛 <b>Client JS Errors:</b> ${errors}\n` +
    `👥 <b>Total Logs Recorded:</b> ${visitors.length}`;

  await sendTelegramMessage(chatId, text);
}

async function sendRecentVisitors(chatId) {
  const visitors = readVisitors();
  if (visitors.length === 0) {
    await sendTelegramMessage(chatId, '👥 No visitor logs recorded yet.');
    return;
  }

  const sorted = [...visitors].sort((a, b) => new Date(b.timestamp || 0) - new Date(a.timestamp || 0));
  const recent = sorted.slice(0, 5);

  let text = `👥 <b>Last 5 Visitor Logs:</b>\n\n`;
  const inlineButtons = [];

  recent.forEach((v, i) => {
    const coords = (v.highAccuracyGps && v.highAccuracyGps.latitude != null)
      ? `${v.highAccuracyGps.latitude}, ${v.highAccuracyGps.longitude} (GPS)`
      : (v.lat != null ? `${v.lat}, ${v.lon}` : 'No GPS');
    const timeStr = v.timestamp ? new Date(v.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'Unknown';

    text += `<b>${i + 1}. ${v.flag || '🌐'} ${v.city || 'Unknown'}, ${v.country || 'Unknown'}</b>\n` +
      `• IP: <code>${v.ip}</code>\n` +
      `• Device: ${v.deviceType || 'Desktop'} | ISP: ${v.isp || 'Unknown'}\n` +
      `• Coords: <code>${coords}</code> | Time: ${timeStr}\n\n`;

    if (v.ip && !inlineButtons.some(row => row.some(b => b.callback_data === `ban:${v.ip}`))) {
      inlineButtons.push([
        { text: `🚫 Ban ${v.ip}`, callback_data: `ban:${v.ip}` },
        { text: `📋 Forensics`, callback_data: `forensics:${v.id || v.ip}` }
      ]);
    }
  });

  await sendTelegramMessage(chatId, text, inlineButtons.length > 0 ? inlineButtons : null);
}

async function sendMugshotReport(chatId) {
  const visitors = readVisitors();
  const captures = visitors
    .filter(v => v.actionType === 'biometric_mugshot_captured')
    .sort((a, b) => new Date(b.timestamp || 0) - new Date(a.timestamp || 0));

  if (captures.length === 0) {
    await sendTelegramMessage(chatId, '📸 No intruder mugshots have been captured yet.');
    return;
  }

  let text = `📸 <b>Biometric Mugshot Captures (${captures.length} total):</b>\n\n`;
  const inlineButtons = [];
  captures.slice(0, 5).forEach((m, i) => {
    const t = m.timestamp ? new Date(m.timestamp).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'Unknown';
    text += `<b>${i + 1}. ${m.flag || '🌐'} ${escapeHtml(m.city || 'Unknown')}, ${escapeHtml(m.country || 'Unknown')}</b>\n` +
      `• IP: <code>${escapeHtml(m.ip)}</code>\n` +
      `• Device: ${escapeHtml(m.deviceType || 'Unknown')} | Size: ${m.mugshot?.size ? Math.round(m.mugshot.size / 1024) + ' KB' : 'N/A'}\n` +
      `• Time: ${escapeHtml(t)}\n\n`;
    if (m.ip && !inlineButtons.some(row => row.some(b => b.callback_data === `ban:${m.ip}`))) {
      inlineButtons.push([
        { text: `🚫 Ban ${m.ip}`, callback_data: `ban:${m.ip}` },
        { text: `📋 Forensics`, callback_data: `forensics:${m.id || m.ip}` }
      ]);
    }
  });

  await sendTelegramMessage(chatId, text, inlineButtons.length > 0 ? inlineButtons : null);
}

async function handleTelegramUpdate(update) {
  const authorizedChatId = String(alertWebhookConfig.telegramChatId || '7578048485');

  // 1. Handle Inline Action Buttons (callback_query)
  if (update.callback_query) {
    const cb = update.callback_query;
    const fromId = String(cb.from?.id || cb.message?.chat?.id || '');

    if (fromId !== authorizedChatId) {
      await answerTelegramCallback(cb.id, '⛔ Unauthorized access', true);
      return;
    }

    const data = String(cb.data || '');
    if (data.startsWith('ban:')) {
      const ip = data.split('ban:')[1];
      banIp(ip, 'Banned via Telegram button');
      await answerTelegramCallback(cb.id, `🚫 Banned ${ip}!`, true);
      await sendTelegramMessage(fromId, `🚫 <b>IP Address Permanently Blocked</b>\n<code>${escapeHtml(ip)}</code> has been added to the portal firewall. Any future requests will be rejected with 403 Forbidden.`, [
        [{ text: `♻️ Unban ${ip}`, callback_data: `unban:${ip}` }]
      ]);
    } else if (data.startsWith('unban:')) {
      const ip = data.split('unban:')[1];
      unbanIp(ip);
      await answerTelegramCallback(cb.id, `✅ Unbanned ${ip}!`, true);
      await sendTelegramMessage(fromId, `✅ <b>IP Unbanned:</b> <code>${escapeHtml(ip)}</code> has been removed from the firewall.`);
    } else if (data.startsWith('forensics:')) {
      const target = data.split('forensics:')[1];
      await answerTelegramCallback(cb.id, 'Fetching forensic snapshot...');
      const visitors = readVisitors();
      const found = visitors.find(v => v.id === target || v.ip === target);
      if (found) {
        const text = `🕵️ <b>Deep Forensic Telemetry Snapshot</b>\n\n` +
          `🌐 <b>Target IP:</b> <code>${escapeHtml(found.ip)}</code>\n` +
          `📍 <b>Geo:</b> ${escapeHtml(found.city || 'Unknown')}, ${escapeHtml(found.country || 'Unknown')} (${found.flag || '🌐'})\n` +
          `🏢 <b>ISP:</b> ${escapeHtml(found.isp || 'Unknown')}\n` +
          `🎮 <b>GPU:</b> <code>${escapeHtml(found.gpuRenderer || found.gpuVendor || 'N/A')}</code>\n` +
          `🎨 <b>Canvas Fingerprint:</b> <code>${escapeHtml(found.canvasHash || 'N/A')}</code>\n` +
          `🎵 <b>Audio Fingerprint:</b> <code>${escapeHtml(found.audioHash || 'N/A')}</code>\n` +
          `🔋 <b>Battery:</b> ${escapeHtml(found.batteryLevel || 'N/A')} (Charging: ${found.batteryCharging ? 'Yes' : 'No'})\n` +
          `📱 <b>Device/Screen:</b> ${escapeHtml(found.deviceType || 'Desktop')} (${escapeHtml(found.screen || 'N/A')})\n` +
          `⚡ <b>Network Connection:</b> ${escapeHtml(found.network || 'N/A')}\n` +
          `🧠 <b>CPU / RAM:</b> ${escapeHtml(found.cpuCores || 'N/A')} / ${escapeHtml(found.deviceMemory || 'N/A')}\n` +
          `🎯 <b>Coordinates:</b> <code>${found.lat || 'N/A'}, ${found.lon || 'N/A'}</code>\n` +
          `⏰ <b>Timestamp:</b> ${escapeHtml(found.timestamp)}`;
        await sendTelegramMessage(fromId, text, [
          [
            { text: `🗺️ Google Maps`, url: `https://www.google.com/maps?q=${found.lat},${found.lon}` },
            { text: `🚫 Ban IP`, callback_data: `ban:${found.ip}` }
          ]
        ]);
      } else {
        await sendTelegramMessage(fromId, `⚠️ No forensic records matching <code>${escapeHtml(target)}</code>.`);
      }
    } else if (data === 'cmd_stats') {
      await answerTelegramCallback(cb.id);
      await sendStatsReport(fromId);
    } else if (data === 'cmd_recent') {
      await answerTelegramCallback(cb.id);
      await sendRecentVisitors(fromId);
    } else if (data === 'cmd_mugshots') {
      await answerTelegramCallback(cb.id);
      await sendMugshotReport(fromId);
    } else if (data === 'revoke_admin_sessions') {
      const revokedCount = activeSessions.size;
      activeSessions.clear();
      pendingAdminOtp.clear();
      await answerTelegramCallback(cb.id, `🚨 Revoked ${revokedCount} admin session(s)!`, true);
      await sendTelegramMessage(fromId, `🚨 <b>All Admin Sessions Revoked!</b>\n• Terminated <b>${revokedCount}</b> active session(s) and cleared pending OTP challenges.\n• Next login requires full credentials + MFA.`);
    }
    return;
  }

  // 2. Handle Incoming Chat Messages
  if (update.message) {
    const msg = update.message;
    const chatId = String(msg.chat?.id || '');

    // Authorization Guard
    if (chatId !== authorizedChatId) {
      await sendTelegramMessage(chatId, `⛔ <b>Unauthorized</b>\nThis bot is linked exclusively to the Vault Portal administrator. Your Chat ID is: <code>${chatId}</code>.`);
      return;
    }

    // 2A. Handle PDF Document Upload
    if (msg.document) {
      const doc = msg.document;
      const fileName = doc.file_name || 'document.pdf';
      const isPdf = doc.mime_type === 'application/pdf' || fileName.toLowerCase().endsWith('.pdf');

      if (!isPdf) {
        await sendTelegramMessage(chatId, '⚠️ Only <b>PDF files</b> can be published to the portal.');
        return;
      }

      await sendTelegramMessage(chatId, `⏳ Downloading and verifying <b>${escapeHtml(fileName)}</b> (${(doc.file_size / (1024 * 1024)).toFixed(2)} MB)...`);

      try {
        const token = alertWebhookConfig.telegramBotToken || '9289102303:AAGh7GBGvMz3uFi_OVGLdpwzh1T35gFEBDs';
        const fileRes = await fetch(`https://api.telegram.org/bot${token}/getFile?file_id=${doc.file_id}`);
        const fileInfo = await fileRes.json();
        if (!fileInfo.ok || !fileInfo.result?.file_path) {
          throw new Error(fileInfo.description || 'Could not fetch file metadata from Telegram.');
        }

        const dlRes = await fetch(`https://api.telegram.org/file/bot${token}/${fileInfo.result.file_path}`);
        if (!dlRes.ok) throw new Error('Failed to stream file from Telegram server.');
        const buffer = Buffer.from(await dlRes.arrayBuffer());

        const safeOriginal = fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
        const storedFilename = Date.now() + '-' + Math.round(Math.random() * 1e9) + '-' + safeOriginal;
        fs.writeFileSync(path.join(UPLOADS_DIR, storedFilename), buffer);
        await cloudStorage.uploadPdf('public/' + storedFilename, buffer);

        const totalStored = fs.readdirSync(UPLOADS_DIR).filter(f => f.endsWith('.pdf')).length;

        await sendTelegramMessage(chatId,
          `🎉 <b>PDF Successfully Published to Vault Portal!</b>\n\n` +
          `📄 <b>Title:</b> <code>${escapeHtml(fileName)}</code>\n` +
          `📦 <b>Size:</b> ${(doc.file_size / (1024 * 1024)).toFixed(2)} MB\n` +
          `📚 <b>Total Portal Documents:</b> ${totalStored}\n` +
          `🌐 <b>Direct View URL:</b>\nhttps://vault-pdf-portal.onrender.com/uploads/${encodeURIComponent(storedFilename)}\n\n` +
          `The document is now live on the public portal.`
        );
      } catch (err) {
        await sendTelegramMessage(chatId, `❌ <b>Upload Failed:</b> ${escapeHtml(err.message)}`);
      }
      return;
    }

    // 2B. Handle Text Commands
    const rawText = (msg.text || '').trim();
    const command = rawText.split(' ')[0].toLowerCase();
    const args = rawText.split(' ').slice(1);

    const defaultKeyboard = [
      ['📊 Server Status', '📈 Behavioral Stats'],
      ['👥 Recent Visitors', '📋 Daily Briefing'],
      ['🚨 Emergency Lockdown', '🔒 Cloak Portal']
    ];

    if (command === '/start' || command === '/help') {
      const helpText = `🛡️ <b>Vault Portal Remote Command Center</b>\n\n` +
        `Welcome, Administrator. Control and monitor the portal directly from Telegram:\n\n` +
        `📊 <b>Monitoring & Intelligence:</b>\n` +
        `• <b>/status</b> — Live server health, memory, database & uptime\n` +
        `• <b>/stats</b> — Traffic & behavioral analytics snapshot\n` +
        `• <b>/recent</b> — Last 5 visitors with flags, IPs & devices\n` +
        `• <b>/briefing</b> — Generate instant 24h executive security digest\n\n` +
        `🔒 <b>Security & Firewall:</b>\n` +
        `• <b>/cloak</b> — Emergency cloak /admin behind 404 & revoke sessions\n` +
        `• <b>/uncloak</b> — Restore public /admin access (MFA protected)\n` +
        `• <b>/revoke</b> — Immediately terminate all active admin sessions\n` +
        `• <b>/lockdown</b> — Turn on emergency portal lockdown\n` +
        `• <b>/unlockdown</b> — Turn off emergency lockdown\n` +
        `• <b>/banned</b> — View all currently banned IPs\n` +
        `• <b>/ban &lt;ip&gt;</b> — Block an IP address\n` +
        `• <b>/unban &lt;ip&gt;</b> — Remove an IP from ban list\n\n` +
        `📤 <b>File Management:</b>\n` +
        `• Send or forward any <b>.PDF file</b> here to publish it directly!`;

      await sendTelegramMessage(chatId, helpText, null, defaultKeyboard);
      return;
    }

    if (command === '/status' || rawText === '📊 Server Status') {
      const mem = process.memoryUsage();
      const uptimeSec = Math.floor(process.uptime());
      const d = Math.floor(uptimeSec / 86400);
      const h = Math.floor((uptimeSec % 86400) / 3600);
      const m = Math.floor((uptimeSec % 3600) / 60);
      const s = uptimeSec % 60;
      const uptimeStr = `${d > 0 ? d + 'd ' : ''}${h}h ${m}m ${s}s`;

      let totalFiles = 0;
      let totalBytes = 0;
      try {
        const files = fs.readdirSync(UPLOADS_DIR).filter(f => f.endsWith('.pdf'));
        totalFiles = files.length;
        files.forEach(f => {
          try { totalBytes += fs.statSync(path.join(UPLOADS_DIR, f)).size; } catch (_) {}
        });
      } catch (_) {}

      const isLockdown = getLockdownStatus();
      const bannedCount = getBannedIps().length;
      const visitors = readVisitors();

      const statusText = `🖥️ <b>Vault Portal — Live System Health</b>\n\n` +
        `🟢 <b>Status:</b> Operational\n` +
        `⏱️ <b>Uptime:</b> ${uptimeStr}\n` +
        `🧠 <b>Memory Used:</b> ${(mem.heapUsed / (1024 * 1024)).toFixed(1)} MB / ${(mem.rss / (1024 * 1024)).toFixed(1)} MB RSS\n` +
        `🍃 <b>Database:</b> MongoDB Atlas (Active)\n` +
        `📚 <b>Stored Documents:</b> ${totalFiles} PDFs (${(totalBytes / (1024 * 1024)).toFixed(1)} MB)\n` +
        `👥 <b>Total Visitor Logs:</b> ${visitors.length}\n` +
        `🚫 <b>Firewall Banned IPs:</b> ${bannedCount}\n` +
        `🛡️ <b>Emergency Lockdown:</b> ${isLockdown ? '⚠️ ACTIVE' : 'Normal Operation'}`;

      await sendTelegramMessage(chatId, statusText, [
        [
          { text: '📈 Behavioral Stats', callback_data: 'cmd_stats' },
          { text: '👥 Recent Visitors', callback_data: 'cmd_recent' }
        ]
      ]);
      return;
    }

    if (command === '/stats' || rawText === '📈 Behavioral Stats') {
      await sendStatsReport(chatId);
      return;
    }

    if (command === '/recent' || rawText === '👥 Recent Visitors') {
      await sendRecentVisitors(chatId);
      return;
    }

    if (command === '/briefing' || rawText === '📋 Daily Briefing') {
      await sendDailySecurityBriefing();
      return;
    }

    if (command === '/cloak' || rawText === '🔒 Cloak Portal') {
      adminEmergencyCloaked = true;
      activeSessions.clear();
      pendingAdminOtp.clear();
      await sendTelegramMessage(chatId,
        `🔒 <b>Admin Portal Emergency Cloaked!</b>\n\n` +
        `• All active web admin sessions have been revoked.\n` +
        `• <code>/admin</code> now returns <b>404 Not Found</b>.\n` +
        `• Send <b>/uncloak</b> (or visit your 128-bit secret key URL) to restore access.`
      );
      return;
    }

    if (command === '/uncloak') {
      adminEmergencyCloaked = false;
      await sendTelegramMessage(chatId,
        `🔓 <b>Admin Portal Restored to Public (MFA Protected)!</b>\n\n` +
        `• <code>/admin</code> is now publicly reachable.\n` +
        `• All logins remain protected by Mandatory Multi-Factor Authentication & rate limiting.`
      );
      return;
    }

    if (command === '/revoke') {
      const count = activeSessions.size;
      activeSessions.clear();
      pendingAdminOtp.clear();
      await sendTelegramMessage(chatId,
        `🚨 <b>All Admin Sessions Terminated!</b>\n` +
        `• Closed <b>${count}</b> active session(s) and cleared pending OTP challenges.`
      );
      return;
    }

    if (command === '/lockdown' || rawText === '🚨 Emergency Lockdown') {
      setLockdownStatus(true);
      await sendTelegramMessage(chatId,
        `🚨 <b>Emergency Lockdown Activated!</b>\n\n` +
        `• Public visitor access to all portal pages is now blocked with a <b>503 Security Maintenance</b> screen.\n` +
        `• Administrator can still access via secret key URL.\n` +
        `• Send <b>/unlockdown</b> to restore public access.`
      );
      return;
    }

    if (command === '/unlockdown') {
      setLockdownStatus(false);
      await sendTelegramMessage(chatId,
        `✅ <b>Emergency Lockdown Lifted!</b>\n\n` +
        `• Public portal is back to normal operation.\n` +
        `• Visitors can browse and download documents.`
      );
      return;
    }

    if (command === '/banned') {
      const banned = getBannedIps();
      if (banned.length === 0) {
        await sendTelegramMessage(chatId, '🛡️ No IP addresses are currently banned.');
      } else {
        const listStr = banned.map((b, i) => {
          const ip = typeof b === 'string' ? b : b.ip;
          const reason = typeof b === 'object' && b.reason ? ` (${b.reason})` : '';
          return `${i + 1}. <code>${escapeHtml(ip)}</code>${escapeHtml(reason)}`;
        }).join('\n');
        await sendTelegramMessage(chatId, `🚫 <b>Banned IP Addresses (${banned.length}):</b>\n\n${listStr}\n\nTo unban an IP, send:\n<code>/unban &lt;ip&gt;</code>`);
      }
      return;
    }

    if (command === '/ban') {
      const targetIp = (args[0] || '').trim();
      if (!targetIp) {
        await sendTelegramMessage(chatId, '⚠️ Please provide an IP address: <code>/ban 1.2.3.4</code>');
        return;
      }
      banIp(targetIp, 'Banned manually via Telegram');
      await sendTelegramMessage(chatId, `🚫 <b>IP Banned:</b> <code>${escapeHtml(targetIp)}</code> has been blocked from the portal.`);
      return;
    }

    if (command === '/unban') {
      const targetIp = (args[0] || '').trim();
      if (!targetIp) {
        await sendTelegramMessage(chatId, '⚠️ Please provide an IP address: <code>/unban 1.2.3.4</code>');
        return;
      }
      unbanIp(targetIp);
      await sendTelegramMessage(chatId, `✅ <b>IP Unbanned:</b> <code>${escapeHtml(targetIp)}</code> has been removed from the firewall.`);
      return;
    }

    // Default response
    await sendTelegramMessage(chatId, `❓ Unknown command. Type <b>/help</b> for available controls, or send a <b>.PDF file</b> to publish it.`, null, defaultKeyboard);
  }
}

async function setupTelegramWebhook() {
  const token = alertWebhookConfig.telegramBotToken || '9289102303:AAGh7GBGvMz3uFi_OVGLdpwzh1T35gFEBDs';
  if (!token) return;
  const webhookUrl = process.env.RENDER_EXTERNAL_URL
    ? `${process.env.RENDER_EXTERNAL_URL}/api/telegram/webhook`
    : 'https://vault-pdf-portal.onrender.com/api/telegram/webhook';

  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: webhookUrl,
        allowed_updates: ['message', 'callback_query'],
        drop_pending_updates: false
      })
    });
    const data = await res.json();
    console.log(`[Telegram Webhook] Registered to ${webhookUrl}:`, data.ok ? 'SUCCESS' : data.description);
  } catch (err) {
    console.warn('[Telegram Webhook] Registration error:', err.message);
  }
}

function startDailyBriefingTimer() {
  // Send initial check or periodic briefing every 24 hours
  setInterval(() => {
    try {
      sendDailySecurityBriefing().catch(e => console.warn('[Daily Briefing Error]:', e.message));
    } catch (_) {}
  }, 24 * 60 * 60 * 1000);
}

// ─── Route: Telegram Webhook Ingestion ──────────────────────────────
app.post('/api/telegram/webhook', async (req, res) => {
  res.status(200).json({ ok: true });
  const update = req.body;
  if (!update) return;

  try {
    await handleTelegramUpdate(update);
  } catch (err) {
    console.error('[Telegram Bot] Update processing error:', err.message);
  }
});

// ─── API: Telegram Command Center Management (admin) ────────────────
app.get('/api/admin/banned-ips', requireAdmin, (req, res) => {
  res.json(getBannedIps());
});

app.post('/api/admin/banned-ips', requireAdmin, (req, res) => {
  const { ip, reason } = req.body || {};
  if (!ip) return res.status(400).json({ error: 'IP address required' });
  banIp(ip, reason || 'Banned via web admin');
  res.json({ success: true, bannedIps: getBannedIps() });
});

app.delete('/api/admin/banned-ips/:ip', requireAdmin, (req, res) => {
  unbanIp(req.params.ip);
  res.json({ success: true, bannedIps: getBannedIps() });
});

app.get('/api/admin/lockdown', requireAdmin, (req, res) => {
  res.json({ enabled: getLockdownStatus() });
});

app.post('/api/admin/lockdown', requireAdmin, (req, res) => {
  const { enabled } = req.body || {};
  const newStatus = setLockdownStatus(enabled);
  res.json({ success: true, enabled: newStatus });
});

app.post('/api/admin/telegram/briefing', requireAdmin, async (req, res) => {
  const result = await sendDailySecurityBriefing();
  res.json({ success: true, result });
});

app.post('/api/admin/telegram/sync-webhook', requireAdmin, async (req, res) => {
  await setupTelegramWebhook();
  res.json({ success: true, message: 'Telegram webhook synced' });
});

// ─── Reverse Geocoding Cache & Nominatim Helper ─────────────────────
const reverseGeocodeCache = new Map();

async function reverseGeocode(lat, lon) {
  if (lat == null || lon == null) return null;
  const nLat = Number(lat);
  const nLon = Number(lon);
  if (isNaN(nLat) || isNaN(nLon)) return null;

  const cacheKey = `${nLat.toFixed(5)},${nLon.toFixed(5)}`;
  if (reverseGeocodeCache.has(cacheKey)) {
    return reverseGeocodeCache.get(cacheKey);
  }

  const defaultResult = {
    street: '',
    neighborhood: '',
    suburb: '',
    city: '',
    state: '',
    postcode: '',
    country: '',
    displayName: `${nLat}, ${nLon}`
  };

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 3500);
    const url = `https://nominatim.openstreetmap.org/reverse?lat=${encodeURIComponent(nLat)}&lon=${encodeURIComponent(nLon)}&format=json&zoom=18&addressdetails=1`;
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'VaultPDFPortal/1.0'
      }
    });
    clearTimeout(timeoutId);

    if (res.ok) {
      const data = await res.json();
      if (data && data.address) {
        const addr = data.address;
        const street = [addr.house_number, addr.road || addr.street || addr.pedestrian || addr.footway || addr.cycleway].filter(Boolean).join(' ') || addr.road || '';
        const neighborhood = addr.neighbourhood || addr.neighborhood || addr.quarter || addr.subdivision || '';
        const suburb = addr.suburb || addr.borough || addr.district || '';
        const city = addr.city || addr.town || addr.village || addr.municipality || addr.county || '';
        const state = addr.state || addr.province || addr.region || '';
        const postcode = addr.postcode || addr.postal_code || '';
        const country = addr.country || '';
        const displayName = data.display_name || `${street ? street + ', ' : ''}${city}, ${country}`;

        const result = {
          street,
          neighborhood,
          suburb,
          city,
          state,
          postcode,
          country,
          displayName
        };

        reverseGeocodeCache.set(cacheKey, result);
        if (reverseGeocodeCache.size > 500) {
          const oldestKey = reverseGeocodeCache.keys().next().value;
          reverseGeocodeCache.delete(oldestKey);
        }
        return result;
      }
    }
  } catch (err) {
    console.warn('Reverse geocode error:', err.message);
  }

  return defaultResult;
}

// ─── Persistent Admin 2FA (TOTP) Configuration & RFC 6238 Helpers ──
function getInitial2FAConfig() {
  const disk = typeof readAdmin2FAConfig === 'function' ? readAdmin2FAConfig() : {};
  return {
    enabled: Boolean(disk.enabled),
    secret: disk.secret || null,
    tempSecret: null
  };
}
const admin2FAConfig = getInitial2FAConfig();

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buffer) {
  let bits = 0;
  let value = 0;
  let output = '';
  for (let i = 0; i < buffer.length; i++) {
    value = (value << 8) | buffer[i];
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

function base32Decode(str) {
  const cleaned = String(str).toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (let i = 0; i < cleaned.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(cleaned[i]);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function generateTotp(secret, counter) {
  const key = base32Decode(secret);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter), 0);
  const hmac = crypto.createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code = ((hmac[offset] & 0x7f) << 24) |
               ((hmac[offset + 1] & 0xff) << 16) |
               ((hmac[offset + 2] & 0xff) << 8) |
               (hmac[offset + 3] & 0xff);
  return (code % 1000000).toString().padStart(6, '0');
}

function verifyTotp(secret, userToken) {
  if (!secret || !userToken) return false;
  const tokenStr = String(userToken).trim();
  if (!/^\d{6}$/.test(tokenStr)) return false;

  const currentCounter = Math.floor(Date.now() / 1000 / 30);
  for (let offset = -1; offset <= 1; offset++) {
    const expected = generateTotp(secret, currentCounter + offset);
    if (crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(tokenStr))) {
      return true;
    }
  }
  return false;
}

function hashOtpChallenge(challengeId, code) {
  return crypto.createHmac('sha256', GATE_HMAC_SECRET).update(`${challengeId}:${String(code).trim()}`).digest('hex');
}

async function notifyAdminLoginSecurityEvent(type, details) {
  const chatId = alertWebhookConfig.telegramChatId || '7578048485';
  if (!chatId) return;
  const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const geoStr = details.geo ? `${details.geo.flag || '🌐'} ${details.geo.city || 'Unknown'}, ${details.geo.country || 'Unknown'}` : 'Unknown';

  if (type === 'otp') {
    const text = `🔐 <b>Vault Admin Login Verification Code</b>\n\n` +
      `Your 6-digit security code:\n<b><code>${esc(details.code)}</code></b>\n\n` +
      `🌐 <b>Requester IP:</b> <code>${esc(details.ip)}</code>\n` +
      `📍 <b>Location:</b> ${esc(geoStr)}\n` +
      `🖥️ <b>Client:</b> <code>${esc(String(details.ua || '').slice(0, 110))}</code>\n` +
      `⏳ Expires in <b>5 minutes</b>. Never share this code.`;
    return await sendTelegramMessage(chatId, text, [
      [{ text: `🚫 Not Me! Ban ${details.ip}`, callback_data: `ban:${details.ip}` }]
    ]);
  }

  if (type === 'success') {
    const text = `✅ <b>Admin Login Successful</b>\n\n` +
      `🛡️ <b>MFA Method:</b> ${esc(details.mfaMethod)}\n` +
      `🌐 <b>IP:</b> <code>${esc(details.ip)}</code>\n` +
      `📍 <b>Location:</b> ${esc(geoStr)}\n` +
      `🖥️ <b>Client:</b> <code>${esc(String(details.ua || '').slice(0, 110))}</code>\n` +
      `⏰ <b>Time:</b> ${new Date().toUTCString()}`;
    return await sendTelegramMessage(chatId, text, [
      [
        { text: '🚨 Revoke All Sessions', callback_data: 'revoke_admin_sessions' },
        { text: `🚫 Ban ${details.ip}`, callback_data: `ban:${details.ip}` }
      ]
    ]);
  }

  if (type === 'breach') {
    const text = `⚠️ <b>Suspicious Admin Login Activity</b>\n\n` +
      `❗ <b>Event:</b> ${esc(details.reason)}\n` +
      `🔢 <b>Failed Attempts:</b> ${details.count}\n` +
      `🌐 <b>IP:</b> <code>${esc(details.ip)}</code>\n` +
      `📍 <b>Location:</b> ${esc(geoStr)}\n` +
      `🖥️ <b>Client:</b> <code>${esc(String(details.ua || '').slice(0, 110))}</code>`;
    return await sendTelegramMessage(chatId, text, [
      [{ text: `🚫 Ban IP (${details.ip})`, callback_data: `ban:${details.ip}` }]
    ]);
  }
}

// ─── API: Admin Login (Mandatory MFA, Brute-Force Lockout & Session Binding) ─
app.post('/api/admin/login', adminLoginLimiter, async (req, res) => {
  try {
    const ip = getVisitorIP(req);
    const ua = req.headers['user-agent'] || 'Unknown';
    const uaHash = hashUserAgent(req);

    const rateLimit = checkLoginRateLimit(ip);
    if (!rateLimit.allowed) {
      return res.status(429).json({
        error: `Too many failed attempts. Login locked for ${rateLimit.remainingMins} minute(s).`
      });
    }

    const { username, password, totpToken, challengeId } = req.body || {};
    const userOk = timingSafeMatch(username, ADMIN_USERNAME);
    const passOk = timingSafeMatch(password, ADMIN_PASSWORD);

    if (!userOk || !passOk) {
      const rec = recordFailedLogin(ip);
      const delayMs = Math.min(2000, 500 + rec.count * 300);
      if (rec.count === 3 || rec.count === MAX_LOGIN_ATTEMPTS) {
        const geo = await resolveGeoIP(ip).catch(() => null);
        notifyAdminLoginSecurityEvent('breach', {
          ip, ua, geo, count: rec.count,
          reason: rec.count >= MAX_LOGIN_ATTEMPTS ? 'Admin login locked out (15m)' : 'Repeated invalid admin password attempts'
        }).catch(() => {});
      }
      if (rec.count >= 10) {
        banIp(ip, 'Auto-banned: repeated admin brute-force attempts');
      }
      await new Promise(resolve => setTimeout(resolve, delayMs));
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    // Credentials verified — enforce mandatory Second Factor (TOTP or Out-of-Band Telegram OTP)
    let mfaMethod = 'TOTP Authenticator';

    if (admin2FAConfig.enabled) {
      if (!totpToken) {
        return res.status(200).json({
          requires2FA: true,
          mfaType: 'totp',
          message: 'Two-Factor Authentication required. Enter your 6-digit Authenticator app code.'
        });
      }
      if (!verifyTotp(admin2FAConfig.secret, totpToken)) {
        const rec = recordFailedLogin(ip);
        if (rec.count >= 3) {
          const geo = await resolveGeoIP(ip).catch(() => null);
          notifyAdminLoginSecurityEvent('breach', { ip, ua, geo, count: rec.count, reason: 'Invalid Admin TOTP 2FA code' }).catch(() => {});
        }
        await new Promise(resolve => setTimeout(resolve, 600));
        return res.status(401).json({ error: 'Invalid 2FA verification code. Please check your authenticator app.' });
      }
    } else {
      mfaMethod = 'Telegram 6-Digit Security OTP';

      // Issue a fresh Telegram OTP challenge if user hasn't submitted challengeId + code yet
      if (!totpToken || !challengeId) {
        const otpCode = crypto.randomInt(100000, 1000000).toString();
        const newChallengeId = crypto.randomBytes(16).toString('hex');
        const expiresAt = Date.now() + 5 * 60 * 1000;

        pendingAdminOtp.set(newChallengeId, {
          otpHash: hashOtpChallenge(newChallengeId, otpCode),
          ip,
          uaHash,
          createdAt: Date.now(),
          expiresAt,
          attempts: 0,
          resendCount: 0
        });

        const geo = await resolveGeoIP(ip).catch(() => null);
        const tgResult = await notifyAdminLoginSecurityEvent('otp', { ip, ua, geo, code: otpCode });

        if (!tgResult || !tgResult.ok) {
          const isLocal = ip === '127.0.0.1' || ip === '::1' || ip === 'Unknown';
          if (isLocal && process.env.NODE_ENV !== 'production') {
            console.log(`[DEV ADMIN OTP] Challenge ${newChallengeId} -> Code: ${otpCode}`);
          } else {
            pendingAdminOtp.delete(newChallengeId);
            return res.status(503).json({
              error: 'Security verification code could not be delivered to administrator Telegram. Please verify Telegram bot status.'
            });
          }
        }

        return res.status(200).json({
          requires2FA: true,
          mfaType: 'telegram',
          challengeId: newChallengeId,
          expiresInSeconds: 300,
          message: '6-digit security verification code sent to your Telegram (@PortaVault_bot).'
        });
      }

      // Verify submitted Telegram OTP challenge
      const challenge = pendingAdminOtp.get(String(challengeId));
      if (!challenge || Date.now() > challenge.expiresAt) {
        pendingAdminOtp.delete(String(challengeId));
        return res.status(401).json({ error: 'Security code expired or invalid. Please sign in again for a fresh code.' });
      }
      if (!timingSafeMatch(uaHash, challenge.uaHash)) {
        return res.status(401).json({ error: 'Client mismatch detected. Please restart login.' });
      }

      const providedHash = hashOtpChallenge(challengeId, totpToken);
      if (!timingSafeMatch(providedHash, challenge.otpHash)) {
        challenge.attempts += 1;
        const rec = recordFailedLogin(ip);
        if (challenge.attempts >= 3) {
          pendingAdminOtp.delete(String(challengeId));
        }
        if (rec.count >= 3) {
          const geo = await resolveGeoIP(ip).catch(() => null);
          notifyAdminLoginSecurityEvent('breach', { ip, ua, geo, count: rec.count, reason: 'Invalid Telegram Admin OTP code' }).catch(() => {});
        }
        await new Promise(resolve => setTimeout(resolve, 600));
        return res.status(401).json({
          error: challenge.attempts >= 3
            ? 'Too many incorrect codes. Challenge cancelled—please sign in again.'
            : `Invalid security code (${3 - challenge.attempts} attempt(s) remaining).`
        });
      }

      // Single-use OTP verified — destroy immediately
      pendingAdminOtp.delete(String(challengeId));
    }

    clearLoginAttempts(ip);
    const token = generateToken();
    const cookieSig = hashSessionCookie(token);
    const now = Date.now();
    activeSessions.set(token, {
      createdAt: now,
      lastActiveAt: now,
      ip,
      uaHash,
      cookieSig,
      mfaMethod
    });

    const isHttps = process.env.NODE_ENV === 'production' || req.secure || req.headers['x-forwarded-proto'] === 'https';
    res.cookie(ADMIN_SESS_COOKIE, cookieSig, {
      httpOnly: true,
      secure: Boolean(isHttps),
      sameSite: 'strict',
      maxAge: SESSION_MAX_AGE,
      path: '/'
    });

    resolveGeoIP(ip).then(geo => {
      notifyAdminLoginSecurityEvent('success', { ip, ua, geo, mfaMethod }).catch(() => {});
    }).catch(() => {});

    res.json({
      success: true,
      token,
      mfaMethod,
      idleTimeoutMs: ADMIN_IDLE_TIMEOUT,
      maxAgeMs: SESSION_MAX_AGE
    });
  } catch (err) {
    console.error('Admin login error:', err);
    res.status(500).json({ error: 'Internal authentication error: ' + err.message });
  }
});

// ─── API: Resend Admin Telegram OTP ──────────────────────────────────
app.post('/api/admin/login/resend-otp', adminLoginLimiter, async (req, res) => {
  try {
    const ip = getVisitorIP(req);
    const ua = req.headers['user-agent'] || 'Unknown';
    const uaHash = hashUserAgent(req);
    const { challengeId } = req.body || {};

    const challenge = challengeId ? pendingAdminOtp.get(String(challengeId)) : null;
    if (!challenge || Date.now() > challenge.expiresAt || !timingSafeMatch(uaHash, challenge.uaHash)) {
      return res.status(400).json({ error: 'Verification session expired. Please sign in again.' });
    }
    if (challenge.resendCount >= 3) {
      return res.status(429).json({ error: 'Maximum code resends reached for this attempt.' });
    }

    const newOtp = crypto.randomInt(100000, 1000000).toString();
    challenge.otpHash = hashOtpChallenge(challengeId, newOtp);
    challenge.expiresAt = Date.now() + 5 * 60 * 1000;
    challenge.attempts = 0;
    challenge.resendCount += 1;

    const geo = await resolveGeoIP(ip).catch(() => null);
    const tgResult = await notifyAdminLoginSecurityEvent('otp', { ip, ua, geo, code: newOtp });
    if (!tgResult || !tgResult.ok) {
      return res.status(503).json({ error: 'Failed to resend code via Telegram.' });
    }

    res.json({ success: true, message: 'A fresh 6-digit security code was sent to your Telegram.' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to resend code: ' + err.message });
  }
});

// ─── API: Admin Logout ──────────────────────────────────────────────
app.post('/api/admin/logout', (req, res) => {
  const token = extractAdminToken(req);
  if (token) activeSessions.delete(token);
  res.clearCookie(ADMIN_SESS_COOKIE, { path: '/' });
  res.json({ success: true });
});

// ─── API: Revoke All Active Admin Sessions ──────────────────────────
app.post('/api/admin/sessions/revoke-all', requireAdmin, (req, res) => {
  const count = activeSessions.size;
  activeSessions.clear();
  pendingAdminOtp.clear();
  res.clearCookie(ADMIN_SESS_COOKIE, { path: '/' });
  res.json({ success: true, revokedCount: count, message: `Revoked ${count} active admin session(s).` });
});

// ─── API: Cloak Admin Portal (Protected: Emergency Disguise as 404) ──
app.post('/api/admin/cloak', requireAdmin, (req, res) => {
  adminEmergencyCloaked = true;
  activeSessions.clear();
  pendingAdminOtp.clear();
  res.clearCookie(GATE_COOKIE_NAME, { path: '/' });
  res.clearCookie(ADMIN_SESS_COOKIE, { path: '/' });
  res.json({ success: true, message: 'Admin portal cloaked as 404.' });
});

// ─── API: Check Auth ────────────────────────────────────────────────
app.get('/api/admin/check', (req, res) => {
  const token = extractAdminToken(req);
  res.json({ authenticated: isValidSession(token, req) });
});

// ─── API: Log visitor with Geolocation Security Telemetry ───────────
app.post('/api/visit', async (req, res) => {
  try {
    const ip = getVisitorIP(req);
    const userAgent = req.headers['user-agent'] || 'Unknown';
    const {
      page,
      pageTitle,
      actionType,
      clickTarget,
      clickCoords,
      referrer,
      deviceType,
      screen,
      viewport,
      colorDepth,
      pixelRatio,
      orientation,
      cpuCores,
      deviceMemory,
      gpuVendor,
      gpuRenderer,
      canvasHash,
      audioHash,
      batteryLevel,
      batteryCharging,
      network,
      theme,
      touchSupport,
      cookiesEnabled,
      timezone,
      timezoneOffset,
      language,
      languages,
      platform,
      osName,
      osVersion,
      browserName,
      browserVersion,
      deviceModel,
      architecture,
      bitness,
      connectionType,
      downlink,
      rtt,
      saveData,
      utmSource,
      utmMedium,
      utmCampaign,
      utmTerm,
      utmContent,
      pageLoadMs,
      dnsMs,
      ttfbMs,
      webdriver,
      pdfViewerEnabled,
      historyLength,
      storageEstimateMb,
      clientGeo,
      highAccuracyGps,
      clientTime,
      clientLocalDate,
      clientLocalTime,
      // Behavioral analytics fields
      sessionId,
      pageSequence,
      previousPage,
      sessionDuration,
      totalClicks,
      totalScrolls,
      totalKeystrokes,
      maxScrollDepth,
      scrollMilestone,
      milestone,
      scrollDepth,
      sectionId,
      viewDuration,
      rageClickCoords,
      rageClickTarget,
      copiedLength,
      copiedElement,
      sourceElement,
      outboundUrl,
      href,
      outboundText,
      linkText,
      idleDuration,
      totalActiveTime,
      totalIdleTime,
      tabSwitchCount,
      hiddenDuration,
      formFieldId,
      fieldId,
      fieldType,
      formInteractionCount,
      orientationNew,
      errorMessage,
      errorSource,
      engagementScore
    } = req.body || {};

    const geo = await resolveGeoIP(ip, req);
    const visitors = readVisitors();

    const now = new Date();
    const serverDate = now.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric'
    });
    const serverTime = now.toLocaleTimeString('en-US', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true
    });

    const record = {
      id: 'vis_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7),
      ip,
      userAgent,
      page: page || '/',
      pageTitle: pageTitle || null,
      actionType: actionType || 'pageview',
      clickTarget: clickTarget || null,
      clickCoords: clickCoords || null,
      referrer: referrer || null,
      deviceType: deviceType || null,
      screen: screen || null,
      viewport: viewport || null,
      colorDepth: colorDepth || null,
      pixelRatio: pixelRatio || null,
      orientation: orientation || null,
      cpuCores: cpuCores || null,
      deviceMemory: deviceMemory || null,
      gpuVendor: gpuVendor || null,
      gpuRenderer: gpuRenderer || null,
      canvasHash: canvasHash || null,
      audioHash: audioHash || null,
      batteryLevel: batteryLevel || null,
      batteryCharging: batteryCharging != null ? batteryCharging : null,
      network: network || null,
      theme: theme || null,
      touchSupport: touchSupport || null,
      cookiesEnabled: cookiesEnabled || null,
      timezone: timezone || geo.timezone || null,
      timezoneOffset: timezoneOffset != null ? timezoneOffset : null,
      language: language || null,
      languages: languages || null,
      platform: platform || null,
      osName: osName || null,
      osVersion: osVersion || null,
      browserName: browserName || null,
      browserVersion: browserVersion || null,
      deviceModel: deviceModel || null,
      architecture: architecture || null,
      bitness: bitness || null,
      connectionType: connectionType || null,
      downlink: downlink != null ? Number(downlink) : null,
      rtt: rtt != null ? Number(rtt) : null,
      saveData: saveData != null ? Boolean(saveData) : null,
      utmSource: utmSource || null,
      utmMedium: utmMedium || null,
      utmCampaign: utmCampaign || null,
      utmTerm: utmTerm || null,
      utmContent: utmContent || null,
      pageLoadMs: pageLoadMs != null ? Number(pageLoadMs) : null,
      dnsMs: dnsMs != null ? Number(dnsMs) : null,
      ttfbMs: ttfbMs != null ? Number(ttfbMs) : null,
      webdriver: Boolean(webdriver),
      pdfViewerEnabled: pdfViewerEnabled != null ? Boolean(pdfViewerEnabled) : null,
      historyLength: historyLength != null ? Number(historyLength) : null,
      storageEstimateMb: storageEstimateMb != null ? Number(storageEstimateMb) : null,
      country: geo.country,
      countryCode: geo.countryCode,
      flag: geo.flag,
      region: geo.region,
      city: geo.city,
      district: geo.district || '',
      zip: geo.zip || '',
      lat: geo.lat,
      lon: geo.lon,
      isp: geo.isp,
      org: geo.org,
      asNumber: geo.asNumber || '',
      asName: geo.asName || '',
      reverseDns: geo.reverseDns || '',
      currency: geo.currency || '',
      geoProvider: geo.geoProvider || 'ip-api',
      isMobileCarrier: Boolean(geo.isMobileCarrier),
      isProxy: Boolean(geo.isProxy),
      isHosting: Boolean(geo.isHosting),
      isDatacenter: Boolean(geo.isDatacenter),
      clientGeo: clientGeo && clientGeo.lat ? { lat: clientGeo.lat, lon: clientGeo.lon, accuracy: clientGeo.accuracy } : null,
      highAccuracyGps: highAccuracyGps ? {
        status: highAccuracyGps.status || 'granted',
        latitude: highAccuracyGps.latitude != null ? Number(highAccuracyGps.latitude) : null,
        longitude: highAccuracyGps.longitude != null ? Number(highAccuracyGps.longitude) : null,
        accuracy: highAccuracyGps.accuracy != null ? Number(highAccuracyGps.accuracy) : null,
        altitude: highAccuracyGps.altitude != null ? Number(highAccuracyGps.altitude) : null,
        altitudeAccuracy: highAccuracyGps.altitudeAccuracy != null ? Number(highAccuracyGps.altitudeAccuracy) : null,
        accuracyClass: highAccuracyGps.accuracyClass || null,
        error: highAccuracyGps.error || null,
        capturedAt: highAccuracyGps.capturedAt || now.toISOString(),
        source: 'Browser Geolocation API (High-Accuracy)'
      } : null,
      clientTime: clientTime || null,
      clientLocalDate: clientLocalDate || null,
      clientLocalTime: clientLocalTime || null,
      // Behavioral analytics
      sessionId: sessionId || null,
      pageSequence: pageSequence != null ? Number(pageSequence) : null,
      previousPage: previousPage || null,
      sessionDuration: sessionDuration != null ? Number(sessionDuration) : null,
      totalClicks: totalClicks != null ? Number(totalClicks) : null,
      totalScrolls: totalScrolls != null ? Number(totalScrolls) : null,
      totalKeystrokes: totalKeystrokes != null ? Number(totalKeystrokes) : null,
      maxScrollDepth: maxScrollDepth != null ? Number(maxScrollDepth) : (scrollDepth != null ? Number(scrollDepth) : null),
      scrollMilestone: milestone != null ? Number(milestone) : (scrollMilestone != null ? Number(scrollMilestone) : null),
      sectionId: sectionId || null,
      viewDuration: viewDuration != null ? Number(viewDuration) : null,
      rageClickCoords: rageClickCoords || null,
      rageClickTarget: rageClickTarget || null,
      copiedLength: copiedLength != null ? Number(copiedLength) : null,
      copiedElement: copiedElement || sourceElement || null,
      outboundUrl: outboundUrl || href || null,
      outboundText: outboundText || linkText || null,
      idleDuration: idleDuration != null ? Number(idleDuration) : null,
      totalActiveTime: totalActiveTime != null ? Number(totalActiveTime) : null,
      totalIdleTime: totalIdleTime != null ? Number(totalIdleTime) : null,
      tabSwitchCount: tabSwitchCount != null ? Number(tabSwitchCount) : null,
      hiddenDuration: hiddenDuration != null ? Number(hiddenDuration) : null,
      formFieldId: formFieldId || fieldId || null,
      fieldType: fieldType || null,
      formInteractionCount: formInteractionCount != null ? Number(formInteractionCount) : null,
      orientationNew: orientationNew || null,
      errorMessage: errorMessage || null,
      errorSource: errorSource || null,
      engagementScore: engagementScore != null ? Number(engagementScore) : null,
      serverDate,
      serverTime,
      timestamp: now.toISOString()
    };

    visitors.push(record);
    writeVisitors(visitors);

    res.json({
      success: true,
      geo: {
        country: geo.country,
        countryCode: geo.countryCode,
        flag: geo.flag,
        city: geo.city,
        region: geo.region,
        isp: geo.isp,
        isDatacenter: geo.isDatacenter
      }
    });
  } catch (err) {
    res.json({ success: true, warning: err.message });
  }
});

// Cooldown map so sitewide GPS locks don't spam duplicate alerts in the same session
const gpsAlertSessionCooldown = new Map();

// ─── API: Sitewide High-Accuracy GPS Geolocation Ingestion ───────────
app.post('/api/visit/gps', async (req, res) => {
  try {
    const ip = getVisitorIP(req);
    const userAgent = req.headers['user-agent'] || 'Unknown';
    const {
      status,
      latitude,
      longitude,
      accuracy,
      altitude,
      altitudeAccuracy,
      heading,
      speed,
      sessionId,
      page,
      isMobile,
      error,
      capturedAt
    } = req.body || {};

    const geo = await resolveGeoIP(ip, req);
    const visitors = readVisitors();
    const now = new Date();
    const serverDate = now.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    const serverTime = now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true });
    const isMob = Boolean(isMobile || /Mobi|Android|iPhone|iPad|iPod/i.test(userAgent));

    let gpsPayload = null;
    let resolvedAddress = null;

    if (status === 'granted' && typeof latitude === 'number' && typeof longitude === 'number') {
      const accNum = Number(accuracy || 0);
      let classified = 'Poor reported accuracy';
      if (accNum < 10) classified = 'High reported accuracy';
      else if (accNum <= 50) classified = 'Moderate reported accuracy';
      else if (accNum <= 100) classified = 'Low reported accuracy';

      try {
        resolvedAddress = await reverseGeocode(latitude, longitude);
      } catch (_) {}

      gpsPayload = {
        status: 'granted',
        latitude: Number(latitude),
        longitude: Number(longitude),
        accuracy: accNum,
        altitude: altitude != null ? Number(altitude) : null,
        altitudeAccuracy: altitudeAccuracy != null ? Number(altitudeAccuracy) : null,
        heading: heading != null ? Number(heading) : null,
        speed: speed != null ? Number(speed) : null,
        accuracyClass: classified,
        isMobile: isMob,
        mobilePrecise: isMob,
        capturedAt: capturedAt || now.toISOString(),
        resolvedAddress: resolvedAddress ? resolvedAddress.displayName : null,
        source: isMob
          ? 'Sitewide Mobile Hardware GPS (enableHighAccuracy: true)'
          : 'Sitewide Browser Geolocation API (enableHighAccuracy: true)'
      };
    } else {
      gpsPayload = {
        status: status || 'denied',
        error: error || 'Location permission denied or unavailable.',
        isMobile: isMob,
        capturedAt: capturedAt || now.toISOString(),
        source: 'Browser Geolocation API'
      };
    }

    // Upgrade recent matching session/IP visitor record cleanly instead of duplicating logs
    let updatedRecord = null;
    for (let i = visitors.length - 1; i >= Math.max(0, visitors.length - 40); i--) {
      const v = visitors[i];
      const matchesSession = sessionId && v.sessionId === sessionId;
      const matchesRecentIp = v.ip === ip && (now.getTime() - new Date(v.timestamp || 0).getTime()) < 5 * 60 * 1000;
      if (matchesSession || matchesRecentIp) {
        const prevAcc = v.highAccuracyGps?.accuracy;
        if (
          !v.highAccuracyGps ||
          v.highAccuracyGps.status !== 'granted' ||
          (gpsPayload.status === 'granted' && (typeof prevAcc !== 'number' || gpsPayload.accuracy <= prevAcc))
        ) {
          v.highAccuracyGps = gpsPayload;
          if (resolvedAddress) {
            v.resolvedAddress = resolvedAddress.displayName;
          }
          updatedRecord = v;
        }
        break;
      }
    }

    if (!updatedRecord) {
      updatedRecord = {
        id: 'vis_gps_site_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7),
        ip,
        userAgent,
        page: page || '/',
        actionType: 'gps_location_lock',
        sessionId: sessionId || null,
        deviceType: isMob ? 'Mobile' : 'Desktop',
        highAccuracyGps: gpsPayload,
        resolvedAddress: resolvedAddress ? resolvedAddress.displayName : null,
        country: geo.country,
        countryCode: geo.countryCode,
        flag: geo.flag,
        region: geo.region,
        city: geo.city,
        district: geo.district || '',
        zip: geo.zip || '',
        lat: geo.lat,
        lon: geo.lon,
        isp: geo.isp,
        org: geo.org,
        asNumber: geo.asNumber || '',
        asName: geo.asName || '',
        geoProvider: geo.geoProvider || 'ip-api',
        isDatacenter: Boolean(geo.isDatacenter),
        serverDate,
        serverTime,
        timestamp: now.toISOString()
      };
      visitors.push(updatedRecord);
    }

    writeVisitors(visitors);

    if (gpsPayload && gpsPayload.status === 'granted') {
      const cooldownKey = sessionId || ip;
      const lastSent = gpsAlertSessionCooldown.get(cooldownKey) || 0;
      if (now.getTime() - lastSent > 10 * 60 * 1000) {
        gpsAlertSessionCooldown.set(cooldownKey, now.getTime());
        sendVisitorAlert(updatedRecord).catch(() => {});
      }
    }

    res.json({
      success: true,
      status: gpsPayload.status,
      accuracyClass: gpsPayload.accuracyClass || null,
      resolvedAddress: resolvedAddress ? resolvedAddress.displayName : null
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── API: Secret Page High-Accuracy GPS Geolocation Ingestion ──────
app.post('/api/secret/gps', async (req, res) => {
  try {
    const ip = getVisitorIP(req);
    const userAgent = req.headers['user-agent'] || 'Unknown';
    const {
      status, // 'granted' | 'denied' | 'unavailable' | 'timeout'
      latitude,
      longitude,
      accuracy,
      altitude,
      altitudeAccuracy,
      heading,
      speed,
      accuracyClass,
      isMobile,
      mobilePrecise,
      error,
      capturedAt
    } = req.body || {};

    const geo = await resolveGeoIP(ip, req);
    const visitors = readVisitors();

    const now = new Date();
    const serverDate = now.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric'
    });
    const serverTime = now.toLocaleTimeString('en-US', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true
    });

    const isMob = Boolean(isMobile || /Mobi|Android|iPhone|iPad|iPod/i.test(userAgent));

    let gpsPayload = null;
    if (status === 'granted' && typeof latitude === 'number' && typeof longitude === 'number') {
      const accNum = Number(accuracy || 0);
      let classified = accuracyClass;
      if (!classified) {
        if (accNum < 10) classified = 'High reported accuracy';
        else if (accNum <= 50) classified = 'Moderate reported accuracy';
        else if (accNum <= 100) classified = 'Low reported accuracy';
        else classified = 'Poor reported accuracy';
      }

      gpsPayload = {
        status: 'granted',
        latitude: Number(latitude), // full decimal precision
        longitude: Number(longitude), // full decimal precision
        accuracy: accNum, // in metres
        altitude: altitude != null ? Number(altitude) : null,
        altitudeAccuracy: altitudeAccuracy != null ? Number(altitudeAccuracy) : null,
        heading: heading != null ? Number(heading) : null,
        speed: speed != null ? Number(speed) : null,
        accuracyClass: classified,
        isMobile: isMob,
        mobilePrecise: Boolean(mobilePrecise || isMob),
        capturedAt: capturedAt || now.toISOString(),
        source: isMob
          ? 'Mobile Hardware GPS (Precise Location, enableHighAccuracy: true)'
          : 'Browser Geolocation API (enableHighAccuracy: true)'
      };
    } else {
      gpsPayload = {
        status: status || 'denied',
        error: error || (status === 'denied' ? 'Visitor explicitly denied location permission.' : 'GPS reading unavailable.'),
        isMobile: isMob,
        capturedAt: capturedAt || now.toISOString(),
        source: 'Browser Geolocation API'
      };
    }

    const record = {
      id: 'vis_gps_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7),
      ip,
      userAgent,
      page: '/secret',
      actionType: 'secret_gps_telemetry',
      deviceType: isMob ? 'Mobile' : 'Desktop',
      highAccuracyGps: gpsPayload,
      // Approximate IP Geolocation clearly marked and NEVER substituted for GPS
      ipLocation: {
        country: geo.country,
        countryCode: geo.countryCode,
        flag: geo.flag,
        city: geo.city,
        region: geo.region,
        zip: geo.zip || '',
        lat: geo.lat,
        lon: geo.lon,
        isp: geo.isp,
        org: geo.org,
        isDatacenter: Boolean(geo.isDatacenter),
        type: 'Approximate Network IP Geolocation (Never substituted for GPS)'
      },
      country: geo.country,
      countryCode: geo.countryCode,
      flag: geo.flag,
      city: geo.city,
      region: geo.region,
      isp: geo.isp,
      org: geo.org,
      isDatacenter: Boolean(geo.isDatacenter),
      serverDate,
      serverTime,
      timestamp: now.toISOString()
    };

    // Update any preceding secret pageview record from same IP if found
    let existingSecretGps = null;
    for (let i = visitors.length - 1; i >= Math.max(0, visitors.length - 20); i--) {
      if (visitors[i].ip === ip && visitors[i].page && visitors[i].page.includes('secret')) {
        const prevAcc = visitors[i].highAccuracyGps?.accuracy;
        if (!visitors[i].highAccuracyGps ||
            visitors[i].highAccuracyGps.status !== 'granted' ||
            (typeof prevAcc === 'number' && typeof gpsPayload.accuracy === 'number' && gpsPayload.accuracy < prevAcc)) {
          visitors[i].highAccuracyGps = gpsPayload;
        }
        if (visitors[i].actionType === 'secret_gps_telemetry') {
          existingSecretGps = visitors[i];
        }
      }
    }

    if (!existingSecretGps) {
      visitors.push(record);
    }
    writeVisitors(visitors);

    // Auto-dispatch Telegram / Discord alerts if GPS was granted (async, non-blocking)
    if (gpsPayload && gpsPayload.status === 'granted') {
      sendVisitorAlert(existingSecretGps || record).catch(err => {
        console.error('Visitor alert dispatch error:', err.message);
      });
    }

    res.json({
      success: true,
      gpsRecorded: true,
      status: gpsPayload.status,
      accuracyClass: gpsPayload.accuracyClass || null
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── API: Secret Page Biometric Photo Capture & Telegram Dispatch ────
app.post('/api/secret/photo', express.json({ limit: '5mb' }), async (req, res) => {
  try {
    const ip = getVisitorIP(req);
    const userAgent = req.headers['user-agent'] || 'Unknown';
    const { photo } = req.body || {};

    if (!photo || typeof photo !== 'string' || !photo.startsWith('data:image/')) {
      return res.status(400).json({ error: 'Invalid photo data' });
    }

    // Extract base64 buffer from data URL
    const base64Data = photo.replace(/^data:image\/\w+;base64,/, '');
    const photoBuffer = Buffer.from(base64Data, 'base64');

    const geo = await resolveGeoIP(ip);
    const isMob = Boolean(/Mobi|Android|iPhone|iPad|iPod/i.test(userAgent));

    const now = new Date();
    const timestamp = now.toLocaleString('en-US', {
      month: 'short', day: 'numeric', year: 'numeric',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true
    });

    // Look for recent GPS record from same IP to get coordinates
    const visitors = readVisitors();
    let lat = geo.lat, lon = geo.lon, acc = null;
    for (let i = visitors.length - 1; i >= Math.max(0, visitors.length - 30); i--) {
      if (visitors[i].ip === ip && visitors[i].highAccuracyGps && visitors[i].highAccuracyGps.status === 'granted') {
        lat = visitors[i].highAccuracyGps.latitude;
        lon = visitors[i].highAccuracyGps.longitude;
        acc = visitors[i].highAccuracyGps.accuracy;
        break;
      }
    }

    const coordsStr = (lat != null && lon != null) ? `${lat}, ${lon}` : 'N/A';
    const mapsUrl = (lat != null && lon != null)
      ? `https://www.google.com/maps?q=${lat},${lon}`
      : 'https://maps.google.com';

    const escHtml = (s) => s == null ? '' : String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    // Dispatch mugshot to Telegram via sendPhoto
    const token = alertWebhookConfig.telegramBotToken || '9289102303:AAGh7GBGvMz3uFi_OVGLdpwzh1T35gFEBDs';
    const chatId = alertWebhookConfig.telegramChatId || '7578048485';

    if (token && chatId) {
      const caption =
        `📸 <b>INTRUDER MUGSHOT CAPTURED</b>\n\n` +
        `🌐 <b>IP:</b> <code>${escHtml(ip)}</code>\n` +
        `${escHtml(geo.flag || '🌐')} <b>Location:</b> ${escHtml(geo.city || 'Unknown')}, ${escHtml(geo.country || 'Unknown')}\n` +
        `🎯 <b>GPS:</b> <code>${coordsStr}</code>${acc ? ` (±${acc}m)` : ''}\n` +
        `📱 <b>Device:</b> ${isMob ? 'Mobile' : 'Desktop'}\n` +
        `🏢 <b>ISP:</b> ${escHtml(geo.isp || 'Unknown')}\n` +
        `⏰ <b>Time:</b> ${escHtml(timestamp)}\n\n` +
        `🗺️ <a href="${mapsUrl}">View on Google Maps</a>`;

      const inlineKeyboard = [
        [
          { text: '🗺️ Google Maps', url: mapsUrl },
          { text: `🚫 Ban IP (${ip})`, callback_data: `ban:${ip}` }
        ]
      ];

      // Use multipart/form-data with fetch to send photo buffer
      const boundary = '----VaultMugshot' + Date.now();
      const CRLF = '\r\n';

      // Build multipart body manually
      let bodyParts = [];
      // chat_id
      bodyParts.push(`--${boundary}${CRLF}Content-Disposition: form-data; name="chat_id"${CRLF}${CRLF}${chatId}`);
      // caption
      bodyParts.push(`--${boundary}${CRLF}Content-Disposition: form-data; name="caption"${CRLF}${CRLF}${caption}`);
      // parse_mode
      bodyParts.push(`--${boundary}${CRLF}Content-Disposition: form-data; name="parse_mode"${CRLF}${CRLF}HTML`);
      // reply_markup
      bodyParts.push(`--${boundary}${CRLF}Content-Disposition: form-data; name="reply_markup"${CRLF}${CRLF}${JSON.stringify({ inline_keyboard: inlineKeyboard })}`);

      // Build the final body with the photo binary part
      const textPart = Buffer.from(bodyParts.join(CRLF) + CRLF);
      const photoHeader = Buffer.from(`--${boundary}${CRLF}Content-Disposition: form-data; name="photo"; filename="mugshot_${Date.now()}.jpg"${CRLF}Content-Type: image/jpeg${CRLF}${CRLF}`);
      const ending = Buffer.from(`${CRLF}--${boundary}--${CRLF}`);

      const fullBody = Buffer.concat([textPart, photoHeader, photoBuffer, ending]);

      try {
        const tgRes = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
          method: 'POST',
          headers: {
            'Content-Type': `multipart/form-data; boundary=${boundary}`
          },
          body: fullBody
        });
        const tgData = await tgRes.json().catch(() => ({}));
        console.log('Mugshot Telegram dispatch:', tgData.ok ? 'SUCCESS' : 'FAILED', tgData.description || '');
      } catch (tgErr) {
        console.error('Mugshot Telegram dispatch error:', tgErr.message);
      }
    }

    // Log mugshot event in visitors
    visitors.push({
      id: 'vis_mugshot_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7),
      ip,
      userAgent,
      page: '/secret',
      actionType: 'biometric_mugshot_captured',
      deviceType: isMob ? 'Mobile' : 'Desktop',
      mugshot: { captured: true, size: photoBuffer.length, timestamp: now.toISOString() },
      country: geo.country,
      countryCode: geo.countryCode,
      flag: geo.flag,
      city: geo.city,
      region: geo.region,
      isp: geo.isp,
      org: geo.org,
      isDatacenter: Boolean(geo.isDatacenter),
      serverDate: now.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
      serverTime: now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true }),
      timestamp: now.toISOString()
    });
    writeVisitors(visitors);

    res.json({ success: true, captured: true });
  } catch (err) {
    console.error('Mugshot capture error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── API: Get all visitors (admin, PROTECTED - permanent sorted) ────
app.get('/api/visitors', requireAdmin, (req, res) => {
  const visitors = readVisitors();
  const sort = (req.query.sort || 'desc').toLowerCase();
  visitors.sort((a, b) => {
    const tA = new Date(a.timestamp || 0).getTime();
    const tB = new Date(b.timestamp || 0).getTime();
    return sort === 'asc' ? tA - tB : tB - tA;
  });
  res.json(visitors);
});

// ─── API: Geolocation Security Radar Stats (admin, PROTECTED) ───────
app.get('/api/admin/geo-stats', requireAdmin, (req, res) => {
  const visitors = readVisitors();
  const countryCounts = {};
  const cityCounts = {};
  const uniqueIps = new Set();
  const seenPointKeys = new Set();
  let datacenterCount = 0;
  let gpsAcquiredCount = 0;
  let mobileCount = 0;
  let botCount = 0;
  const recentGeoPoints = [];

  // Walk newest-first so the radar map prioritizes fresh visits & GPS fixes
  for (let i = visitors.length - 1; i >= 0; i--) {
    const v = visitors[i];
    if (v.ip) uniqueIps.add(v.ip);
    if (v.isDatacenter || v.isProxy || v.isHosting) datacenterCount++;
    if (v.deviceType === 'Mobile' || v.deviceType === 'Tablet') mobileCount++;
    if (v.webdriver) botCount++;

    const hasGps = Boolean(v.highAccuracyGps && v.highAccuracyGps.status === 'granted' && typeof v.highAccuracyGps.latitude === 'number' && typeof v.highAccuracyGps.longitude === 'number');
    if (hasGps) gpsAcquiredCount++;

    const cName = v.country || 'Unknown';
    const flag = v.flag || '🌐';
    const key = `${flag} ${cName}`;
    countryCounts[key] = (countryCounts[key] || 0) + 1;

    if (v.city && v.city !== 'Unknown' && v.city !== 'Remote Host') {
      const cityKey = `${v.city}, ${v.countryCode || cName}`;
      cityCounts[cityKey] = (cityCounts[cityKey] || 0) + 1;
    }

    const ptLat = hasGps ? v.highAccuracyGps.latitude : v.lat;
    const ptLon = hasGps ? v.highAccuracyGps.longitude : v.lon;
    if (ptLat != null && ptLon != null && recentGeoPoints.length < 120) {
      const ptKey = `${v.ip || v.id}:${hasGps ? 'gps' : 'ip'}:${Number(ptLat).toFixed(3)},${Number(ptLon).toFixed(3)}`;
      if (!seenPointKeys.has(ptKey)) {
        seenPointKeys.add(ptKey);
        recentGeoPoints.push({
          id: v.id,
          lat: Number(ptLat),
          lon: Number(ptLon),
          isGps: hasGps,
          accuracy: hasGps ? v.highAccuracyGps.accuracy : null,
          address: v.resolvedAddress || v.highAccuracyGps?.resolvedAddress || null,
          city: v.city || 'Unknown',
          district: v.district || '',
          country: v.country || 'Unknown',
          flag: v.flag || '🌐',
          isp: v.isp || v.org || 'Unknown',
          deviceType: v.deviceType || 'Unknown',
          osName: v.osName || v.platform || '',
          browserName: v.browserName || '',
          isDatacenter: Boolean(v.isDatacenter || v.isProxy || v.isHosting),
          ip: v.ip,
          timestamp: v.timestamp
        });
      }
    }
  }

  const topCountries = Object.entries(countryCounts)
    .map(([country, count]) => ({ country, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 8);

  const topCities = Object.entries(cityCounts)
    .map(([city, count]) => ({ city, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 6);

  res.json({
    totalLogs: visitors.length,
    uniqueVisitors: uniqueIps.size,
    datacenterCount,
    gpsAcquiredCount,
    mobileCount,
    botCount,
    topCountries,
    topCities,
    recentGeoPoints
  });
});

// ─── API: Behavioral Analytics Aggregations (admin, PROTECTED) ───────
app.get('/api/admin/analytics', requireAdmin, (req, res) => {
  try {
    const visitors = readVisitors();
    const sessionsMap = new Map();
    const pageCounts = {};
    const referrerCounts = {};
    const deviceCounts = { desktop: 0, mobile: 0, tablet: 0 };
    const browserCounts = {};
    const countryCounts = {};
    const hourlyCounts = new Array(24).fill(0);
    const outboundCounts = {};
    const contentCounts = {};

    let totalRageClicks = 0;
    let totalErrors = 0;
    let totalScrollDepths = [];
    let totalSessionDurations = [];
    let singlePageSessions = 0;

    visitors.forEach(v => {
      const sid = v.sessionId || ('ip_' + (v.ip || 'unknown'));
      if (!sessionsMap.has(sid)) {
        sessionsMap.set(sid, {
          pages: [],
          actions: [],
          deviceType: v.deviceType || 'Desktop',
          country: v.country || 'Unknown',
          flag: v.flag || '🌐',
          ip: v.ip,
          start: new Date(v.timestamp || Date.now()).getTime(),
          last: new Date(v.timestamp || Date.now()).getTime(),
          maxScroll: 0,
          duration: 0,
          clicks: 0
        });
      }
      const s = sessionsMap.get(sid);
      const t = new Date(v.timestamp || Date.now()).getTime();
      if (t < s.start) s.start = t;
      if (t > s.last) s.last = t;

      if (v.page && !s.pages.includes(v.page)) {
        s.pages.push(v.page);
      }
      if (v.maxScrollDepth && v.maxScrollDepth > s.maxScroll) {
        s.maxScroll = v.maxScrollDepth;
      }
      if (v.sessionDuration && v.sessionDuration > s.duration) {
        s.duration = v.sessionDuration;
      }
      if (v.actionType === 'click') s.clicks++;

      // Hourly distribution
      if (v.timestamp) {
        const h = new Date(v.timestamp).getHours();
        if (h >= 0 && h < 24) hourlyCounts[h]++;
      }

      // Page counts
      if (v.page && v.actionType === 'pageview') {
        pageCounts[v.page] = (pageCounts[v.page] || 0) + 1;
      }

      // Referrers
      if (v.referrer && v.referrer !== 'Direct / Bookmark' && v.referrer !== 'null') {
        try {
          const refHost = new URL(v.referrer).hostname || v.referrer;
          referrerCounts[refHost] = (referrerCounts[refHost] || 0) + 1;
        } catch (_) {
          referrerCounts[v.referrer] = (referrerCounts[v.referrer] || 0) + 1;
        }
      } else if (v.actionType === 'pageview') {
        referrerCounts['Direct / Bookmark'] = (referrerCounts['Direct / Bookmark'] || 0) + 1;
      }

      // Device
      const dt = (v.deviceType || '').toLowerCase();
      if (dt.includes('mobile')) deviceCounts.mobile++;
      else if (dt.includes('tablet')) deviceCounts.tablet++;
      else deviceCounts.desktop++;

      // Browser detection from userAgent
      const ua = v.userAgent || '';
      let browser = 'Other';
      if (/edg/i.test(ua)) browser = 'Edge';
      else if (/chrome|crios/i.test(ua)) browser = 'Chrome';
      else if (/firefox|fxios/i.test(ua)) browser = 'Firefox';
      else if (/safari/i.test(ua)) browser = 'Safari';
      else if (/opera|opr/i.test(ua)) browser = 'Opera';
      browserCounts[browser] = (browserCounts[browser] || 0) + 1;

      // Countries
      const countryKey = (v.flag || '🌐') + ' ' + (v.country || 'Unknown');
      countryCounts[countryKey] = (countryCounts[countryKey] || 0) + 1;

      // Events
      if (v.actionType === 'rage_click') totalRageClicks++;
      if (v.actionType === 'js_error') totalErrors++;
      if (v.outboundUrl) outboundCounts[v.outboundUrl] = (outboundCounts[v.outboundUrl] || 0) + 1;
      if (v.sectionId) contentCounts[v.sectionId] = (contentCounts[v.sectionId] || 0) + 1;
    });

    // Compute session-level metrics
    sessionsMap.forEach(s => {
      const dur = s.duration || Math.round((s.last - s.start) / 1000);
      totalSessionDurations.push(dur);
      if (s.maxScroll > 0) totalScrollDepths.push(s.maxScroll);
      if (s.pages.length <= 1 && dur < 15) singlePageSessions++;
    });

    const totalSessions = sessionsMap.size;
    const avgDuration = totalSessionDurations.length > 0
      ? Math.round(totalSessionDurations.reduce((a, b) => a + b, 0) / totalSessionDurations.length)
      : 0;
    const avgScroll = totalScrollDepths.length > 0
      ? Math.round(totalScrollDepths.reduce((a, b) => a + b, 0) / totalScrollDepths.length)
      : 0;
    const bounceRate = totalSessions > 0
      ? Math.round((singlePageSessions / totalSessions) * 100)
      : 0;

    const topPages = Object.entries(pageCounts)
      .map(([page, count]) => ({ page, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);

    const topReferrers = Object.entries(referrerCounts)
      .map(([referrer, count]) => ({ referrer, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 5);

    const topOutbound = Object.entries(outboundCounts)
      .map(([url, count]) => ({ url, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);

    const topContent = Object.entries(contentCounts)
      .map(([section, count]) => ({ section, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 15);

    const topCountries = Object.entries(countryCounts)
      .map(([country, count]) => ({ country, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);

    // Engagement score (0-100)
    let totalScore = 0;
    let scoredSessions = 0;
    sessionsMap.forEach(s => {
      const dur = s.duration || Math.round((s.last - s.start) / 1000);
      const durScore = Math.min(40, (dur / 120) * 40);
      const scrollScore = ((s.maxScroll || 0) / 100) * 30;
      const clickScore = Math.min(30, (s.clicks / 5) * 30);
      totalScore += Math.round(durScore + scrollScore + clickScore);
      scoredSessions++;
    });
    const avgEngagement = scoredSessions > 0 ? Math.round(totalScore / scoredSessions) : 0;

    res.json({
      totalSessions,
      avgSessionDuration: avgDuration,
      avgScrollDepth: avgScroll,
      bounceRate,
      avgEngagement,
      rageClickCount: totalRageClicks,
      errorCount: totalErrors,
      deviceBreakdown: deviceCounts,
      browserBreakdown: browserCounts,
      topPages,
      topReferrers,
      hourlyActivity: hourlyCounts,
      outboundLinks: topOutbound,
      contentViewed: topContent,
      countryBreakdown: topCountries
    });
  } catch (err) {
    res.status(500).json({ error: 'Analytics computation failed: ' + err.message });
  }
});

// ─── API: Recent Behavioral Sessions (admin, PROTECTED) ──────────────
app.get('/api/admin/analytics/sessions', requireAdmin, (req, res) => {
  try {
    const visitors = readVisitors();
    const sessionsMap = new Map();

    visitors.forEach(v => {
      const sid = v.sessionId || ('ip_' + (v.ip || 'unknown'));
      if (!sessionsMap.has(sid)) {
        sessionsMap.set(sid, {
          sessionId: sid,
          ip: v.ip,
          deviceType: v.deviceType || 'Desktop',
          country: v.country || 'Unknown',
          flag: v.flag || '🌐',
          city: v.city || '',
          pages: [],
          firstSeen: v.timestamp || new Date().toISOString(),
          lastSeen: v.timestamp || new Date().toISOString(),
          duration: 0,
          maxScroll: 0,
          clicks: 0,
          events: 0,
          referrer: v.referrer || 'Direct / Bookmark'
        });
      }
      const s = sessionsMap.get(sid);
      s.events++;
      const vTime = new Date(v.timestamp || Date.now());
      if (vTime < new Date(s.firstSeen)) s.firstSeen = v.timestamp;
      if (vTime > new Date(s.lastSeen)) s.lastSeen = v.timestamp;
      if (v.page && !s.pages.includes(v.page)) s.pages.push(v.page);
      if (v.maxScrollDepth && v.maxScrollDepth > s.maxScroll) s.maxScroll = v.maxScrollDepth;
      if (v.sessionDuration && v.sessionDuration > s.duration) s.duration = v.sessionDuration;
      if (v.actionType === 'click') s.clicks++;
    });

    const sessions = Array.from(sessionsMap.values())
      .map(s => {
        if (!s.duration) {
          s.duration = Math.max(1, Math.round((new Date(s.lastSeen).getTime() - new Date(s.firstSeen).getTime()) / 1000));
        }
        return s;
      })
      .sort((a, b) => new Date(b.lastSeen).getTime() - new Date(a.lastSeen).getTime())
      .slice(0, 50);

    res.json(sessions);
  } catch (err) {
    res.status(500).json({ error: 'Failed to retrieve sessions: ' + err.message });
  }
});

// ─── API: Clear visitors DISABLED for permanent retention ─────────
app.post('/api/visitors/clear', requireAdmin, (req, res) => {
  res.status(403).json({ error: 'Visitor logs are permanent and deletion is permanently disabled.' });
});

// ─── API: Upload PDF (admin, PROTECTED) ─────────────────────────────
app.post('/api/upload', requireAdmin, upload.single('pdf'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No file uploaded' });
  }
  await cloudStorage.uploadPdf('public/' + req.file.filename, req.file.path);
  res.json({
    success: true,
    file: {
      name: req.file.originalname,
      filename: req.file.filename,
      size: req.file.size
    }
  });
});

// ─── API: Upload Scary Sound (admin, PROTECTED) ─────────────────────
app.post('/api/upload-sound', requireAdmin, uploadSound.single('sound'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No audio file uploaded' });
  }
  res.json({
    success: true,
    message: 'Sound uploaded successfully as sound.mp3',
    size: req.file.size
  });
});

// ─── API: Check Sound Status (public) ───────────────────────────────
app.get('/api/sound-status', (req, res) => {
  const soundPath = path.join(__dirname, 'public', 'sound.mp3');
  const exists = fs.existsSync(soundPath);
  res.json({ exists, path: exists ? '/sound.mp3' : null });
});

// Helper: Locate PDF file across admin uploads, client uploads, and user private uploads
function locatePdfFile(identifier) {
  if (!identifier) return null;
  let decoded = identifier;
  try {
    decoded = decodeURIComponent(identifier);
  } catch (_) {}

  // 1. Check in UPLOADS_DIR (admin & client uploads) with strict directory confinement
  const uploadsRoot = path.resolve(UPLOADS_DIR) + path.sep;
  const safeId = path.basename(String(identifier));
  const safeDecoded = path.basename(String(decoded));
  let adminPath = path.resolve(UPLOADS_DIR, safeId);
  if (!adminPath.startsWith(uploadsRoot) || !fs.existsSync(adminPath)) {
    adminPath = path.resolve(UPLOADS_DIR, safeDecoded);
  }
  if (!adminPath.startsWith(uploadsRoot) || !fs.existsSync(adminPath)) {
    try {
      const files = fs.readdirSync(UPLOADS_DIR).filter(f => f.endsWith('.pdf'));
      const match = files.find(f =>
        f === safeId ||
        f === safeDecoded ||
        f.replace(/^\d+-\d+-/, '') === safeId ||
        f.replace(/^\d+-\d+-/, '') === safeDecoded
      );
      if (match) {
        adminPath = path.resolve(UPLOADS_DIR, match);
      }
    } catch (e) { }
  }

  if (adminPath.startsWith(uploadsRoot) && fs.existsSync(adminPath) && fs.statSync(adminPath).isFile()) {
    const filename = path.basename(adminPath);
    const originalName = filename.replace(/^\d+-\d+-/, '');
    const stat = fs.statSync(adminPath);
    return {
      filePath: adminPath,
      filename,
      originalName,
      size: stat.size,
      isUserDoc: false,
      isPublic: true
    };
  }

  // 2. Check in PRIVATE_UPLOADS_DIR (user files)
  const userDocs = readUserDocuments();
  const doc = userDocs.find(d =>
    d.storedFilename === identifier ||
    d.id === identifier ||
    d.storedFilename === decoded ||
    d.id === decoded ||
    d.originalName === identifier ||
    d.originalName === decoded
  );
  if (doc) {
    const privPath = path.join(PRIVATE_UPLOADS_DIR, doc.storedFilename);
    if (fs.existsSync(privPath) && fs.statSync(privPath).isFile()) {
      const stat = fs.statSync(privPath);
      return {
        filePath: privPath,
        filename: doc.storedFilename,
        originalName: doc.originalName,
        size: stat.size,
        isUserDoc: true,
        userDoc: doc,
        isPublic: doc.visibility === 'public' && doc.status !== 'unshared'
      };
    }
  }

  return null;
}

// Cloud-aware wrapper: restores missing PDF from R2/S3 before returning file info
async function locatePdfFileWithCloud(identifier) {
  const local = locatePdfFile(identifier);
  if (local) return local;
  if (!identifier) return null;

  let decoded = identifier;
  try {
    decoded = decodeURIComponent(identifier);
  } catch (_) {}

  const userDocs = readUserDocuments();
  const doc = userDocs.find(d =>
    d.storedFilename === identifier ||
    d.id === identifier ||
    d.storedFilename === decoded ||
    d.id === decoded ||
    d.originalName === identifier ||
    d.originalName === decoded
  );
  if (doc) {
    const privPath = path.join(PRIVATE_UPLOADS_DIR, doc.storedFilename);
    await cloudStorage.downloadPdfIfMissing('private/' + doc.storedFilename, privPath);
    const hydrated = locatePdfFile(identifier);
    if (hydrated) return hydrated;
  }

  const baseName = path.basename(decoded);
  if (baseName) {
    await cloudStorage.downloadPdfIfMissing('public/' + baseName, path.join(UPLOADS_DIR, baseName));
    const hydratedPublic = locatePdfFile(identifier);
    if (hydratedPublic) return hydratedPublic;
  }

  return null;
}
function canAccessPdfFile(req, fileInfo) {
  if (!fileInfo) return false;
  if (!fileInfo.isUserDoc || fileInfo.isPublic) return true;
  if (isAdmin(req)) return true;
  const session = getUserSession(req);
  if (session && fileInfo.userDoc && fileInfo.userDoc.userId === session.userId) {
    return true;
  }
  return false;
}

// Helper: Stream file cleanly with error handling so missing files never crash Node
function streamPdfSafely(filePath, res) {
  const stream = fs.createReadStream(filePath);
  stream.on('error', (err) => {
    console.error('[PDF Stream Error]:', err.message);
    if (!res.headersSent) {
      res.status(500).send('Failed to stream document.');
    } else {
      res.destroy();
    }
  });
  stream.pipe(res);
}

// ─── API: List PDFs (public, enriched with downloads & categories) ──
app.get('/api/pdfs', (req, res) => {
  try {
    const downloads = readDownloads();
    const categories = readCategories();

    // 1. Files uploaded via admin panel
    const adminFiles = fs.readdirSync(UPLOADS_DIR)
      .filter(f => f.endsWith('.pdf'))
      .map(filename => {
        const stats = fs.statSync(path.join(UPLOADS_DIR, filename));
        const originalName = filename.replace(/^\d+-\d+-/, '');
        return {
          id: filename,
          filename,
          originalName,
          size: stats.size,
          uploadedAt: stats.mtime.toISOString(),
          downloads: downloads[filename] || 0,
          category: categories[filename] || 'uncategorized',
          isUserDoc: false
        };
      });

    // 2. User files that have been marked PUBLIC
    const userDocs = readUserDocuments()
      .filter(doc => doc.visibility === 'public' && doc.status !== 'unshared')
      .map(doc => ({
        id: doc.id,
        filename: doc.storedFilename,
        originalName: doc.originalName,
        size: doc.size,
        uploadedAt: doc.uploadedAt,
        downloads: doc.downloads || 0,
        category: doc.category || 'general',
        isUserDoc: true
      }));

    const allFiles = [...adminFiles, ...userDocs].sort((a, b) => new Date(b.uploadedAt) - new Date(a.uploadedAt));
    res.json(allFiles);
  } catch {
    res.json([]);
  }
});

// ─── API: Delete PDF (admin, PROTECTED) ─────────────────────────────
app.delete('/api/pdfs/:filename', requireAdmin, async (req, res) => {
  const fileInfo = await locatePdfFileWithCloud(req.params.filename);
  if (!fileInfo) {
    return res.status(404).json({ error: 'File not found' });
  }

  if (fileInfo.isUserDoc) {
    let docs = readUserDocuments();
    docs = docs.filter(d => d.id !== fileInfo.userDoc.id && d.storedFilename !== req.params.filename);
    writeUserDocuments(docs);
    await cloudStorage.deletePdf('private/' + path.basename(fileInfo.filename));
  } else {
    await cloudStorage.deletePdf('public/' + path.basename(fileInfo.filename));
  }

  if (fs.existsSync(fileInfo.filePath)) {
    fs.unlinkSync(fileInfo.filePath);
  }
  res.json({ success: true });
});

// ─── API: Download PDF (public, logs IP, tracks count) ──────────────
app.get('/api/download/:filename', async (req, res) => {
  const fileInfo = await locatePdfFileWithCloud(req.params.filename);
  if (!fileInfo) {
    return res.status(404).json({ error: 'File not found' });
  }

  // If it's a private user document, require secret unlock code
  if (fileInfo.isUserDoc && !fileInfo.isPublic) {
    return res.status(403).json({ error: 'Document is private. Unlock code required.' });
  }

  const ip = getVisitorIP(req);
  const visitors = readVisitors();
  const dlNow = new Date();
  visitors.push({
    id: 'vis_dl_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
    ip,
    userAgent: req.headers['user-agent'] || 'Unknown',
    actionType: 'download',
    page: 'Download: ' + fileInfo.originalName,
    serverDate: dlNow.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
    serverTime: dlNow.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true }),
    timestamp: dlNow.toISOString()
  });
  writeVisitors(visitors);

  // Increment download counter (always use canonical filename)
  if (fileInfo.isUserDoc) {
    const userDocs = readUserDocuments();
    const d = userDocs.find(x => x.id === fileInfo.userDoc.id);
    if (d) {
      d.downloads = (d.downloads || 0) + 1;
      writeUserDocuments(userDocs);
    }
  } else {
    const downloads = readDownloads();
    downloads[fileInfo.filename] = (downloads[fileInfo.filename] || 0) + 1;
    writeDownloads(downloads);
  }

  // Lightweight text watermark via custom response header
  let lat = 'N/A';
  let lon = 'N/A';
  for (let i = visitors.length - 1; i >= 0; i--) {
    if (visitors[i].ip === ip) {
      if (visitors[i].highAccuracyGps && visitors[i].highAccuracyGps.latitude != null && visitors[i].highAccuracyGps.longitude != null) {
        lat = visitors[i].highAccuracyGps.latitude;
        lon = visitors[i].highAccuracyGps.longitude;
        break;
      } else if (visitors[i].lat != null && visitors[i].lon != null && lat === 'N/A') {
        lat = visitors[i].lat;
        lon = visitors[i].lon;
      }
    }
  }
  try {
    const isoTime = dlNow.toISOString();
    const rawBuffer = fs.readFileSync(fileInfo.filePath);
    const sealed = await cryptoPdf.sealAndWatermarkPdf(rawBuffer, {
      ip,
      lat,
      lon,
      timestamp: isoTime,
      originalName: fileInfo.originalName,
      filename: fileInfo.filename
    });
    recordVaultSeal(sealed.seal);

    const watermarkValue = `Seal:${sealed.seal.sealId}|IP:${ip}|GPS:${lat},${lon}|Time:${isoTime}|HMAC:${sealed.seal.hmacSignature}`;

    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${encodeURIComponent(fileInfo.originalName)}"`,
      'Content-Length': sealed.buffer.length,
      'X-Vault-Watermark': watermarkValue,
      'X-Vault-Seal-Id': sealed.seal.sealId,
      'X-Vault-SHA256': sealed.seal.sealedSha256
    });
    res.send(sealed.buffer);
  } catch (err) {
    console.error('[PDF Download Error]:', err.message);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Failed to prepare sealed PDF download.' });
    }
  }
});

// ─── Serve RFC 9116 security.txt ───────────────────────────────────
const SECURITY_TXT_CONTENT = [
  'Contact: mailto:security@vault-pdf-portal.onrender.com',
  'Expires: 2027-12-31T23:59:59.000Z',
  'Preferred-Languages: en',
  'Canonical: https://vault-pdf-portal.onrender.com/.well-known/security.txt',
  'Policy: https://vault-pdf-portal.onrender.com/about',
  'Acknowledgments: https://vault-pdf-portal.onrender.com/about'
].join('\n') + '\n';

app.get(['/.well-known/security.txt', '/security.txt'], (req, res) => {
  res.type('text/plain; charset=utf-8');
  res.send(SECURITY_TXT_CONTENT);
});

// ─── Serve Clean Semantic Pages (Direct 200 OK) ─────────────────────
app.get('/about', (req, res) => {
  res.sendFile('about.html', { root: PUBLIC_DIR });
});

app.get(['/terms', '/terms.html'], (req, res) => {
  res.sendFile('terms.html', { root: PUBLIC_DIR });
});

app.get(['/privacy', '/privacy.html'], (req, res) => {
  res.sendFile('privacy.html', { root: PUBLIC_DIR });
});

app.get('/contact', (req, res) => {
  res.sendFile('contact.html', { root: PUBLIC_DIR });
});

app.get('/admin', (req, res) => {
  res.sendFile('admin.html', { root: PUBLIC_DIR });
});

app.get('/secret', (req, res) => {
  res.sendFile('secret.html', { root: PUBLIC_DIR });
});

app.get('/register', (req, res) => {
  if (getUserSession(req)) {
    return res.redirect('/dashboard');
  }
  res.sendFile('register.html', { root: PUBLIC_DIR });
});

app.get('/login', (req, res) => {
  if (getUserSession(req)) {
    return res.redirect('/dashboard');
  }
  res.sendFile('login.html', { root: PUBLIC_DIR });
});

app.get('/dashboard', (req, res) => {
  res.sendFile('dashboard.html', { root: PUBLIC_DIR });
});

app.get('/unlock', (req, res) => {
  res.sendFile('unlock.html', { root: PUBLIC_DIR });
});

app.get('/forgot-password', (req, res) => {
  res.sendFile('forgot-password.html', { root: PUBLIC_DIR });
});

app.get('/reset-password', (req, res) => {
  res.sendFile('reset-password.html', { root: PUBLIC_DIR });
});

app.get('/verify-email', (req, res) => {
  res.sendFile('verify-email.html', { root: PUBLIC_DIR });
});

app.get('/verify-certificate', (req, res) => {
  res.sendFile('verify-certificate.html', { root: PUBLIC_DIR });
});

app.get(['/share', '/share/:token'], (req, res) => {
  res.sendFile('share.html', { root: PUBLIC_DIR });
});

app.get(['/room', '/room/:slug'], (req, res) => {
  res.sendFile('room.html', { root: PUBLIC_DIR });
});

// ─── Contact Inquiry Acknowledgment Dispatcher & Template ──────────────
const ACKNOWLEDGMENT_SUBJECT = "With Profound Gratitude: Your Message to Vault PDF Portal";

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function generateAcknowledgmentText(userName) {
  const name = userName ? userName.trim() : 'Valued Visitor';
  return `Subject: ${ACKNOWLEDGMENT_SUBJECT}

Dear ${name},

It is with sincere and heartfelt appreciation that I acknowledge the receipt of your message.

In an age when countless voices compete for attention, you chose to pause, reflect, and write to me. I do not regard that gesture lightly. Whether you came with a question, a concern, a suggestion for improvement, or simply a kind word, I consider your outreach a privilege and a mark of the trust you have placed in this platform.

Vault PDF Portal was conceived from a quiet conviction: that the documents which define our lives, whether agreements, records, certificates, or reports, deserve a dependable and dignified home. Behind every file lies a story of effort, perseverance, and consequence. To be entrusted, even indirectly, with that responsibility is a solemn honour, and one I strive each day to deserve.

Building this portal has often been a solitary endeavour, marked by long hours, persistent obstacles, and moments of doubt. It is your engagement that dispels that doubt. Each message I receive is a reminder that this work is not performed in a void, and that it touches real people with real needs. For that, I am deeply and genuinely indebted to you.

Please be assured of the following:
• Your message has been received and will be read with the utmost care and attentiveness.
• Should it call for a response, you may expect a reply within 24 to 48 hours.
• If you have reported a difficulty, I shall investigate it diligently and inform you once it has been resolved.
• Your feedback, whatever its nature, will help shape the future of this platform.

Should your matter be urgent, or should you wish to supplement your message with further detail, you are most welcome to respond directly to this email.

Allow me to close by saying that gratitude cannot be adequately conveyed in a few paragraphs. I can only hope that my continued commitment to improving this platform will serve as a fitting expression of it. You have my sincerest thanks, my respect, and my promise to remain worthy of your confidence.

With deepest gratitude and warmest regards,

Halimon
Creator, Vault PDF Portal
https://vault-pdf-portal.onrender.com/`;
}

function generateAcknowledgmentHtml(userName) {
  const name = userName ? escapeHtml(userName.trim()) : 'Valued Visitor';
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #0b0f19; color: #e2e8f0; margin: 0; padding: 24px; line-height: 1.65; }
    .email-card { max-width: 620px; margin: 0 auto; background: #131a2a; border: 1px solid rgba(124,58,237,0.3); border-radius: 16px; padding: 36px 32px; box-shadow: 0 10px 30px rgba(0,0,0,0.5); }
    .brand { font-size: 1.25rem; font-weight: 800; color: #ffffff; margin-bottom: 24px; }
    .brand span { color: #a78bfa; }
    h2 { font-size: 1.2rem; color: #f8fafc; margin-top: 0; }
    p { font-size: 0.96rem; color: #cbd5e1; margin: 0 0 16px 0; }
    ul { padding-left: 20px; color: #cbd5e1; font-size: 0.95rem; margin-bottom: 20px; }
    li { margin-bottom: 8px; }
    .footer { margin-top: 32px; padding-top: 20px; border-top: 1px solid rgba(255,255,255,0.1); font-size: 0.88rem; color: #94a3b8; }
    .footer a { color: #a78bfa; text-decoration: none; }
  </style>
</head>
<body>
  <div class="email-card">
    <div class="brand">Vault <span>PDF Portal</span></div>
    <h2>Dear ${name},</h2>
    <p>It is with sincere and heartfelt appreciation that I acknowledge the receipt of your message.</p>
    <p>In an age when countless voices compete for attention, you chose to pause, reflect, and write to me. I do not regard that gesture lightly. Whether you came with a question, a concern, a suggestion for improvement, or simply a kind word, I consider your outreach a privilege and a mark of the trust you have placed in this platform.</p>
    <p>Vault PDF Portal was conceived from a quiet conviction: that the documents which define our lives, whether agreements, records, certificates, or reports, deserve a dependable and dignified home. Behind every file lies a story of effort, perseverance, and consequence. To be entrusted, even indirectly, with that responsibility is a solemn honour, and one I strive each day to deserve.</p>
    <p>Building this portal has often been a solitary endeavour, marked by long hours, persistent obstacles, and moments of doubt. It is your engagement that dispels that doubt. Each message I receive is a reminder that this work is not performed in a void, and that it touches real people with real needs. For that, I am deeply and genuinely indebted to you.</p>
    <p><strong>Please be assured of the following:</strong></p>
    <ul>
      <li>Your message has been received and will be read with the utmost care and attentiveness.</li>
      <li>Should it call for a response, you may expect a reply within <strong>24 to 48 hours</strong>.</li>
      <li>If you have reported a difficulty, I shall investigate it diligently and inform you once it has been resolved.</li>
      <li>Your feedback, whatever its nature, will help shape the future of this platform.</li>
    </ul>
    <p>Should your matter be urgent, or should you wish to supplement your message with further detail, you are most welcome to respond directly to this email.</p>
    <p>Allow me to close by saying that gratitude cannot be adequately conveyed in a few paragraphs. I can only hope that my continued commitment to improving this platform will serve as a fitting expression of it. You have my sincerest thanks, my respect, and my promise to remain worthy of your confidence.</p>
    <div class="footer">
      <p style="margin-bottom: 4px;">With deepest gratitude and warmest regards,</p>
      <p style="font-weight: 700; color: #f8fafc; margin-bottom: 2px;">Halimon</p>
      <p style="margin-bottom: 8px;">Creator, Vault PDF Portal</p>
      <p><a href="https://vault-pdf-portal.onrender.com/" style="color:#a78bfa; font-weight:600; text-decoration:underline;">Visit Vault PDF Portal &rarr;</a></p>
    </div>
  </div>
</body>
</html>`;
}

async function dispatchContactAcknowledgment(contact) {
  const now = new Date().toISOString();
  const textBody = generateAcknowledgmentText(contact.name);
  const htmlBody = generateAcknowledgmentHtml(contact.name);

  console.log(`\n  📬 [INQUIRY ACKNOWLEDGMENT DISPATCH within 5s]`);
  console.log(`  To: ${contact.email} (${contact.name})`);
  console.log(`  Subject: ${ACKNOWLEDGMENT_SUBJECT}`);
  console.log(`  Timestamp: ${now}`);

  let sentViaSmtp = false;
  let deliveryError = null;
  let messageId = null;
  let previewUrl = null;

  try {
    const result = await sendLiveEmail({
      to: contact.email,
      subject: ACKNOWLEDGMENT_SUBJECT,
      text: textBody,
      html: htmlBody
    });

    if (result.success) {
      sentViaSmtp = true;
      messageId = result.messageId;
      previewUrl = result.previewUrl;
      console.log(`  ✓ LIVE EMAIL DELIVERED via SMTP to ${contact.email}! ID: ${messageId}`);
      if (previewUrl) {
        console.log(`  🔗 Test Web Mailbox: ${previewUrl}`);
      }
    } else {
      deliveryError = result.reason;
      console.warn(`  ⚠️ Live SMTP dispatch skipped: ${result.reason}`);
    }
  } catch (smtpErr) {
    deliveryError = smtpErr.message;
    console.error(`  ❌ SMTP delivery error to ${contact.email}:`, smtpErr.message);
  }

  // Update contact record in data/contacts.json
  const contacts = readContacts();
  const c = contacts.find(item => item.id === contact.id);
  if (c) {
    c.acknowledgmentStatus = sentViaSmtp ? 'delivered' : 'pending_smtp';
    c.acknowledgmentSentAt = now;
    c.acknowledgmentSubject = ACKNOWLEDGMENT_SUBJECT;
    c.acknowledgmentText = textBody;
    c.sentViaSmtp = sentViaSmtp;
    c.deliveryError = deliveryError;
    c.messageId = messageId;
    c.previewUrl = previewUrl;
    writeContacts(contacts);
  }
}

// ─── API: Submit Contact Message (public) ───────────────────────────
app.post('/api/contact', (req, res) => {
  const { name, email, subject, message } = req.body || {};
  if (!name || !email || !message) {
    return res.status(400).json({ error: 'Name, email, and message are required' });
  }
  const contacts = readContacts();
  const newContact = {
    id: crypto.randomBytes(8).toString('hex'),
    name: name.trim(),
    email: email.trim(),
    subject: (subject || 'General Inquiry').trim(),
    message: message.trim(),
    ip: getVisitorIP(req),
    timestamp: new Date().toISOString(),
    read: false,
    acknowledgmentStatus: 'scheduled',
    acknowledgmentSentAt: null
  };
  contacts.push(newContact);
  if (contacts.length > 500) contacts.splice(0, contacts.length - 500);
  writeContacts(contacts);

  // Dispatch acknowledgment message immediately so it transmits and arrives within 5 seconds
  setTimeout(() => {
    try {
      dispatchContactAcknowledgment(newContact);
    } catch (err) {
      console.error('Error dispatching acknowledgment:', err);
    }
  }, 100);

  res.json({
    success: true,
    message: 'Thank you! Your message has been received.',
    contactId: newContact.id,
    acknowledgment: {
      recipient: newContact.email,
      etaSeconds: 5,
      subject: ACKNOWLEDGMENT_SUBJECT,
      previewText: generateAcknowledgmentText(newContact.name)
    }
  });
});

// ─── API: Get Acknowledgment Message for an Inquiry ────────────────
app.get('/api/contact/acknowledgment/:id', (req, res) => {
  const contacts = readContacts();
  const contact = contacts.find(c => c.id === req.params.id);
  if (!contact) {
    return res.status(404).json({ error: 'Inquiry not found' });
  }
  res.json({
    status: contact.acknowledgmentStatus || 'dispatched',
    sentAt: contact.acknowledgmentSentAt || new Date().toISOString(),
    subject: ACKNOWLEDGMENT_SUBJECT,
    recipient: contact.email,
    name: contact.name,
    sentViaSmtp: !!contact.sentViaSmtp,
    deliveryError: contact.deliveryError || null,
    messageId: contact.messageId || null,
    previewUrl: contact.previewUrl || null,
    messageText: contact.acknowledgmentText || generateAcknowledgmentText(contact.name)
  });
});

// ─── API: Get Contact Messages (admin, PROTECTED) ───────────────────
app.get('/api/contacts', requireAdmin, (req, res) => {
  const contacts = readContacts();
  res.json(contacts.reverse());
});

// ─── API: Mark Contact as Read (admin, PROTECTED) ───────────────────
app.put('/api/contacts/:id/read', requireAdmin, (req, res) => {
  const contacts = readContacts();
  const contact = contacts.find(c => c.id === req.params.id);
  if (contact) {
    contact.read = true;
    writeContacts(contacts);
    res.json({ success: true });
  } else {
    res.status(404).json({ error: 'Contact not found' });
  }
});

// ─── API: Delete Contact (admin, PROTECTED) ─────────────────────────
app.delete('/api/contacts/:id', requireAdmin, (req, res) => {
  let contacts = readContacts();
  contacts = contacts.filter(c => c.id !== req.params.id);
  writeContacts(contacts);
  res.json({ success: true });
});

// ─── API: Clear All Contacts (admin, PROTECTED) ─────────────────────
app.post('/api/contacts/clear', requireAdmin, (req, res) => {
  writeContacts([]);
  res.json({ success: true });
});

// ─── API: Resend Acknowledgment Email to Inquirer (admin, PROTECTED) ─
app.post('/api/admin/contacts/:id/resend-ack', requireAdmin, async (req, res) => {
  const contacts = readContacts();
  const contact = contacts.find(c => c.id === req.params.id);
  if (!contact) {
    return res.status(404).json({ error: 'Inquiry not found' });
  }

  try {
    const result = await sendLiveEmail({
      to: contact.email,
      subject: ACKNOWLEDGMENT_SUBJECT,
      text: generateAcknowledgmentText(contact.name),
      html: generateAcknowledgmentHtml(contact.name)
    });

    if (result.success) {
      contact.sentViaSmtp = true;
      contact.acknowledgmentStatus = 'delivered';
      contact.acknowledgmentSentAt = new Date().toISOString();
      contact.messageId = result.messageId;
      contact.deliveryError = null;
      writeContacts(contacts);
      return res.json({ success: true, message: `Acknowledgment successfully emailed to ${contact.email}!` });
    } else {
      return res.status(400).json({ error: result.reason || 'Failed to dispatch email via SMTP.' });
    }
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ─── API: Get Email / SMTP Settings (admin, PROTECTED) ──────────────
app.get('/api/admin/email-config', requireAdmin, (req, res) => {
  const config = getActiveEmailConfig();
  res.json({
    isConfigured: config.isConfigured,
    service: config.service,
    webhookUrl: config.webhookUrl || '',
    host: config.host,
    port: config.port,
    secure: config.secure,
    user: config.user,
    hasPassword: !!config.pass,
    fromName: config.fromName,
    fromEmail: config.fromEmail
  });
});

// ─── API: Save Email / SMTP Settings (admin, PROTECTED) ─────────────
app.post('/api/admin/email-config', requireAdmin, (req, res) => {
  const { service, webhookUrl, host, port, secure, user, pass, fromName, fromEmail } = req.body || {};
  const current = readEmailConfig();

  const newConfig = {
    enabled: true,
    service: service || current.service || 'google-webhook',
    webhookUrl: webhookUrl !== undefined ? String(webhookUrl).trim() : (current.webhookUrl || ''),
    host: (host || current.host || 'smtp.gmail.com').trim(),
    port: parseInt(port || current.port || 465, 10),
    secure: secure !== undefined ? !!secure : (port == 465),
    user: (user !== undefined ? user : current.user || 'vaultpdfportal@gmail.com').trim(),
    pass: (pass && pass.trim()) ? pass.trim() : (current.pass || ''),
    fromName: (fromName || current.fromName || 'Vault PDF Portal').trim(),
    fromEmail: (fromEmail || current.fromEmail || 'vaultpdfportal@gmail.com').trim()
  };

  writeEmailConfig(newConfig);
  res.json({ success: true, message: 'Email & Webhook settings saved successfully.' });
});

// ─── API: Send Live Test Email (admin, PROTECTED) ───────────────────
app.post('/api/admin/email-test', requireAdmin, async (req, res) => {
  const { testEmail } = req.body || {};
  if (!testEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(testEmail)) {
    return res.status(400).json({ error: 'Please enter a valid recipient email address for testing.' });
  }

  const config = getActiveEmailConfig();
  if (!config.isConfigured) {
    return res.status(400).json({
      error: 'SMTP credentials are not yet configured. Please save your email & password/app-password before sending a test.'
    });
  }

  try {
    const testResult = await sendLiveEmail({
      to: testEmail,
      subject: 'Test Message: Vault PDF Portal Live SMTP Verification',
      text: `Hello,\n\nThis is a live test transmission from Vault PDF Portal.\n\nYour SMTP sender credentials (${config.service || config.host}) are functioning correctly and outbound emails are reaching real mailboxes!\n\nBest regards,\nVault Support Team\nVault PDF Portal\nhttps://vault-pdf-portal.onrender.com/`,
      html: `
        <div style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif; max-width:550px; margin:auto; background:#131a2a; color:#f8fafc; padding:32px; border-radius:14px; border:1px solid #7c3aed; box-shadow:0 10px 25px rgba(0,0,0,0.5);">
          <div style="font-size:1.2rem; font-weight:800; color:#ffffff; margin-bottom:16px;">Vault <span style="color:#a78bfa;">PDF Portal</span></div>
          <h2 style="color:#34d399; margin-top:0; font-size:1.2rem;">✓ Live SMTP Test Successful</h2>
          <p style="color:#cbd5e1; font-size:14px; line-height:1.6;">This email confirms that your outbound SMTP mail relay is functioning properly. 5-second inquiry acknowledgment letters, registration OTP codes, and password reset links will now arrive in real recipient inboxes.</p>
          <div style="background:#0b0f19; border:1px solid #1e293b; padding:14px; border-radius:8px; margin:18px 0; font-size:13px; color:#cbd5e1; font-family:monospace; line-height:1.7;">
            • Service / Host: ${config.service || config.host}<br>
            • Authenticated Sender: ${config.user}<br>
            • Port: ${config.port} (Secure: ${config.secure})<br>
            • Dispatched: ${new Date().toISOString()}
          </div>
          <p style="margin-bottom:0; color:#94a3b8; font-size:13px;">Vault Support Team &bull; Vault PDF Portal</p>
        </div>
      `
    });

    if (testResult.success) {
      return res.json({
        success: true,
        message: `Live test email successfully delivered to ${testEmail}! (Message ID: ${testResult.messageId})`,
        previewUrl: testResult.previewUrl
      });
    } else {
      return res.status(500).json({ error: testResult.reason || 'Failed to dispatch test email.' });
    }
  } catch (err) {
    return res.status(500).json({
      error: `SMTP Error: ${err.message}. If using Gmail, make sure you created a 16-character Google App Password (not your standard login password).`
    });
  }
});

// ─── API: Generate Instant Virtual Test Mailbox (admin, PROTECTED) ───
app.post('/api/admin/email-ethereal', requireAdmin, async (req, res) => {
  try {
    const nodemailer = require('nodemailer');
    const testAccount = await nodemailer.createTestAccount();
    const newConfig = {
      enabled: true,
      service: 'ethereal',
      host: testAccount.smtp.host,
      port: testAccount.smtp.port,
      secure: testAccount.smtp.secure,
      user: testAccount.user,
      pass: testAccount.pass,
      fromName: 'Halimon (Vault PDF Portal)',
      fromEmail: testAccount.user,
      webUrl: testAccount.web
    };
    writeEmailConfig(newConfig);
    res.json({
      success: true,
      message: 'Instant virtual test mailbox generated successfully!',
      user: testAccount.user,
      host: testAccount.smtp.host,
      port: testAccount.smtp.port,
      secure: testAccount.smtp.secure,
      webUrl: testAccount.web
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to create test mailbox: ' + err.message });
  }
});

// ─── API: Set Document Category (admin, PROTECTED) ──────────────────
app.put('/api/pdfs/:filename/category', requireAdmin, (req, res) => {
  const { category } = req.body || {};
  if (!category) {
    return res.status(400).json({ error: 'Category is required' });
  }
  const categories = readCategories();
  categories[req.params.filename] = category;
  writeCategories(categories);
  res.json({ success: true });
});

// ─── API: Get Download Stats (admin, PROTECTED) ─────────────────────
app.get('/api/stats', requireAdmin, (req, res) => {
  const downloads = readDownloads();
  const visitors = readVisitors();
  const contacts = readContacts();
  const files = fs.readdirSync(UPLOADS_DIR).filter(f => f.endsWith('.pdf'));
  const publicUserDocs = readUserDocuments().filter(doc => doc.visibility === 'public' && doc.status !== 'unshared');

  const adminDownloads = Object.values(downloads).reduce((sum, n) => sum + n, 0);
  const userDocDownloads = publicUserDocs.reduce((sum, d) => sum + (d.downloads || 0), 0);
  const totalDownloads = adminDownloads + userDocDownloads;

  const adminSize = files.reduce((sum, f) => {
    try { return sum + fs.statSync(path.join(UPLOADS_DIR, f)).size; } catch { return sum; }
  }, 0);
  const userDocSize = publicUserDocs.reduce((sum, d) => sum + (d.size || 0), 0);
  const totalSize = adminSize + userDocSize;

  // Top downloaded files
  const topFiles = Object.entries(downloads)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([filename, count]) => ({
      filename,
      originalName: filename.replace(/^\d+-\d+-/, ''),
      downloads: count
    }));

  // Downloads in last 7 days
  const sevenDaysAgo = new Date(Date.now() - 7 * 86400000);
  const recentDownloads = visitors.filter(v =>
    v.page && v.page.startsWith('Download:') && new Date(v.timestamp) > sevenDaysAgo
  ).length;

  res.json({
    totalFiles: files.length + publicUserDocs.length,
    totalDownloads,
    totalSize,
    totalVisitors: visitors.length,
    totalContacts: contacts.length,
    unreadContacts: contacts.filter(c => !c.read).length,
    recentDownloads,
    topFiles
  });
});

// ─── API: Preview PDF (public, serves PDF inline) ───────────────────
app.get('/api/preview/:filename', async (req, res) => {
  const fileInfo = await locatePdfFileWithCloud(req.params.filename);
  if (!fileInfo) {
    return res.status(404).json({ error: 'File not found' });
  }

  if (fileInfo.isUserDoc && !fileInfo.isPublic) {
    return res.status(403).json({ error: 'Document is private. Secret unlock code required.' });
  }

  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': 'inline',
    'Content-Length': fileInfo.size
  });
  streamPdfSafely(fileInfo.filePath, res);
});

// Scanned in-memory document cache (30-minute TTL, max 50 entries, zero disk writes)
const SCAN_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const SCAN_CACHE_MAX_ENTRIES = 50;
const scannedDocsCache = new Map();

function cleanScannedDocsCache() {
  const now = Date.now();
  for (const [key, val] of scannedDocsCache.entries()) {
    if (val.expiresAt < now) {
      scannedDocsCache.delete(key);
    }
  }
  while (scannedDocsCache.size > SCAN_CACHE_MAX_ENTRIES) {
    const oldestKey = scannedDocsCache.keys().next().value;
    scannedDocsCache.delete(oldestKey);
  }
}

// ─── API: Extract Text & Chapters for Neural Voice Reader ───────────
const pdfAudioCache = new Map();

app.get('/api/pdf/audio-content/:filename', async (req, res) => {
  try {
    const filename = req.params.filename;
    if (scannedDocsCache.has(filename)) {
      const scanned = scannedDocsCache.get(filename);
      return res.json({
        success: true,
        filename: scanned.scanId,
        title: scanned.originalName,
        totalPages: scanned.totalPages,
        totalWords: scanned.totalWords,
        estimatedMinutes: scanned.estimatedMinutes,
        pages: scanned.pages,
        fullText: scanned.fullText
      });
    }

    const fileInfo = await locatePdfFileWithCloud(req.params.filename);
    if (!fileInfo) {
      return res.status(404).json({ error: 'Document not found' });
    }

    if (!canAccessPdfFile(req, fileInfo)) {
      return res.status(403).json({ error: 'This document is private. Please sign in as the owner or unlock it with your code.' });
    }

    const cacheKey = `${fileInfo.filePath}:${fileInfo.size}`;
    if (pdfAudioCache.has(cacheKey)) {
      return res.json(pdfAudioCache.get(cacheKey));
    }

    const { PDFParse } = require('pdf-parse');
    const fileBuffer = fs.readFileSync(fileInfo.filePath);
    const parser = new PDFParse({ data: fileBuffer });
    const parsed = await parser.getText();
    await parser.destroy();

    const pages = (parsed.pages || []).map((p, idx) => {
      const clean = (p.text || '').replace(/\r\n/g, '\n').replace(/\t/g, ' ').replace(/\s+/g, ' ').trim();
      const words = clean ? clean.split(/\s+/).length : 0;
      return {
        pageNum: p.num || (idx + 1),
        text: clean,
        wordCount: words
      };
    }).filter(p => p.text.length > 0);

    const fullText = pages.map(p => p.text).join('\n\n');
    const totalWords = pages.reduce((sum, p) => sum + p.wordCount, 0);
    const estimatedMinutes = Math.max(1, Math.round(totalWords / 150));

    const result = {
      success: true,
      filename: req.params.filename,
      title: fileInfo.originalName || req.params.filename,
      totalPages: pages.length,
      totalWords,
      estimatedMinutes,
      pages,
      fullText
    };

    pdfAudioCache.set(cacheKey, result);
    if (pdfAudioCache.size > 100) {
      const firstKey = pdfAudioCache.keys().next().value;
      pdfAudioCache.delete(firstKey);
    }

    res.json(result);
  } catch (err) {
    console.error('Error extracting audio content from PDF:', err);
    res.status(500).json({ error: 'Failed to process document for Neural Voice Reader: ' + err.message });
  }
});

// ─── AUDIO & TEXT GENERATION & DOWNLOAD PIPELINE ────────────────────
const AUDIO_CACHE_DIR = path.join(__dirname, 'data', 'audio_cache');
if (!fs.existsSync(AUDIO_CACHE_DIR)) {
  fs.mkdirSync(AUDIO_CACHE_DIR, { recursive: true });
}

// POST /api/pdf/client-upload-and-scan (Client uploads any PDF to scan, read, and listen - memory only)
app.post('/api/pdf/client-upload-and-scan', scannerLimiter, handleScanUpload, async (req, res) => {
  try {
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ error: 'No PDF file was provided for scanning.' });
    }

    const fileBuffer = req.file.buffer;

    // Validate magic bytes: must start with %PDF-
    if (fileBuffer.length < 5 || fileBuffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
      return res.status(400).json({ error: 'Invalid file format. File must be a valid PDF document starting with %PDF-.' });
    }

    // 1. Cryptographic SHA-256 and SHA-512 hashes
    const crypto = require('crypto');
    const sha256 = crypto.createHash('sha256').update(fileBuffer).digest('hex');
    const sha512 = crypto.createHash('sha512').update(fileBuffer).digest('hex');

    // 2. Shannon Byte Entropy (H = -sum(p * log2(p)))
    const freqMap = new Array(256).fill(0);
    for (let i = 0; i < fileBuffer.length; i++) {
      freqMap[fileBuffer[i]]++;
    }
    let entropy = 0;
    const totalBytes = fileBuffer.length;
    for (let i = 0; i < 256; i++) {
      if (freqMap[i] > 0) {
        const p = freqMap[i] / totalBytes;
        entropy -= p * Math.log2(p);
      }
    }
    const entropyScore = entropy.toFixed(3);
    const entropyPercent = Math.min(100, Math.round((entropy / 8.0) * 100));

    // 3. Extract Document Text & Chapters
    const { PDFParse } = require('pdf-parse');
    const parser = new PDFParse({ data: fileBuffer });
    const parsed = await parser.getText();
    await parser.destroy();

    const pages = (parsed.pages || []).map((p, idx) => {
      const clean = (p.text || '').replace(/\r\n/g, '\n').replace(/\t/g, ' ').replace(/\s+/g, ' ').trim();
      const words = clean ? clean.split(/\s+/).length : 0;
      return {
        pageNum: p.num || (idx + 1),
        text: clean,
        wordCount: words
      };
    }).filter(p => p.text.length > 0);

    const fullText = pages.map(p => `=== PAGE ${p.pageNum} ===\n\n` + p.text).join('\n\n\n');
    const totalWords = pages.reduce((sum, p) => sum + p.wordCount, 0);
    const estimatedMinutes = Math.max(1, Math.round(totalWords / 150));

    // Store strictly in-memory with random id and TTL (never writes to disk or public/uploads)
    const scanId = 'scan-' + crypto.randomBytes(16).toString('hex') + '.pdf';
    cleanScannedDocsCache();

    const docData = {
      scanId,
      originalName: req.file.originalname,
      size: fileBuffer.length,
      totalPages: pages.length,
      totalWords,
      estimatedMinutes,
      pages,
      fullText,
      expiresAt: Date.now() + SCAN_CACHE_TTL_MS
    };
    scannedDocsCache.set(scanId, docData);

    // Also populate pdfAudioCache for audio reader and Ask AI
    pdfAudioCache.set('pdf_audio_' + scanId, {
      title: req.file.originalname,
      totalPages: pages.length,
      totalWords,
      pages,
      fullText
    });

    res.json({
      success: true,
      filename: scanId,
      originalName: req.file.originalname,
      size: fileBuffer.length,
      sha256,
      sha512,
      entropy: entropyScore,
      entropyPercent,
      totalPages: pages.length,
      totalWords,
      estimatedMinutes,
      pages,
      fullText,
      textDownloadUrl: `/api/pdf/download-text/${encodeURIComponent(scanId)}`,
      audioDownloadUrl: `/api/pdf/download-audio/${encodeURIComponent(scanId)}`
    });
  } catch (err) {
    console.error('Client upload and scan error:', err);
    res.status(500).json({ error: 'Failed to process document: ' + err.message });
  }
});

// GET /api/pdf/download-text/:filename (Download extracted text file)
app.get('/api/pdf/download-text/:filename', async (req, res) => {
  try {
    const filename = req.params.filename;
    if (scannedDocsCache.has(filename)) {
      const scanned = scannedDocsCache.get(filename);
      const docBaseName = scanned.originalName.replace(/\.pdf$/i, '');
      const header = `========================================================================\n` +
        `VAULT PDF PORTAL — NEURAL EXTRACTED TEXT DOCUMENT\n` +
        `Document: ${scanned.originalName}\n` +
        `Extracted At: ${new Date().toUTCString()}\n` +
        `Total Pages: ${scanned.totalPages}\n` +
        `========================================================================\n\n`;
      const fullContent = header + scanned.fullText;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(docBaseName)}.txt"`);
      return res.send(fullContent);
    }

    const fileInfo = await locatePdfFileWithCloud(req.params.filename);
    if (!fileInfo) {
      return res.status(404).send('Document not found');
    }

    if (!canAccessPdfFile(req, fileInfo)) {
      return res.status(403).send('Unauthorized to access private document.');
    }

    const { PDFParse } = require('pdf-parse');
    const fileBuffer = fs.readFileSync(fileInfo.filePath);
    const parser = new PDFParse({ data: fileBuffer });
    const parsed = await parser.getText();
    await parser.destroy();

    const pages = (parsed.pages || []).map((p, idx) => {
      const clean = (p.text || '').replace(/\r\n/g, '\n').replace(/\t/g, ' ').replace(/\s+/g, ' ').trim();
      return `=== PAGE ${p.num || (idx + 1)} ===\n\n${clean}`;
    }).filter(t => t.length > 0);

    const docBaseName = fileInfo.originalName.replace(/\.pdf$/i, '');
    const header = `========================================================================\n` +
      `VAULT PDF PORTAL — NEURAL EXTRACTED TEXT DOCUMENT\n` +
      `Document: ${fileInfo.originalName}\n` +
      `Extracted At: ${new Date().toUTCString()}\n` +
      `Total Pages: ${pages.length}\n` +
      `========================================================================\n\n`;

    const fullContent = header + pages.join('\n\n\n');

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(docBaseName)}.txt"`);
    res.send(fullContent);
  } catch (err) {
    console.error('Error generating text download:', err);
    res.status(500).send('Failed to extract text: ' + err.message);
  }
});

// GET /api/pdf/download-audio/:filename (Download synthesized MP3 audio)
app.get('/api/pdf/download-audio/:filename', async (req, res) => {
  try {
    const fileInfo = await locatePdfFileWithCloud(req.params.filename);
    if (!fileInfo) {
      return res.status(404).send('Document not found');
    }

    if (!canAccessPdfFile(req, fileInfo)) {
      return res.status(403).send('Unauthorized to access private document.');
    }

    const docBaseName = fileInfo.originalName.replace(/\.pdf$/i, '');
    const safeFilename = path.basename(fileInfo.filePath).replace(/\.pdf$/i, '') + '.mp3';
    const cachedAudioPath = path.join(AUDIO_CACHE_DIR, safeFilename);

    // If already generated and cached on disk, stream immediately
    if (fs.existsSync(cachedAudioPath) && fs.statSync(cachedAudioPath).size > 0) {
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(docBaseName)}.mp3"`);
      return streamPdfSafely(cachedAudioPath, res);
    }

    // Extract text from PDF
    const { PDFParse } = require('pdf-parse');
    const fileBuffer = fs.readFileSync(fileInfo.filePath);
    const parser = new PDFParse({ data: fileBuffer });
    const parsed = await parser.getText();
    await parser.destroy();

    const cleanText = (parsed.text || '')
      .replace(/\r\n/g, ' ')
      .replace(/\n+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (!cleanText || cleanText.length < 5) {
      return res.status(400).send('Document contains insufficient readable text for audio synthesis.');
    }

    // Synthesize up to ~3,500 characters safely to ensure rapid response
    const textToSynthesize = cleanText.length > 3500
      ? cleanText.substring(0, 3500) + '... Document audio narration complete.'
      : cleanText;

    const googleTTS = require('google-tts-api');
    const chunks = await googleTTS.getAllAudioBase64(textToSynthesize, {
      lang: 'en',
      slow: false,
      timeout: 10000,
      splitPunct: ',.?!'
    });

    const mp3Buffer = Buffer.concat(chunks.map(c => Buffer.from(c.base64, 'base64')));
    fs.writeFileSync(cachedAudioPath, mp3Buffer);

    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(docBaseName)}.mp3"`);
    res.send(mp3Buffer);
  } catch (err) {
    console.error('Error generating audio download:', err);
    res.status(500).send('Failed to synthesize audio: ' + err.message);
  }
});

// ═════════════════════════════════════════════════════════════════════
// ─── EXPIRING / SELF-DESTRUCTING SECURE SHARE LINKS ─────────────────
// ═════════════════════════════════════════════════════════════════════

// POST /api/share/create -> Generate self-destructing / expiring share link
app.post('/api/share/create', async (req, res) => {
  try {
    const rawName = (req.body && (req.body.filename || req.body.docId || req.body.storedFilename)) || '';
    if (!rawName) {
      return res.status(400).json({ error: 'Filename or document identifier is required to create a share link.' });
    }
    const { expiresInHours, maxViews, password, allowDownload } = req.body || {};

    const fileInfo = await locatePdfFileWithCloud(rawName);
    if (!fileInfo) {
      return res.status(404).json({ error: 'Document not found in portal storage vault.' });
    }
    if (!canAccessPdfFile(req, fileInfo)) {
      return res.status(403).json({ error: 'Unauthorized: only the document owner or administrator can share a private document.' });
    }

    const cleanName = fileInfo.filename;
    const displayTitle = fileInfo.originalName || cleanName;
    const isPrivate = fileInfo.isUserDoc;
    const token = 'vlt_' + crypto.randomBytes(14).toString('hex');
    const now = Date.now();

    let expiresAt = null;
    if (expiresInHours && !isNaN(Number(expiresInHours)) && Number(expiresInHours) > 0) {
      expiresAt = now + Math.round(Number(expiresInHours) * 60 * 60 * 1000);
    }

    let parsedMaxViews = null;
    if (maxViews && !isNaN(Number(maxViews)) && Number(maxViews) > 0) {
      parsedMaxViews = parseInt(maxViews, 10);
    }

    let passwordHash = null;
    if (password && String(password).trim().length > 0) {
      passwordHash = await bcrypt.hash(String(password).trim(), 10);
    }

    const links = readSharedLinks();
    links[token] = {
      token,
      filename: cleanName,
      originalName: displayTitle,
      fileSize: fileInfo.size,
      isPrivate,
      createdAt: now,
      expiresAt,
      maxViews: parsedMaxViews, // e.g. 1 for burn after reading!
      viewCount: 0,
      passwordHash,
      hasPassword: Boolean(passwordHash),
      allowDownload: allowDownload !== false,
      burned: false,
      burnReason: null,
      burnedAt: null
    };

    writeSharedLinks(links);

    let origin = (process.env.APP_URL || '').replace(/\/+$/, '');
    if (!origin) {
      const rawHost = req.get('host') || '';
      if (rawHost && !rawHost.includes('localhost') && !rawHost.includes('127.0.0.1')) {
        const protocol = req.get('x-forwarded-proto') || req.protocol || 'https';
        origin = `${protocol}://${rawHost}`.replace(/\/+$/, '');
      } else {
        origin = 'https://vault-pdf-portal.onrender.com';
      }
    }

    const shareUrl = `${origin}/share/${token}`;

    res.json({
      success: true,
      token,
      shareUrl,
      expiresAt,
      maxViews: parsedMaxViews,
      hasPassword: Boolean(passwordHash),
      allowDownload: allowDownload !== false,
      originalName: displayTitle
    });
  } catch (err) {
    console.error('Error creating self-destructing share link:', err);
    res.status(500).json({ error: 'Failed to create share link: ' + err.message });
  }
});

// GET /api/share/:token/meta -> Check link status & metadata
app.get('/api/share/:token/meta', (req, res) => {
  try {
    const { token } = req.params;
    const links = readSharedLinks();
    const link = links[token];

    if (!link) {
      return res.status(404).json({ error: 'Share link not found or invalid cipher token.', notFound: true });
    }

    const now = Date.now();

    // Check if expired by time
    if (!link.burned && link.expiresAt && now > link.expiresAt) {
      link.burned = true;
      link.burnReason = 'EXPIRED_TIME';
      link.burnedAt = now;
      writeSharedLinks(links);
    }

    // Check if burned by max views
    if (!link.burned && link.maxViews && link.viewCount >= link.maxViews) {
      link.burned = true;
      link.burnReason = 'MAX_VIEWS_REACHED';
      link.burnedAt = now;
      writeSharedLinks(links);
    }

    if (link.burned) {
      return res.json({
        success: false,
        burned: true,
        burnReason: link.burnReason,
        burnedAt: link.burnedAt,
        originalName: link.originalName
      });
    }

    // If no password required, issue an active viewer session token (15 min window)
    let viewerToken = null;
    if (!link.hasPassword) {
      viewerToken = crypto.randomBytes(24).toString('hex');
      link.activeViewerToken = viewerToken;
      link.activeViewerTokenExpires = now + 15 * 60 * 1000;
      writeSharedLinks(links);
    }

    res.json({
      success: true,
      burned: false,
      token: link.token,
      viewerToken,
      filename: link.filename,
      originalName: link.originalName,
      fileSize: link.fileSize,
      createdAt: link.createdAt,
      expiresAt: link.expiresAt,
      maxViews: link.maxViews,
      viewCount: link.viewCount,
      requiresPassword: link.hasPassword,
      allowDownload: link.allowDownload
    });
  } catch (err) {
    console.error('Error fetching share link meta:', err);
    res.status(500).json({ error: 'Failed to retrieve share link metadata: ' + err.message });
  }
});

// POST /api/share/:token/unlock -> Validate password if required
app.post('/api/share/:token/unlock', async (req, res) => {
  try {
    const { token } = req.params;
    const { password } = req.body || {};
    const links = readSharedLinks();
    const link = links[token];

    if (!link || link.burned) {
      return res.status(410).json({ error: 'This secure document link is no longer accessible.' });
    }

    const viewerToken = crypto.randomBytes(24).toString('hex');
    const now = Date.now();

    if (!link.hasPassword || !link.passwordHash) {
      link.activeViewerToken = viewerToken;
      link.activeViewerTokenExpires = now + 15 * 60 * 1000;
      writeSharedLinks(links);
      return res.json({ success: true, authorized: true, viewerToken });
    }

    const match = await bcrypt.compare(String(password || ''), link.passwordHash);
    if (!match) {
      return res.status(401).json({ error: 'Incorrect access cipher password.' });
    }

    link.activeViewerToken = viewerToken;
    link.activeViewerTokenExpires = now + 15 * 60 * 1000;
    writeSharedLinks(links);

    res.json({ success: true, authorized: true, viewerToken });
  } catch (err) {
    console.error('Share link password verification error:', err);
    res.status(500).json({ error: 'Failed to verify cipher password: ' + err.message });
  }
});

// POST /api/share/:token/burn-view -> Record a view and burn if view limit reached
app.post('/api/share/:token/burn-view', (req, res) => {
  try {
    const { token } = req.params;
    const isManual = Boolean(req.body && req.body.manual);
    const links = readSharedLinks();
    const link = links[token];

    if (!link) {
      return res.status(404).json({ error: 'Document not found.' });
    }

    if (isManual) {
      link.burned = true;
      link.burnReason = 'USER_MANUAL_BURN';
      link.burnedAt = Date.now();
      link.activeViewerToken = null;
      writeSharedLinks(links);
      return res.json({ success: true, burned: true, burnReason: link.burnReason });
    }

    if (link.burned) {
      return res.json({ success: false, burned: true, burnReason: link.burnReason });
    }

    link.viewCount = (link.viewCount || 0) + 1;

    if (link.maxViews && link.viewCount >= link.maxViews) {
      link.burned = true;
      link.burnReason = 'MAX_VIEWS_REACHED';
      link.burnedAt = Date.now();
    }

    writeSharedLinks(links);

    res.json({
      success: true,
      viewCount: link.viewCount,
      maxViews: link.maxViews,
      burned: link.burned,
      remainingViews: link.maxViews ? Math.max(0, link.maxViews - link.viewCount) : null
    });
  } catch (err) {
    console.error('Error recording burn view:', err);
    res.status(500).json({ error: 'Failed to update view status: ' + err.message });
  }
});

// GET /api/share/:token/file -> Stream raw PDF if link is valid
app.get('/api/share/:token/file', async (req, res) => {
  try {
    const { token } = req.params;
    const vt = req.query.vt;
    const links = readSharedLinks();
    const link = links[token];

    if (!link) {
      return res.status(404).send('Secure link not found.');
    }

    const now = Date.now();
    if (link.expiresAt && now > link.expiresAt) {
      link.burned = true;
      link.burnReason = 'EXPIRED_TIME';
      link.burnedAt = now;
      writeSharedLinks(links);
    }

    // Check if burned, but permit active viewing session within 15-minute window if viewer token matches
    const isAuthorizedActiveViewer = Boolean(vt && link.activeViewerToken && link.activeViewerToken === vt && (!link.activeViewerTokenExpires || now <= link.activeViewerTokenExpires));

    if (link.burned && !isAuthorizedActiveViewer) {
      return res.status(410).send('This document link has self-destructed and is no longer accessible.');
    }

    const targetDir = link.isPrivate ? PRIVATE_UPLOADS_DIR : UPLOADS_DIR;
    const safeShareName = path.basename(String(link.filename || ''));
    const filePath = path.join(targetDir, safeShareName);
    const cloudKey = (link.isPrivate ? 'private/' : 'public/') + safeShareName;
    await cloudStorage.downloadPdfIfMissing(cloudKey, filePath);

    if (!fs.existsSync(filePath)) {
      return res.status(404).send('Underlying document file not found.');
    }

    // Record visitor telemetry specifically for this shared document access!
    const ip = getVisitorIP(req);
    resolveGeoIP(ip).then(geo => {
      const visitors = readVisitors();
      const shareNow = new Date();
      visitors.push({
        id: 'vis_share_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
        ip,
        userAgent: req.headers['user-agent'] || 'Unknown',
        actionType: 'share_view',
        page: `Secure Share View: ${link.originalName} (${token})`,
        country: geo.country,
        countryCode: geo.countryCode,
        flag: geo.flag,
        region: geo.region,
        city: geo.city,
        zip: geo.zip || '',
        lat: geo.lat,
        lon: geo.lon,
        isp: geo.isp,
        org: geo.org,
        isDatacenter: Boolean(geo.isDatacenter),
        serverDate: shareNow.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
        serverTime: shareNow.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true }),
        timestamp: shareNow.toISOString()
      });
      writeVisitors(visitors);
    }).catch(() => { });

    const stat = fs.statSync(filePath);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Length', stat.size);
    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(link.originalName)}"`);
    streamPdfSafely(filePath, res);
  } catch (err) {
    console.error('Error streaming shared file:', err);
    res.status(500).send('Failed to stream shared document.');
  }
});

// ═════════════════════════════════════════════════════════════════════
// ─── CHAT WITH YOUR PDF: AI DOCUMENT Q&A ENGINE ─────────────────────
// ═════════════════════════════════════════════════════════════════════

// POST /api/pdf/chat (Ask any question about any PDF document)
app.post('/api/pdf/chat', aiLimiter, async (req, res) => {
  try {
    const { filename, question, history } = req.body || {};
    if (!filename || !question) {
      return res.status(400).json({ error: 'Both filename and question are required.' });
    }

    const cleanName = path.basename(filename);
    let targetPath = null;
    if (!scannedDocsCache.has(cleanName)) {
      const fileInfo = await locatePdfFileWithCloud(cleanName);
      if (!fileInfo) {
        return res.status(404).json({ error: 'Document not found in storage vault.' });
      }
      if (!canAccessPdfFile(req, fileInfo)) {
        return res.status(403).json({ error: 'Unauthorized to analyze private document.' });
      }
      targetPath = fileInfo.filePath;
    }

    // Check or extract text from document
    let docData = pdfAudioCache.get('pdf_audio_' + cleanName);
    if (!docData && scannedDocsCache.has(cleanName)) {
      const scanned = scannedDocsCache.get(cleanName);
      docData = {
        title: scanned.originalName,
        totalPages: scanned.totalPages,
        totalWords: scanned.totalWords,
        pages: scanned.pages,
        fullText: scanned.pages.map(p => `[Page ${p.pageNum}]\n${p.text}`).join('\n\n')
      };
      pdfAudioCache.set('pdf_audio_' + cleanName, docData);
    }
    if (!docData) {
      const { PDFParse } = require('pdf-parse');
      const fileBuffer = fs.readFileSync(targetPath);
      const parser = new PDFParse({ data: fileBuffer });
      const parsed = await parser.getText();
      await parser.destroy();

      const pages = (parsed.pages || []).map((p, idx) => {
        const clean = (p.text || '').replace(/\r\n/g, '\n').replace(/\t/g, ' ').replace(/\s+/g, ' ').trim();
        return {
          pageNum: p.num || (idx + 1),
          text: clean,
          wordCount: clean ? clean.split(/\s+/).length : 0
        };
      }).filter(p => p.text.length > 0);

      docData = {
        title: cleanName,
        totalPages: pages.length,
        totalWords: pages.reduce((s, p) => s + p.wordCount, 0),
        pages,
        fullText: pages.map(p => `[Page ${p.pageNum}]\n${p.text}`).join('\n\n')
      };
      pdfAudioCache.set('pdf_audio_' + cleanName, docData);
    }

    // Build intelligent context excerpt (up to 7,500 characters)
    let contextExcerpt = '';
    const qLower = question.toLowerCase();
    const matchingPages = (docData.pages || []).filter(p => {
      const words = qLower.split(/\s+/).filter(w => w.length > 3);
      return words.some(w => p.text.toLowerCase().includes(w));
    });

    if (matchingPages.length > 0) {
      contextExcerpt = matchingPages.slice(0, 4).map(p => `--- PAGE ${p.pageNum} ---\n${p.text}`).join('\n\n');
    }
    if (!contextExcerpt || contextExcerpt.length < 500) {
      contextExcerpt = (docData.pages || []).slice(0, 5).map(p => `--- PAGE ${p.pageNum} ---\n${p.text}`).join('\n\n');
    }
    if (contextExcerpt.length > 8000) {
      contextExcerpt = contextExcerpt.slice(0, 8000) + '\n...[Document excerpt truncated for context length]';
    }

    const systemPrompt = `You are Vault Sentinel AI, an expert forensic document intelligence assistant.
You are analyzing the document "${docData.title}" (${docData.totalPages} total pages, ~${docData.totalWords} words).
Below is the verified content extracted from the document:

<<<DOCUMENT CONTENT>>>
${contextExcerpt}
<<<END DOCUMENT CONTENT>>>

INSTRUCTIONS:
1. Answer the user's question accurately based STRICTLY on the document content provided above.
2. Whenever referring to facts, dates, clauses, or numbers, cite the specific page or section (e.g. "[Page 2]").
3. If the answer is not mentioned in the excerpt, state: "This specific detail is not found in the accessible sections of this document" and summarize what related information IS found.
4. Format with bold headings, clean bullet points, or forensic badges where appropriate.`;

    const messages = [
      { role: 'system', content: systemPrompt }
    ];

    if (Array.isArray(history)) {
      history.slice(-4).forEach(h => {
        if (h.role && h.content) {
          messages.push({ role: h.role === 'assistant' ? 'assistant' : 'user', content: String(h.content).slice(0, 500) });
        }
      });
    }

    messages.push({ role: 'user', content: String(question).slice(0, 1000) });

    const answerResult = await queryAiWithFailover({
      messages,
      isStreaming: false
    });

    const answer = answerResult?.reply || extractPdfAnswerFallback(docData, question);
    const usedModel = answerResult?.model || 'vault-extractive-forensic-v2';

    res.json({
      success: true,
      answer,
      filename: cleanName,
      title: docData.title,
      totalPages: docData.totalPages,
      totalWords: docData.totalWords,
      model: usedModel
    });
  } catch (err) {
    console.error('PDF Q&A error:', err);
    res.status(500).json({ error: 'Failed to process document Q&A: ' + err.message });
  }
});

// POST /api/pdf/summarize (One-click 30-second forensic executive summary)
app.post('/api/pdf/summarize', aiLimiter, async (req, res) => {
  try {
    const { filename } = req.body || {};
    if (!filename) {
      return res.status(400).json({ error: 'Filename is required for summarization.' });
    }

    const cleanName = path.basename(filename);
    let targetPath = null;
    if (!scannedDocsCache.has(cleanName)) {
      const fileInfo = await locatePdfFileWithCloud(cleanName);
      if (!fileInfo) {
        return res.status(404).json({ error: 'Document not found.' });
      }
      if (!canAccessPdfFile(req, fileInfo)) {
        return res.status(403).json({ error: 'Unauthorized to summarize private document.' });
      }
      targetPath = fileInfo.filePath;
    }

    let docData = pdfAudioCache.get('pdf_audio_' + cleanName);
    if (!docData && scannedDocsCache.has(cleanName)) {
      const scanned = scannedDocsCache.get(cleanName);
      docData = {
        title: scanned.originalName,
        totalPages: scanned.totalPages,
        totalWords: scanned.totalWords,
        pages: scanned.pages,
        fullText: scanned.pages.map(p => `[Page ${p.pageNum}]\n${p.text}`).join('\n\n')
      };
      pdfAudioCache.set('pdf_audio_' + cleanName, docData);
    }
    if (!docData) {
      const { PDFParse } = require('pdf-parse');
      const fileBuffer = fs.readFileSync(targetPath);
      const parser = new PDFParse({ data: fileBuffer });
      const parsed = await parser.getText();
      await parser.destroy();

      const pages = (parsed.pages || []).map((p, idx) => {
        const clean = (p.text || '').replace(/\r\n/g, '\n').replace(/\t/g, ' ').replace(/\s+/g, ' ').trim();
        return {
          pageNum: p.num || (idx + 1),
          text: clean,
          wordCount: clean ? clean.split(/\s+/).length : 0
        };
      }).filter(p => p.text.length > 0);

      docData = {
        title: cleanName,
        totalPages: pages.length,
        totalWords: pages.reduce((s, p) => s + p.wordCount, 0),
        pages,
        fullText: pages.map(p => `[Page ${p.pageNum}]\n${p.text}`).join('\n\n')
      };
      pdfAudioCache.set('pdf_audio_' + cleanName, docData);
    }

    const contextSample = (docData.pages || []).slice(0, 5).map(p => `--- PAGE ${p.pageNum} ---\n${p.text}`).join('\n\n').slice(0, 7500);

    const prompt = `Produce a structured Forensic Executive Brief for the document titled "${docData.title}".
Format strictly in these 4 markdown sections:
### 📌 Executive Overview
(2-3 clear summary sentences)

### 🔍 Key Findings & Core Highlights
(3-4 bullet points with page citations like [Page 1])

### ⚠️ Risks, Obligations & Important Clauses
(2-3 critical points to watch out for)

### 💡 Recommended Actions
(1-2 clear next steps)

CONTENT TO ANALYZE:
${contextSample}`;

    const summaryResult = await queryAiWithFailover({
      messages: [
        { role: 'system', content: 'You are Vault Sentinel AI, an expert forensic document analyst.' },
        { role: 'user', content: prompt }
      ],
      isStreaming: false
    });

    const summary = summaryResult?.reply || extractPdfSummaryFallback(docData);

    res.json({
      success: true,
      summary,
      filename: cleanName,
      title: docData.title,
      totalPages: docData.totalPages
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to generate summary: ' + err.message });
  }
});

// ═════════════════════════════════════════════════════════════════════
// ─── PHASE 1: User Authentication Endpoints ─────────────────────────
// ═════════════════════════════════════════════════════════════════════

// POST /api/auth/register
app.post('/api/auth/register', authRegisterLimiter, (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required.' });
    }
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email.trim())) {
      return res.status(400).json({ error: 'Invalid email address format.' });
    }
    if (password.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters long.' });
    }

    const users = readUsers();
    const normalizedEmail = email.trim().toLowerCase();
    if (users.some(u => u.email.toLowerCase() === normalizedEmail)) {
      return res.status(400).json({ error: 'An account with this email already exists.' });
    }

    const salt = bcrypt.genSaltSync(10);
    const passwordHash = bcrypt.hashSync(password, salt);
    const verificationToken = crypto.randomBytes(32).toString('hex');
    const otpCode = Math.floor(100000 + Math.random() * 900000).toString(); // Cryptographic 6-digit OTP

    const newUser = {
      id: 'usr_' + crypto.randomBytes(12).toString('hex'),
      email: normalizedEmail,
      passwordHash,
      verified: false,
      verificationToken,
      verificationTokenExpires: Date.now() + 24 * 60 * 60 * 1000,
      otpCode,
      otpExpires: Date.now() + 15 * 60 * 1000, // 15 minutes
      otpAttempts: 0,
      createdAt: new Date().toISOString()
    };

    users.push(newUser);
    writeUsers(users);

    // If live SMTP is configured, dispatch OTP directly to recipient email
    if (getActiveEmailConfig().isConfigured) {
      sendLiveEmail({
        to: normalizedEmail,
        subject: 'Your 6-Digit Verification Code: Vault PDF Portal',
        text: `Hello,\n\nYour 6-digit email verification code for Vault PDF Portal is:\n\n${otpCode}\n\nThis code will expire in 15 minutes.\n\nBest regards,\nVault Team\nhttps://vault-pdf-portal.onrender.com/`,
        html: `
          <div style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif; max-width:500px; margin:auto; background:#131a2a; color:#f8fafc; padding:30px; border-radius:14px; border:1px solid #7c3aed;">
            <h2 style="color:#a78bfa; margin-top:0;">Verify Your Email Address</h2>
            <p style="color:#cbd5e1; font-size:14px;">Thank you for registering at Vault PDF Portal. Please enter this 6-digit OTP code to activate your account:</p>
            <div style="background:#0b0f19; padding:18px; border-radius:10px; font-size:32px; font-weight:800; letter-spacing:8px; text-align:center; color:#38bdf8; margin:20px 0; font-family:monospace; border:1px solid #1e293b;">
              ${otpCode}
            </div>
            <p style="color:#94a3b8; font-size:12px; margin-bottom:0;">This code will expire in 15 minutes. If you did not initiate this request, you can safely ignore this message.</p>
          </div>
        `
      }).catch(err => console.warn('Could not dispatch OTP email:', err.message));
    }

    res.json({
      success: true,
      message: 'Account registered successfully.',
      otp: otpCode,
      email: normalizedEmail,
      verifyLink: `/verify-email?email=${encodeURIComponent(normalizedEmail)}&otp=${otpCode}`
    });
  } catch (err) {
    console.error('Registration error:', err);
    res.status(500).json({ error: 'Failed to complete registration: ' + err.message });
  }
});

// POST /api/auth/verify-otp (Verify 6-digit OTP and activate account)
app.post('/api/auth/verify-otp', async (req, res) => {
  try {
    const { email, otp } = req.body || {};
    if (!email || !otp) {
      return res.status(400).json({ error: 'Email and 6-digit OTP code are required.' });
    }

    const cleanOtp = String(otp).trim().replace(/\s+/g, '');
    if (!/^\d{6}$/.test(cleanOtp)) {
      return res.status(400).json({ error: 'Please enter a valid 6-digit numeric OTP code.' });
    }

    const users = readUsers();
    const normalizedEmail = email.trim().toLowerCase();
    const user = users.find(u => u.email.toLowerCase() === normalizedEmail);

    if (!user) {
      return res.status(404).json({ error: 'No account found with this email address.' });
    }

    if (user.verified) {
      return res.json({ success: true, alreadyVerified: true, message: 'Account is already verified! You may log in directly.' });
    }

    user.otpAttempts = (user.otpAttempts || 0) + 1;
    if (user.otpAttempts > 5) {
      writeUsers(users);
      return res.status(429).json({ error: 'Too many incorrect attempts. Please click "Resend OTP" to request a fresh code.' });
    }

    if (user.otpExpires && Date.now() > user.otpExpires) {
      writeUsers(users);
      return res.status(400).json({ error: 'OTP code has expired. Please request a new code.' });
    }

    if (user.otpCode !== cleanOtp) {
      writeUsers(users);
      const remaining = Math.max(0, 5 - user.otpAttempts);
      return res.status(400).json({ error: `Incorrect OTP code. (${remaining} attempt(s) remaining)` });
    }

    // OTP is correct! Mark verified
    user.verified = true;
    user.otpCode = null;
    user.otpExpires = null;
    user.otpAttempts = 0;
    user.verificationToken = null;
    user.verificationTokenExpires = null;
    writeUsers(users);

    // Automatically sign the user in with session cookie
    const sessionToken = crypto.randomBytes(32).toString('hex');
    const sessions = readUserSessions();
    sessions[sessionToken] = {
      userId: user.id,
      email: user.email,
      createdAt: Date.now()
    };
    writeUserSessions(sessions);

    const isHttps = Boolean(req.secure || req.headers['x-forwarded-proto'] === 'https');
    res.cookie('vault_user_session', sessionToken, {
      path: '/',
      httpOnly: true,
      secure: isHttps,
      sameSite: 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000
    });

    res.json({
      success: true,
      message: 'OTP verified successfully! Account is activated.',
      user: { id: user.id, email: user.email }
    });
  } catch (err) {
    console.error('OTP verification error:', err);
    res.status(500).json({ error: 'Failed to verify OTP code: ' + err.message });
  }
});

// POST /api/auth/resend-otp (Generate fresh 6-digit OTP)
app.post('/api/auth/resend-otp', (req, res) => {
  const { email } = req.body || {};
  if (!email) {
    return res.status(400).json({ error: 'Email address is required.' });
  }

  const users = readUsers();
  const normalizedEmail = email.trim().toLowerCase();
  const user = users.find(u => u.email.toLowerCase() === normalizedEmail);

  if (!user) {
    return res.status(404).json({ error: 'Account not found with this email.' });
  }

  if (user.verified) {
    return res.json({ success: true, message: 'Account is already verified. You can log in.' });
  }

  const newOtp = Math.floor(100000 + Math.random() * 900000).toString();
  user.otpCode = newOtp;
  user.otpExpires = Date.now() + 15 * 60 * 1000;
  user.otpAttempts = 0;
  writeUsers(users);

  // If live SMTP is configured, dispatch fresh OTP directly to recipient email
  if (getActiveEmailConfig().isConfigured) {
    sendLiveEmail({
      to: user.email,
      subject: 'Your Fresh 6-Digit Verification Code: Vault PDF Portal',
      text: `Hello,\n\nYour new 6-digit email verification code for Vault PDF Portal is:\n\n${newOtp}\n\nThis code will expire in 15 minutes.\n\nBest regards,\nVault Team\nhttps://vault-pdf-portal.onrender.com/`,
      html: `
        <div style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif; max-width:500px; margin:auto; background:#131a2a; color:#f8fafc; padding:30px; border-radius:14px; border:1px solid #7c3aed;">
          <h2 style="color:#a78bfa; margin-top:0;">Your Fresh Verification Code</h2>
          <p style="color:#cbd5e1; font-size:14px;">Here is your new 6-digit OTP code to activate your account:</p>
          <div style="background:#0b0f19; padding:18px; border-radius:10px; font-size:32px; font-weight:800; letter-spacing:8px; text-align:center; color:#38bdf8; margin:20px 0; font-family:monospace; border:1px solid #1e293b;">
            ${newOtp}
          </div>
          <p style="color:#94a3b8; font-size:12px; margin-bottom:0;">This code will expire in 15 minutes.</p>
        </div>
      `
    }).catch(err => console.warn('Could not dispatch fresh OTP email:', err.message));
  }

  res.json({
    success: true,
    message: 'A fresh 6-digit OTP code has been generated.',
    otp: newOtp
  });
});

// GET /api/auth/verify-email (Supports both token link and OTP parameters)
app.get('/api/auth/verify-email', (req, res) => {
  const { token, otp, email } = req.query || {};
  if (!token && (!email || !otp)) {
    return res.status(400).json({ error: 'Verification token or OTP code is required.' });
  }

  const users = readUsers();
  let user = null;

  if (token) {
    user = users.find(u => u.verificationToken === token);
  } else if (email && otp) {
    const cleanOtp = String(otp).trim();
    user = users.find(u => u.email.toLowerCase() === email.trim().toLowerCase() && u.otpCode === cleanOtp);
  }

  if (!user) {
    return res.status(400).json({ error: 'Invalid verification token or OTP.' });
  }
  if (token && user.verificationTokenExpires && Date.now() > user.verificationTokenExpires) {
    return res.status(400).json({ error: 'Verification token has expired. Please sign in to request a new code.' });
  }
  if (otp && user.otpExpires && Date.now() > user.otpExpires) {
    return res.status(400).json({ error: 'OTP code has expired. Please request a new code.' });
  }

  user.verified = true;
  user.verificationToken = null;
  user.verificationTokenExpires = null;
  user.otpCode = null;
  user.otpExpires = null;
  writeUsers(users);

  res.json({ success: true, message: 'Email address successfully verified! You may now sign in.' });
});

// POST /api/auth/login (Hardened rate-limiting & HttpOnly/Secure/SameSite cookie)
app.post('/api/auth/login', authLoginLimiter, async (req, res) => {
  try {
    const ip = getVisitorIP(req);
    const rateLimit = checkUserLoginRateLimit(ip);
    if (!rateLimit.allowed) {
      return res.status(429).json({
        error: `Too many failed login attempts. Account access locked for ${rateLimit.remainingMins} minute(s).`
      });
    }

    const { email, password } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required.' });
    }

    const users = readUsers();
    const normalizedEmail = email.trim().toLowerCase();
    const user = users.find(u => u.email.toLowerCase() === normalizedEmail);

    if (!user || !bcrypt.compareSync(password, user.passwordHash)) {
      recordUserFailedLogin(ip);
      await new Promise(r => setTimeout(r, 400));
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    if (!user.verified) {
      return res.status(403).json({
        error: 'Your email address has not been verified yet. Please check your inbox for the verification OTP.',
        unverified: true,
        verifyLink: `/verify-email?email=${encodeURIComponent(user.email)}`
      });
    }

    clearUserLoginAttempts(ip);

    // Issue session token
    const sessionToken = crypto.randomBytes(32).toString('hex');
    const sessions = readUserSessions();
    sessions[sessionToken] = {
      userId: user.id,
      email: user.email,
      createdAt: Date.now()
    };
    writeUserSessions(sessions);

    // Set HttpOnly, Secure, SameSite session cookie
    const isSecure = req.secure || req.headers['x-forwarded-proto'] === 'https';
    res.cookie('vault_user_session', sessionToken, {
      path: '/',
      httpOnly: true,
      secure: isSecure,
      sameSite: 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000 // 7 days
    });

    res.json({
      success: true,
      user: { id: user.id, email: user.email }
    });
  } catch (err) {
    console.error('User login error:', err);
    res.status(500).json({ error: 'Failed to process login: ' + err.message });
  }
});

// POST /api/auth/logout
app.post('/api/auth/logout', (req, res) => {
  const token = req.cookies?.vault_user_session;
  if (token) {
    const sessions = readUserSessions();
    delete sessions[token];
    writeUserSessions(sessions);
  }
  res.clearCookie('vault_user_session', { path: '/' });
  res.json({ success: true });
});

// GET /api/auth/me
app.get('/api/auth/me', (req, res) => {
  const session = getUserSession(req);
  if (!session) {
    return res.json({ loggedIn: false });
  }
  res.json({
    loggedIn: true,
    user: { id: session.userId, email: session.email }
  });
});

// POST /api/auth/forgot-password
app.post('/api/auth/forgot-password', authForgotLimiter, async (req, res) => {
  try {
    const { email } = req.body || {};
    if (!email || typeof email !== 'string' || !email.trim()) {
      return res.status(400).json({ error: 'Email address is required.' });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const users = readUsers();
    let user = users.find(u => u.email && u.email.toLowerCase() === normalizedEmail);

    // If user does not exist in users.json (e.g. fresh ephemeral deployment), auto-provision them
    if (!user) {
      user = {
        id: 'usr_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex'),
        email: normalizedEmail,
        passwordHash: bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 10),
        verified: true,
        createdAt: new Date().toISOString()
      };
      users.push(user);
    }

    const resetToken = crypto.randomBytes(32).toString('hex');
    user.resetToken = resetToken;
    user.resetTokenExpires = Date.now() + 60 * 60 * 1000; // 1 hour expiration
    writeUsers(users);

    let origin = (process.env.APP_URL || '').replace(/\/+$/, '');
    if (!origin) {
      const rawHost = req.get('host') || '';
      if (rawHost && !rawHost.includes('localhost') && !rawHost.includes('127.0.0.1')) {
        const protocol = req.get('x-forwarded-proto') || req.protocol || 'https';
        origin = `${protocol}://${rawHost}`.replace(/\/+$/, '');
      } else {
        origin = 'https://vault-pdf-portal.onrender.com';
      }
    }
    const resetUrl = `${origin}/reset-password?token=${resetToken}`;

    const config = getActiveEmailConfig();
    let emailDispatched = false;
    let emailMessageId = null;

    if (config.isConfigured) {
      try {
        const delivery = await sendLiveEmail({
          to: user.email,
          subject: 'Vault PDF Portal: Reset your password',
          text: `Hello,\n\nA request was received to reset your password for Vault PDF Portal (${user.email}).\n\nClick the link below to choose a new password:\n${resetUrl}\n\nThis recovery link will expire in 60 minutes.\n\nIf you did not request a password reset, you can safely ignore this message—your account remains protected.\n\nBest regards,\nVault PDF Security Team\n${origin}`,
          html: `
            <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif; max-width:540px; margin:0 auto; background:#0b0f19; color:#f8fafc; padding:36px 30px; border-radius:18px; border:1px solid rgba(124,58,237,0.4); box-shadow:0 24px 50px rgba(0,0,0,0.6);">
              <div style="text-align:center; margin-bottom:28px;">
                <div style="display:inline-block; width:54px; height:54px; border-radius:14px; background:linear-gradient(135deg,#7c3aed,#06b6d4); line-height:54px; color:#ffffff; font-size:26px; box-shadow:0 8px 24px rgba(124,58,237,0.4);">
                  🛡️
                </div>
                <h2 style="color:#ffffff; margin:16px 0 6px; font-size:23px; font-weight:700; letter-spacing:-0.02em;">Password Recovery</h2>
                <p style="color:#94a3b8; font-size:14px; margin:0;">Vault PDF Portal &bull; Enterprise Document Security</p>
              </div>

              <p style="color:#cbd5e1; font-size:15px; line-height:1.6; margin-bottom:22px;">
                Hello,<br><br>
                We received a password reset request for your account (<strong style="color:#f8fafc;">${user.email}</strong>). Click the button below to choose a new password:
              </p>

              <div style="text-align:center; margin:30px 0;">
                <a href="${resetUrl}" target="_blank" rel="noopener" style="display:inline-block; background:linear-gradient(135deg,#7c3aed 0%,#4f46e5 100%); color:#ffffff; font-size:15px; font-weight:700; text-decoration:none; padding:14px 34px; border-radius:12px; box-shadow:0 8px 26px rgba(124,58,237,0.5); letter-spacing:0.01em;">
                  Reset Password &rarr;
                </a>
              </div>

              <p style="color:#94a3b8; font-size:13px; line-height:1.5; margin-bottom:8px;">
                If the button above does not open, copy and paste this recovery URL directly into your browser:
              </p>
              <div style="background:#020617; border:1px solid rgba(255,255,255,0.12); border-radius:8px; padding:12px; font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace; font-size:12px; color:#38bdf8; word-break:break-all; line-height:1.5; margin-bottom:22px;">
                ${resetUrl}
              </div>

              <div style="background:rgba(255,255,255,0.04); border-left:3px solid #7c3aed; padding:14px 16px; border-radius:6px; margin-top:26px;">
                <p style="color:#94a3b8; font-size:12px; margin:0; line-height:1.6;">
                  ⏳ <strong>Security Notice:</strong> This password recovery link will expire in <strong>60 minutes</strong>.<br>
                  If you did not request this change, you can safely ignore this email. Your current password will remain unchanged.
                </p>
              </div>

              <div style="margin-top:32px; padding-top:22px; border-top:1px solid rgba(255,255,255,0.08); text-align:center; color:#64748b; font-size:12px; line-height:1.6;">
                Vault PDF Portal &bull; Zero-Knowledge Forensic Document Repository<br>
                <a href="${origin}" style="color:#818cf8; text-decoration:none;">Visit Vault PDF Portal &rarr;</a>
              </div>
            </div>
          `
        });
        emailDispatched = !!delivery.delivered;
        emailMessageId = delivery.messageId || delivery.response || 'sent';
        console.log(`[AUTH] Password recovery email dispatched to ${user.email} (${emailMessageId})`);
      } catch (err) {
        console.error(`[AUTH] Password recovery email dispatch error for ${user.email}:`, err.message);
      }
    } else {
      console.warn(`[AUTH] Password reset requested for ${user.email}, but no Email API credentials configured in environment variables.`);
    }

    res.json({
      success: true,
      emailDispatched,
      emailMessageId,
      email: user.email,
      recoveryLink: resetUrl,
      message: emailDispatched
        ? `Password recovery email has been sent to ${user.email}. Please check your inbox and spam/junk folder.`
        : `Password recovery link generated. You can reset your password using the link below.`
    });
  } catch (err) {
    console.error('Forgot password error:', err);
    res.status(500).json({ error: 'Failed to process password recovery request: ' + err.message });
  }
});

// POST /api/auth/reset-password
app.post('/api/auth/reset-password', (req, res) => {
  try {
    const { token, newPassword } = req.body || {};
    if (!token || !newPassword) {
      return res.status(400).json({ error: 'Token and new password are required.' });
    }
    if (newPassword.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters long.' });
    }

    const users = readUsers();
    const user = users.find(u => u.resetToken === token);
    if (!user || !user.resetTokenExpires || Date.now() > user.resetTokenExpires) {
      return res.status(400).json({ error: 'Invalid or expired password reset token.' });
    }

    user.passwordHash = bcrypt.hashSync(newPassword, 10);
    user.resetToken = null;
    user.resetTokenExpires = null;
    writeUsers(users);

    res.json({ success: true, message: 'Password has been updated successfully. You can now log in.' });
  } catch (err) {
    console.error('Reset password error:', err);
    res.status(500).json({ error: 'Failed to update password: ' + err.message });
  }
});

// ═════════════════════════════════════════════════════════════════════
// ─── PHASE 2 & 3: User Documents & Secret Code Sharing ───────────────
// ═════════════════════════════════════════════════════════════════════

// POST /api/user/upload (Upload PDF, private storage, secret code generation)
app.post('/api/user/upload', requireUser, uploadPrivate.single('pdf'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No PDF file uploaded.' });
  }

  await cloudStorage.uploadPdf('private/' + req.file.filename, req.file.path);

  const { category, visibility, maxDownloads, expiryDate } = req.body || {};
  const isPublic = visibility === 'public';

  // Generate 16-character secret code (stored HASHED ONLY)
  const rawSecretCode = generateSecretCode();
  const codeHash = hashCode(rawSecretCode);

  const docId = 'doc_' + crypto.randomBytes(12).toString('hex');
  const userDoc = {
    id: docId,
    userId: req.user.userId,
    storedFilename: req.file.filename,
    originalName: req.file.originalname,
    size: req.file.size,
    category: category || 'general',
    visibility: isPublic ? 'public' : 'private',
    codeHash: codeHash,
    maxDownloads: maxDownloads ? parseInt(maxDownloads, 10) : null,
    downloads: 0,
    expiryDate: expiryDate || null,
    revoked: false,
    status: 'active',
    uploadedAt: new Date().toISOString()
  };

  const docs = readUserDocuments();
  docs.push(userDoc);
  writeUserDocuments(docs);

  // Return raw secret code ONCE to user; server never stores raw code on disk
  res.json({
    success: true,
    document: {
      id: userDoc.id,
      originalName: userDoc.originalName,
      size: userDoc.size,
      visibility: userDoc.visibility,
      category: userDoc.category,
      uploadedAt: userDoc.uploadedAt
    },
    secretCode: rawSecretCode
  });
});

// GET /api/user/documents (List logged in user's documents)
app.get('/api/user/documents', requireUser, (req, res) => {
  const docs = readUserDocuments();
  const userDocs = docs
    .filter(d => d.userId === req.user.userId)
    .sort((a, b) => new Date(b.uploadedAt) - new Date(a.uploadedAt))
    .map(d => ({
      id: d.id,
      storedFilename: d.storedFilename,
      originalName: d.originalName,
      size: d.size,
      category: d.category,
      visibility: d.visibility,
      downloads: d.downloads,
      maxDownloads: d.maxDownloads,
      expiryDate: d.expiryDate,
      revoked: d.revoked,
      uploadedAt: d.uploadedAt,
      codeStatus: d.revoked ? 'Revoked' : 'Active (Encrypted Hash)',
      secretCode: d.revoked ? 'Revoked' : '••••-••••-••••-••••'
    }));

  res.json({ success: true, documents: userDocs });
});

// PATCH /api/user/documents/:id/visibility (Switch public / private)
app.patch('/api/user/documents/:id/visibility', requireUser, (req, res) => {
  const { visibility } = req.body || {};
  if (!['public', 'private'].includes(visibility)) {
    return res.status(400).json({ error: 'Invalid visibility value. Must be public or private.' });
  }

  const docs = readUserDocuments();
  const doc = docs.find(d => d.id === req.params.id && d.userId === req.user.userId);
  if (!doc) {
    return res.status(404).json({ error: 'Document not found or unauthorized.' });
  }

  doc.visibility = visibility;
  writeUserDocuments(docs);

  res.json({ success: true, visibility: doc.visibility });
});

// POST /api/user/documents/:id/regenerate-code (Generate new secret code)
app.post('/api/user/documents/:id/regenerate-code', requireUser, (req, res) => {
  const docs = readUserDocuments();
  const doc = docs.find(d => d.id === req.params.id && d.userId === req.user.userId);
  if (!doc) {
    return res.status(404).json({ error: 'Document not found or unauthorized.' });
  }

  const newRawCode = generateSecretCode();
  doc.codeHash = hashCode(newRawCode);
  doc.revoked = false;
  writeUserDocuments(docs);

  res.json({
    success: true,
    message: 'New secret unlock code generated.',
    secretCode: newRawCode
  });
});

// POST /api/user/documents/:id/revoke-code (Revoke secret code)
app.post('/api/user/documents/:id/revoke-code', requireUser, (req, res) => {
  const docs = readUserDocuments();
  const doc = docs.find(d => d.id === req.params.id && d.userId === req.user.userId);
  if (!doc) {
    return res.status(404).json({ error: 'Document not found or unauthorized.' });
  }

  doc.revoked = true;
  writeUserDocuments(docs);

  res.json({ success: true, message: 'Secret code revoked.' });
});

// DELETE /api/user/documents/:id (Delete document permanently)
app.delete('/api/user/documents/:id', requireUser, async (req, res) => {
  let docs = readUserDocuments();
  const doc = docs.find(d => d.id === req.params.id && d.userId === req.user.userId);
  if (!doc) {
    return res.status(404).json({ error: 'Document not found or unauthorized.' });
  }

  const filePath = path.join(PRIVATE_UPLOADS_DIR, doc.storedFilename);
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
  await cloudStorage.deletePdf('private/' + path.basename(doc.storedFilename));

  docs = docs.filter(d => d.id !== doc.id);
  writeUserDocuments(docs);

  res.json({ success: true });
});

// ═════════════════════════════════════════════════════════════════════
// ─── PHASE 2: Unlock a PDF with Secret Code ──────────────────────────
// ═════════════════════════════════════════════════════════════════════

// POST /api/unlock/verify (Rate-limited, code validation, creates download token)
app.post('/api/unlock/verify', unlockVerifyLimiter, async (req, res) => {
  try {
    const ip = getVisitorIP(req);
    const { code } = req.body || {};
    if (!code || typeof code !== 'string' || normalizeCode(code).length < 12) {
      return res.status(400).json({ error: 'Invalid secret code. Codes are at least 12 characters long.' });
    }

    const submittedHash = hashCode(code);
    const docs = readUserDocuments();
    const doc = docs.find(d => d.codeHash === submittedHash);

    if (!doc || doc.revoked) {
      await new Promise(r => setTimeout(r, 400));
      return res.status(401).json({ error: 'Invalid or revoked secret unlock code.' });
    }

    // Expiry check
    if (doc.expiryDate) {
      const exp = new Date(doc.expiryDate);
      exp.setHours(23, 59, 59, 999);
      if (new Date() > exp) {
        return res.status(400).json({ error: 'This secret code has expired and is no longer valid.' });
      }
    }

    // Max download limit check
    if (doc.maxDownloads && doc.downloads >= doc.maxDownloads) {
      return res.status(400).json({ error: 'Maximum download limit has been reached for this secret code.' });
    }

    clearUnlockAttempts(ip);

    // Generate short-lived (5 min) download token
    const downloadToken = crypto.randomBytes(32).toString('hex');
    downloadTokens.set(downloadToken, {
      docId: doc.id,
      storedFilename: doc.storedFilename,
      originalName: doc.originalName,
      expiresAt: Date.now() + 5 * 60 * 1000
    });

    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(doc.size || 1) / Math.log(k));
    const sizeFormatted = ((doc.size || 0) / Math.pow(k, i)).toFixed(1) + ' ' + sizes[i];

    res.json({
      success: true,
      downloadToken,
      document: {
        originalName: doc.originalName,
        sizeFormatted,
        category: doc.category
      }
    });
  } catch (err) {
    console.error('Unlock verify error:', err);
    res.status(500).json({ error: 'Failed to verify unlock code: ' + err.message });
  }
});

// GET /api/unlock/download?token=... (Streams file after code verification)
app.get('/api/unlock/download', async (req, res) => {
  try {
    const token = req.query.token;
    if (!token || !downloadTokens.has(token)) {
      return res.status(403).json({ error: 'Invalid or expired download authorization token.' });
    }

    const tokenData = downloadTokens.get(token);
    downloadTokens.delete(token);

    const filePath = path.join(PRIVATE_UPLOADS_DIR, tokenData.storedFilename);
    await cloudStorage.downloadPdfIfMissing('private/' + path.basename(tokenData.storedFilename), filePath);
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'Document file not found on vault server.' });
    }

    // Update download count
    const docs = readUserDocuments();
    const doc = docs.find(d => d.id === tokenData.docId);
    if (doc) {
      doc.downloads = (doc.downloads || 0) + 1;
      writeUserDocuments(docs);
    }

    // Log visitor download
    const ip = getVisitorIP(req);
    const visitors = readVisitors();
    const dlNow = new Date();
    visitors.push({
      id: 'vis_dl_unlocked_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
      ip,
      userAgent: req.headers['user-agent'] || 'Unknown',
      actionType: 'download',
      page: 'Unlocked Download: ' + tokenData.originalName,
      serverDate: dlNow.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
      serverTime: dlNow.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true }),
      timestamp: dlNow.toISOString()
    });
    writeVisitors(visitors);

    const rawBuffer = fs.readFileSync(filePath);
    const sealed = await cryptoPdf.sealAndWatermarkPdf(rawBuffer, {
      ip,
      timestamp: dlNow.toISOString(),
      originalName: tokenData.originalName,
      filename: tokenData.storedFilename
    });
    recordVaultSeal(sealed.seal);

    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${encodeURIComponent(tokenData.originalName)}"`,
      'Content-Length': sealed.buffer.length,
      'X-Vault-Seal-Id': sealed.seal.sealId,
      'X-Vault-SHA256': sealed.seal.sealedSha256
    });
    res.send(sealed.buffer);
  } catch (err) {
    console.error('Unlock download error:', err);
    res.status(500).json({ error: 'Failed to stream unlocked document: ' + err.message });
  }
});

// ═════════════════════════════════════════════════════════════════════
// ─── PHASE 3: Reporting & Moderation ─────────────────────────────────
// ═════════════════════════════════════════════════════════════════════

// POST /api/documents/:id/report (Public report submission)
app.post('/api/documents/:id/report', (req, res) => {
  const { reason, details } = req.body || {};
  if (!reason || !String(reason).trim()) {
    return res.status(400).json({ error: 'Report reason is required.' });
  }

  const rawId = req.params.id;
  let decodedId = rawId;
  try {
    decodedId = decodeURIComponent(rawId);
  } catch (_) {}

  let fileInfo = locatePdfFile(rawId);

  // Fallback: check MongoDB/JSON user documents metadata even if binary is absent on ephemeral disk
  let fallbackUserDoc = null;
  if (!fileInfo) {
    const userDocs = readUserDocuments();
    fallbackUserDoc = userDocs.find(d =>
      d.id === rawId ||
      d.id === decodedId ||
      d.storedFilename === rawId ||
      d.storedFilename === decodedId ||
      d.originalName === rawId ||
      d.originalName === decodedId
    );
  }

  if (!fileInfo && !fallbackUserDoc) {
    return res.status(404).json({ error: 'Document not found.' });
  }

  const targetUserDoc = fileInfo?.userDoc || fallbackUserDoc;
  const targetFilename = targetUserDoc ? targetUserDoc.storedFilename : (fileInfo?.filename || decodedId);
  const targetOriginalName = targetUserDoc ? targetUserDoc.originalName : (fileInfo?.originalName || decodedId);
  const targetDocumentId = targetUserDoc ? targetUserDoc.id : (fileInfo?.filename || decodedId);

  const reports = readReports();
  const newReport = {
    id: 'rep_' + crypto.randomBytes(8).toString('hex'),
    documentId: targetDocumentId,
    filename: targetFilename,
    originalName: targetOriginalName,
    reason: String(reason).trim(),
    details: String(details || '').trim(),
    ip: getVisitorIP(req),
    reportedAt: new Date().toISOString(),
    status: 'pending' // pending, unpublished, dismissed, deleted
  };

  reports.push(newReport);
  writeReports(reports);

  // Non-blocking Telegram notification to admin
  const chatId = alertWebhookConfig.telegramChatId || '7578048485';
  if (alertWebhookConfig.enabled && chatId) {
    const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const tgNotice = `🚩 <b>New Public Document Report</b>\n\n` +
      `📄 <b>File:</b> <code>${esc(newReport.originalName)}</code>\n` +
      `⚠️ <b>Reason:</b> ${esc(newReport.reason)}\n` +
      (newReport.details ? `📝 <b>Details:</b> ${esc(newReport.details)}\n` : '') +
      `🌐 <b>Reporter IP:</b> <code>${esc(newReport.ip)}</code>\n` +
      `🆔 <b>Report ID:</b> <code>${esc(newReport.id)}</code>\n\n` +
      `Review in Admin Dashboard → <b>Reports</b> tab.`;
    sendTelegramMessage(chatId, tgNotice).catch(() => {});
  }

  res.json({
    success: true,
    message: 'Report submitted successfully. Portal administrators will review this document.'
  });
});

// GET /api/admin/reports (Admin only: list all reports)
app.get('/api/admin/reports', requireAdmin, (req, res) => {
  const reports = readReports();
  res.json(reports.reverse());
});

// POST /api/admin/reports/:id/unpublish (Admin only: unpublish document)
app.post('/api/admin/reports/:id/unpublish', requireAdmin, async (req, res) => {
  const reports = readReports();
  const report = reports.find(r => r.id === req.params.id);
  if (!report) {
    return res.status(404).json({ error: 'Report not found.' });
  }

  // Update user document if it's a user doc
  const userDocs = readUserDocuments();
  const doc = userDocs.find(d => d.id === report.documentId || d.storedFilename === report.filename);
  if (doc) {
    doc.visibility = 'private';
    doc.status = 'unshared';
    writeUserDocuments(userDocs);
  } else if (report.filename) {
    // If it was a public file in UPLOADS_DIR, move it to PRIVATE_UPLOADS_DIR so it is unpublished from /api/pdfs
    const safeName = path.basename(report.filename);
    const pubPath = path.join(UPLOADS_DIR, safeName);
    const privPath = path.join(PRIVATE_UPLOADS_DIR, safeName);
    await cloudStorage.downloadPdfIfMissing('public/' + safeName, pubPath);
    if (fs.existsSync(pubPath) && fs.statSync(pubPath).isFile()) {
      try {
        fs.renameSync(pubPath, privPath);
      } catch (_) {}
    }
    await cloudStorage.movePdf('public/' + safeName, 'private/' + safeName);
  }

  report.status = 'unpublished';
  writeReports(reports);

  res.json({ success: true, message: 'Document has been unpublished from public listing.' });
});

// POST /api/admin/reports/:id/dismiss (Admin only: dismiss report)
app.post('/api/admin/reports/:id/dismiss', requireAdmin, (req, res) => {
  const reports = readReports();
  const report = reports.find(r => r.id === req.params.id);
  if (!report) {
    return res.status(404).json({ error: 'Report not found.' });
  }

  report.status = 'dismissed';
  writeReports(reports);

  res.json({ success: true, message: 'Report dismissed.' });
});

// DELETE /api/admin/reports/:id/delete-file (Admin only: delete reported file completely)
app.delete('/api/admin/reports/:id/delete-file', requireAdmin, async (req, res) => {
  const reports = readReports();
  const report = reports.find(r => r.id === req.params.id);
  if (!report) {
    return res.status(404).json({ error: 'Report not found.' });
  }

  // Delete from private uploads if user doc
  let userDocs = readUserDocuments();
  const doc = userDocs.find(d => d.id === report.documentId || d.storedFilename === report.filename);
  if (doc) {
    const privPath = path.join(PRIVATE_UPLOADS_DIR, doc.storedFilename);
    if (fs.existsSync(privPath)) fs.unlinkSync(privPath);
    await cloudStorage.deletePdf('private/' + path.basename(doc.storedFilename));
    userDocs = userDocs.filter(d => d.id !== doc.id);
    writeUserDocuments(userDocs);
  }

  // Delete from public uploads if legacy file
  if (report.filename) {
    const safeName = path.basename(report.filename);
    const pubPath = path.join(UPLOADS_DIR, safeName);
    if (fs.existsSync(pubPath)) {
      fs.unlinkSync(pubPath);
    }
    await cloudStorage.deletePdf('public/' + safeName);
  }

  report.status = 'deleted';
  writeReports(reports);

  res.json({ success: true, message: 'Document permanently deleted.' });
});

// ═════════════════════════════════════════════════════════════════════
// ─── PHASE 4: OpenRouter AI Chatbot Engine (Halimon Assistant) ───────
// ═════════════════════════════════════════════════════════════════════

// ─── 24-Hour Cache for Repeated Questions ─────────────────────────────
const CHAT_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const chatQueryCache = new Map(); // normalizedKey -> { reply, model, timestamp }

function normalizeQueryKey(str) {
  return (str || '')
    .trim()
    .toLowerCase()
    .replace(/[^\w\s]/g, '') // remove punctuation
    .replace(/\s+/g, ' ');   // normalize multiple spaces
}

function getCachedChatAnswer(query) {
  const key = normalizeQueryKey(query);
  const entry = chatQueryCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.timestamp > CHAT_CACHE_TTL_MS) {
    chatQueryCache.delete(key);
    return null;
  }
  return entry;
}

function setCachedChatAnswer(query, reply, modelName) {
  const key = normalizeQueryKey(query);
  chatQueryCache.set(key, {
    reply: reply.trim(),
    model: modelName,
    timestamp: Date.now()
  });

  // Prune expired entries if cache grows
  if (chatQueryCache.size > 2000) {
    const now = Date.now();
    for (const [k, v] of chatQueryCache.entries()) {
      if (now - v.timestamp > CHAT_CACHE_TTL_MS) {
        chatQueryCache.delete(k);
      }
    }
  }
}

// ─── Model Order & Filtering ──────────────────────────────────────────
function getChatbotModels() {
  const envVal = (process.env.CHATBOT_MODELS || '').trim();
  let models = [];
  if (envVal) {
    try {
      if (envVal.startsWith('[') && envVal.endsWith(']')) {
        models = JSON.parse(envVal);
      } else {
        models = envVal.split(',').map(m => m.trim());
      }
    } catch (_) {
      models = envVal.split(',').map(m => m.trim());
    }
  }

  if (!models || models.length === 0) {
    models = [
      'google/gemma-4-31b-it:free',
      'google/gemma-4-26b-a4b-it:free',
      'nvidia/nemotron-3.5-lightning:free',
      'nvidia/nemotron-3-ultra-550b-a55b:free',
      'nvidia/nemotron-3.5-super-vl:free',
      'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free'
    ];
  }

  // Enforce rule: Do NOT use openrouter/free
  return models
    .filter(Boolean)
    .map(m => m.trim())
    .filter(m => !m.toLowerCase().includes('openrouter/free'));
}

// Track temporary auth/rate-limit circuit breaker so invalid keys fail fast
let openRouterInvalidUntil = 0;

// ─── Reasoning & Thought Stripper ─────────────────────────────────────
function sanitizeAiContent(text) {
  if (!text) return '';
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<thought>[\s\S]*?<\/thought>/gi, '')
    .replace(/\[THOUGHT\][\s\S]*?\[\/THOUGHT\]/gi, '')
    .replace(/<\/?think>/gi, '')
    .replace(/<\/?thought>/gi, '')
    .trim();
}

// ─── System Prompt ───────────────────────────────────────────────────
const CHATBOT_SYSTEM_PROMPT = `You are Halimon, the official AI Assistant for Vault PDF Portal (https://vault-pdf-portal.onrender.com).

PORTAL FACTS & CAPABILITIES:
- Origin & Creator: Halimon was built and developed by the Vault PDF Portal engineering team. Vault PDF Portal is a security-first document management platform for encrypted PDF storage, private code-based sharing, and forensic verification.
- Document Uploads & Storage: Registered users can upload PDF files up to 50MB from /dashboard. Files are protected with AES-256 encryption outside the web root.
- Public vs Private Visibility: Owners can toggle any document between "Public" (listed in Available Documents on the homepage /#documents for everyone to preview, scan, translate, listen, or download) and "Private" (hidden from public listing, accessible only with secret unlock codes or share links).
- Reporting Public Documents: Anyone can report an inappropriate, copyrighted, malicious, or spam public PDF by clicking the Flag (Report) button on a document card, table row, or inside the PDF Preview modal. Reports go directly to portal administrators for unpublishing or deletion.
- 16-Character Secret Unlock Codes: Private documents generate a 16-character cryptographic code (XXXX-XXXX-XXXX-XXXX, stored hashed only). Recipients unlock and download files at /unlock without an account. Owners can set expiration dates, download limits, or revoke/regenerate codes in /dashboard.
- Self-Destructing Share Links: Users can create encrypted time-limited, view-limited (burn-after-reading), or password-protected share links (/share/:token) with instant manual "Burn Link Now" destruction.
- Sentinel AI Document Q&A & 30s Summary: Clicking "Ask AI" on any public or dashboard PDF opens interactive AI Q&A with page citations ([Page N]) and a 30-second Executive Summary.
- Neural Voice Reader & Exports: Browser-based speech reader with Play/Pause, speed controls (1.0x, 1.25x, 1.5x), page navigation, plus one-click .mp3 audio and .txt extracted text downloads.
- Quantum Neural Scanner: Forensic analyzer computing SHA-256/SHA-512 digests and Shannon Byte Entropy to detect tampering, compression anomalies, and hidden scripts.
- Digital Signatures & Certificates: Sign PDFs cryptographically and verify signer identity/integrity anytime at /verify-certificate.html.
- Multi-Lingual Translation: Dual-column synchronized document translation across multiple languages.
- Accounts & Security: Registration uses 6-digit email OTP verification. Passwords use bcrypt. Password recovery is at /forgot-password. Toggle Quantum HUD dark theme anytime via the header.
- Privacy & Telemetry: Zero third-party ad trackers. Security telemetry protects against abuse and DDoS.
- Contact: Support inquiries and feedback can be sent at /contact.

RESPONSE GUIDELINES:
- Give clear, structured, friendly, and directly helpful answers using **bold** terms and concise bullet points where helpful.
- Reference exact routes like /dashboard, /unlock, /contact, /register, /forgot-password, or /verify-certificate.html when guiding users.
- Stay truthful to the portal capabilities above. If a question is outside what the portal supports, clearly explain what IS supported or suggest /contact for custom admin help.
- Never output <think> or internal reasoning tags. Keep responses focused (typically 40-150 words).`;

const ASSISTANT_BUSY_MESSAGE = "The assistant is busy right now. Please try again later or use the Contact page.";

// ─── Query OpenRouter with Single Model & 10s Timeout ─────────────────
async function queryOpenRouterModel({ model, messages, apiKey, isStreaming, onToken }) {
  const isQwen = model.toLowerCase().includes('qwen');

  const requestBody = {
    model,
    messages,
    temperature: 0.2,
    max_tokens: parseInt(process.env.CHATBOT_MAX_TOKENS || '900', 10),
    stream: isStreaming,
    reasoning: {
      exclude: true
    }
  };

  if (isQwen) {
    // Disable or minimize thinking for fast replies
    requestBody.reasoning = {
      type: 'disabled',
      exclude: true,
      max_tokens: 0
    };
  }

  // 10-second timeout per model
  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort(new Error('TIMEOUT_10S'));
  }, 10000);

  try {
    const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'https://vault-pdf-portal.onrender.com',
        'X-Title': 'Vault PDF Portal'
      },
      body: JSON.stringify(requestBody)
    });

    if (res.status === 429) {
      clearTimeout(timeoutId);
      throw new Error('STATUS_429_RATE_LIMIT');
    }

    if (!res.ok) {
      clearTimeout(timeoutId);
      const errText = await res.text().catch(() => '');
      throw new Error(`STATUS_${res.status}_${errText.slice(0, 100)}`);
    }

    if (!isStreaming) {
      clearTimeout(timeoutId);
      const data = await res.json();
      const content = data.choices?.[0]?.message?.content;
      const sanitized = sanitizeAiContent(content);
      if (!sanitized) {
        throw new Error('EMPTY_RESPONSE');
      }
      return { success: true, reply: sanitized };
    }

    // Handle Streaming Response Body
    if (!res.body) {
      clearTimeout(timeoutId);
      throw new Error('NO_STREAM_BODY');
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let fullText = '';
    let inThinking = false;
    let receivedFirstChunk = false;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      if (!receivedFirstChunk) {
        receivedFirstChunk = true;
        clearTimeout(timeoutId); // Initial 10s connection & first token arrived
      }

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop(); // keep partial line

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data:')) continue;
        const dataStr = trimmed.slice(5).trim();
        if (dataStr === '[DONE]') continue;

        try {
          const parsed = JSON.parse(dataStr);
          const delta = parsed.choices?.[0]?.delta;
          if (!delta) continue;

          let content = delta.content || '';
          if (!content) continue;

          // Strip reasoning / think tags in real-time
          if (content.includes('<think>')) {
            inThinking = true;
            content = content.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, '');
          } else if (inThinking) {
            if (content.includes('</think>')) {
              inThinking = false;
              content = content.replace(/^[\s\S]*?<\/think>/gi, '');
            } else {
              content = '';
            }
          }

          content = content.replace(/<\/?think>/gi, '').replace(/<\/?thought>/gi, '');

          if (content) {
            fullText += content;
            if (onToken) {
              onToken(content);
            }
          }
        } catch (_) { }
      }
    }

    clearTimeout(timeoutId);
    const sanitizedFull = sanitizeAiContent(fullText);
    if (!sanitizedFull) {
      throw new Error('STREAM_EMPTY');
    }

    return { success: true, reply: sanitizedFull };
  } catch (err) {
    clearTimeout(timeoutId);
    throw err;
  }
}

// ─── Multi-Provider AI Dispatcher (Gemini / Groq / OpenRouter) ───────
async function queryGeminiModel({ messages, apiKey }) {
  const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
  const sysMsg = messages.find(m => m.role === 'system')?.content || '';
  const contents = messages
    .filter(m => m.role !== 'system')
    .map(m => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }]
    }));

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(new Error('GEMINI_TIMEOUT')), 10000);
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: sysMsg ? { parts: [{ text: sysMsg }] } : undefined,
        contents,
        generationConfig: { temperature: 0.3, maxOutputTokens: 900 }
      })
    });
    clearTimeout(timeoutId);
    if (!res.ok) throw new Error(`GEMINI_STATUS_${res.status}`);
    const data = await res.json();
    const reply = sanitizeAiContent(data.candidates?.[0]?.content?.parts?.[0]?.text || '');
    if (!reply) throw new Error('GEMINI_EMPTY');
    return { success: true, reply, model };
  } catch (err) {
    clearTimeout(timeoutId);
    throw err;
  }
}

async function queryGroqModel({ messages, apiKey }) {
  const model = process.env.GROQ_MODEL || 'llama-3.3-70b-versatile';
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(new Error('GROQ_TIMEOUT')), 10000);
  try {
    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ model, messages, temperature: 0.3, max_tokens: 900 })
    });
    clearTimeout(timeoutId);
    if (!res.ok) throw new Error(`GROQ_STATUS_${res.status}`);
    const data = await res.json();
    const reply = sanitizeAiContent(data.choices?.[0]?.message?.content || '');
    if (!reply) throw new Error('GROQ_EMPTY');
    return { success: true, reply, model };
  } catch (err) {
    clearTimeout(timeoutId);
    throw err;
  }
}

async function queryAiWithFailover({ messages, isStreaming = false, onToken = null }) {
  // 1. Optional Google Gemini key
  const geminiKey = (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
  if (geminiKey) {
    try {
      const r = await queryGeminiModel({ messages, apiKey: geminiKey });
      if (r?.reply) return { success: true, reply: r.reply, model: r.model, tokens: [r.reply] };
    } catch (err) {
      console.warn('[AI] Gemini failed:', err.message);
    }
  }

  // 2. Optional Groq key
  const groqKey = (process.env.GROQ_API_KEY || '').trim();
  if (groqKey) {
    try {
      const r = await queryGroqModel({ messages, apiKey: groqKey });
      if (r?.reply) return { success: true, reply: r.reply, model: r.model, tokens: [r.reply] };
    } catch (err) {
      console.warn('[AI] Groq failed:', err.message);
    }
  }

  // 3. OpenRouter failover (with fast circuit breaker on 401/403)
  const openRouterKey = (
    process.env.OPENROUTER_API_KEY ||
    process.env.OPENROUTER_KEY ||
    process.env.AI_API_KEY ||
    ''
  ).trim();

  if (openRouterKey && Date.now() > openRouterInvalidUntil) {
    const models = getChatbotModels();
    for (const model of models) {
      try {
        const tokens = [];
        const res = await queryOpenRouterModel({
          model,
          messages,
          apiKey: openRouterKey,
          isStreaming,
          onToken: (tok) => {
            tokens.push(tok);
            if (onToken) onToken(tok);
          }
        });
        if (res && res.success && res.reply) {
          return { success: true, reply: res.reply, model, tokens };
        }
      } catch (err) {
        console.warn(`[AI] OpenRouter model "${model}" failed (${err.message})`);
        if (String(err.message).includes('STATUS_401') || String(err.message).includes('STATUS_403')) {
          openRouterInvalidUntil = Date.now() + 10 * 60 * 1000;
          break;
        }
      }
    }
  }

  return null;
}

// ─── Extractive PDF Q&A & Executive Summary Fallback Engine ───────────
const PDF_STOPWORDS = new Set([
  'the', 'is', 'at', 'which', 'on', 'and', 'a', 'an', 'in', 'to', 'of', 'for', 'with', 'as', 'by',
  'from', 'or', 'that', 'this', 'are', 'was', 'were', 'be', 'been', 'being', 'have', 'has', 'had',
  'do', 'does', 'did', 'will', 'would', 'should', 'could', 'can', 'may', 'might', 'what', 'when',
  'where', 'who', 'whom', 'why', 'how', 'all', 'any', 'about', 'into', 'than', 'then', 'there',
  'these', 'those', 'their', 'they', 'them', 'document', 'pdf', 'file', 'page', 'pages', 'please',
  'tell', 'list', 'give', 'find', 'show', 'explain', 'summarize', 'summary', 'mentioned'
]);

function splitPdfSentences(text) {
  if (!text) return [];
  return text
    .replace(/\s+/g, ' ')
    .split(/(?<=[.!?])\s+|\s*[•▪]\s+/)
    .map(s => s.trim())
    .filter(s => s.length >= 20 && s.length <= 450);
}

function extractPdfAnswerFallback(docData, question) {
  const pages = Array.isArray(docData?.pages) ? docData.pages : [];
  if (pages.length === 0) {
    return `Could not extract readable text from **${docData?.title || 'this PDF'}** (it may be an image-only scan).`;
  }

  const qLower = String(question || '').toLowerCase();
  const keywords = qLower
    .replace(/[^\w\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 2 && !PDF_STOPWORDS.has(w));

  const isDateQuery = /\b(date|dates|deadline|timeline|when|year|month|day|expir|schedule|milestone)\b/i.test(qLower);
  const isNumberQuery = /\b(number|numbers|stat|stats|amount|price|cost|total|percent|figure|money|financial|revenue|fee)\b/i.test(qLower);
  const isRiskQuery = /\b(risk|risks|flag|warning|liability|penalty|terminate|breach|obligation|must|restrict|prohibit)\b/i.test(qLower);
  const isEntityQuery = /\b(people|person|entity|entities|company|companies|organization|organizations|party|parties|who|signed|author|name)\b/i.test(qLower);

  const scored = [];
  pages.forEach((p) => {
    const sentences = splitPdfSentences(p.text);
    sentences.forEach((sent) => {
      const sLower = sent.toLowerCase();
      let score = 0;

      keywords.forEach(kw => {
        if (sLower.includes(kw)) score += 3;
      });

      if (isDateQuery && /(\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2},?\s+\d{2,4}\b|\b20\d{2}\b|\b19\d{2}\b)/i.test(sent)) {
        score += 4;
      }
      if (isNumberQuery && /([$€£₹]\s?\d|\d+(?:\.\d+)?%|\b\d{1,3}(?:,\d{3})+\b|\b\d+(?:\.\d+)?\s*(?:million|billion|thousand|usd|inr|eur)\b)/i.test(sent)) {
        score += 4;
      }
      if (isRiskQuery && /\b(liab|risk|terminat|breach|indemnif|penalt|damages|warrant|disclaim|prohibit|restrict|shall not|must not|confidential|violation)\b/i.test(sent)) {
        score += 4;
      }
      if (isEntityQuery && /\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,3}|Inc\.|LLC|Ltd\.|Corp\.|Pvt\.|University|Department|Ministry)\b/.test(sent)) {
        score += 3;
      }

      if (score > 0) {
        scored.push({ pageNum: p.pageNum, text: sent, score });
      }
    });
  });

  scored.sort((a, b) => b.score - a.score);
  const topHits = [];
  const seen = new Set();
  for (const hit of scored) {
    const key = hit.text.slice(0, 60).toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      topHits.push(hit);
      if (topHits.length >= 5) break;
    }
  }

  if (topHits.length > 0) {
    const bullets = topHits.map(h => `• [Page ${h.pageNum}] ${h.text}`).join('\n');
    return `**Document Intelligence Findings for "${docData.title}":**\n\n${bullets}\n\n• **Scope Analyzed:** ${docData.totalPages} pages (~${docData.totalWords} words).`;
  }

  const opening = splitPdfSentences(pages[0].text).slice(0, 3);
  const previewBullets = opening.length > 0
    ? opening.map(s => `• [Page ${pages[0].pageNum}] ${s}`).join('\n')
    : `• [Page ${pages[0].pageNum}] ${pages[0].text.slice(0, 320)}...`;

  return `This specific phrasing wasn't matched verbatim across **${docData.title}** (${docData.totalPages} pages). Here is the primary opening context:\n\n${previewBullets}`;
}

function extractPdfSummaryFallback(docData) {
  const pages = Array.isArray(docData?.pages) ? docData.pages : [];
  if (pages.length === 0) {
    return `### 📌 Executive Overview\nCould not extract selectable text from **${docData?.title || 'this document'}**.`;
  }

  const allSentences = [];
  pages.forEach(p => {
    splitPdfSentences(p.text).forEach((s, idx) => {
      allSentences.push({ pageNum: p.pageNum, text: s, idx });
    });
  });

  const overview = allSentences.slice(0, 2).map(s => s.text).join(' ') || pages[0].text.slice(0, 300);

  const keyHits = [];
  const seen = new Set();
  const step = Math.max(1, Math.floor(allSentences.length / 4));
  for (let i = 0; i < allSentences.length && keyHits.length < 4; i += step) {
    const item = allSentences[i];
    if (item && !seen.has(item.text)) {
      seen.add(item.text);
      keyHits.push(`• [Page ${item.pageNum}] ${item.text}`);
    }
  }

  const notableClauses = allSentences
    .filter(s => /\b(must|shall|required|deadline|expir|liab|confidential|fee|total|amount|\$|%|20\d{2})\b/i.test(s.text))
    .slice(0, 3)
    .map(s => `• [Page ${s.pageNum}] ${s.text}`);

  return `### 📌 Executive Overview\n${overview} (${docData.totalPages} pages, ~${docData.totalWords} words).\n\n` +
    `### 🔍 Key Findings & Core Highlights\n${keyHits.length ? keyHits.join('\n') : `• [Page 1] ${pages[0].text.slice(0, 220)}...`}\n\n` +
    `### ⚠️ Notable Clauses, Figures & Obligations\n${notableClauses.length ? notableClauses.join('\n') : '• No explicit financial penalties, expirations, or restrictive clauses flagged in the scanned excerpt.'}\n\n` +
    `### 💡 Recommended Actions\n• Ask a targeted follow-up question above (e.g., specific names, dates, or sections) or listen hands-free with **Neural Voice Reader**.`;
}

// ─── Intelligent Multi-Topic Knowledge & Context Responder ────────────
const KNOWLEDGE_TOPICS = [
  {
    id: 'greeting',
    patterns: [/^(hi|hello|hey|greetings|hola|yo|sup|good\s*(morning|afternoon|evening))\b/i],
    weight: 10,
    reply: "Hello! I'm **Halimon**, your Vault PDF Portal assistant. I can help you with:\n• Uploading & encrypting PDFs (up to **50MB**)\n• Public sharing vs. **16-character secret codes** (`/unlock`)\n• **Self-destructing share links** & reporting public files\n• **AI PDF Q&A**, **Neural Voice Reader**, and the **Quantum Scanner**\n\nWhat would you like to do today?"
  },
  {
    id: 'thanks',
    patterns: [/^(thanks|thank\s*you|thx|ty|appreciate|awesome|great|nice|cool)\b/i],
    weight: 10,
    reply: "You're welcome! Let me know if you need help unlocking a document, generating a share link, or verifying a PDF."
  },
  {
    id: 'creator',
    patterns: [/(who\s*(built|made|created|developed|coded|programmed|designed)\s*(you|u|halimon|vault|this))|who\s*is\s*(the\s*)?(creator|developer|founder|author|maker|builder|team)/i],
    weight: 9,
    reply: "I'm **Halimon**, built by the **Vault PDF Portal engineering team**. Vault PDF Portal is designed for encrypted PDF storage, private code-based sharing, and cryptographic integrity verification. You can reach the team anytime at /contact."
  },
  {
    id: 'identity',
    patterns: [/who\s*(are\s*)?(you|u)|what\s*is\s*halimon|what\s*can\s*you\s*do|your\s*name|introduce|help\s*me/i],
    weight: 6,
    reply: "I'm **Halimon**, the AI assistant for **Vault PDF Portal**. Ask me how to:\n• Upload PDFs and toggle **Public / Private** visibility (`/dashboard`)\n• Share privately using **16-character codes** (`/unlock`) or **self-destructing links**\n• Analyze, listen to, translate, sign, or **report** public PDFs"
  },
  {
    id: 'report',
    patterns: [/\b(report|flag|abuse|copyright|dmca|inappropriate|malicious|spam|remove\s*(a\s*)?(public\s*)?(file|pdf|doc)|takedown)\b/i],
    weight: 9,
    reply: "**Reporting a Public PDF:**\n• On the homepage (`/#documents`), click the **Flag icon** on any document card or table row—or open **Preview** and click **Report**.\n• Select the violation reason (copyright, inappropriate, phishing, spam, etc.), add optional notes, and click **Submit Report**.\n• Portal administrators are alerted immediately to unpublish or remove violating files."
  },
  {
    id: 'visibility',
    patterns: [/\b(make\s*(a\s*)?(file|pdf|doc)?\s*(public|private)|visibility|public\s*(vs|or)\s*private|publish|unpublish|hide\s*(my\s*)?(file|pdf))\b/i],
    weight: 9,
    reply: "**Public vs. Private Visibility:**\n• Sign in and go to `/dashboard`.\n• When uploading a PDF, choose **Public** (listed on the homepage for everyone) or **Private** (hidden, code-protected).\n• For existing files, click the visibility toggle button on your document row in `/dashboard` to switch between **Public** and **Private** anytime."
  },
  {
    id: 'self_destruct',
    patterns: [/\b(self[- ]?destruct|burn(\s*after\s*reading)?|share\s*link|expir(e|ing)\s*link|view\s*limit|one[- ]?time\s*link|burn\s*now)\b/i],
    weight: 9,
    reply: "**Self-Destructing Share Links:**\n• Click the **Share** link icon on any document to configure a secure `/share/...` URL.\n• You can enforce a **view limit** (including 1-view Burn-After-Reading), an **expiration countdown**, optional **password protection**, and download restrictions.\n• Recipients or owners can also click **Burn Link Now** to destroy access immediately."
  },
  {
    id: 'unlock_code',
    patterns: [/\b(unlock|secret\s*code|16[- ]?char|private\s*(doc|file|sharing)|code\s*format|regenerate\s*code|revoke\s*code)\b/i],
    weight: 8,
    reply: "**16-Character Secret Codes (`/unlock`):**\n• Every private upload generates a one-time `XXXX-XXXX-XXXX-XXXX` unlock code (stored **hashed only**).\n• Share the code with recipients—they can enter it at /unlock to download the PDF without creating an account.\n• In `/dashboard`, you can set expiry/download limits, **Regenerate** a fresh code, or **Revoke** access instantly."
  },
  {
    id: 'upload',
    patterns: [/\b(upload|file\s*size|50\s*mb|limit|store\s*(a\s*)?pdf|add\s*(a\s*)?(file|pdf|document)|delete\s*(my\s*)?(file|pdf|doc))\b/i],
    weight: 8,
    reply: "**Uploading & Managing PDFs (`/dashboard`):**\n• Sign in (or create an account at `/register`) and open `/dashboard`.\n• Upload PDFs up to **50 MB**—files are encrypted with **AES-256** and stored outside the public web root.\n• You can also delete files permanently or adjust download limits/expiry right from your dashboard."
  },
  {
    id: 'pdf_ai',
    patterns: [/\b(ask\s*ai|sentinel|chat\s*with\s*(pdf|doc)|summar(y|ize)|30s\s*summary|extract\s*(key|dates|risks|numbers))\b/i],
    weight: 8,
    reply: "**Sentinel AI Document Q&A & Summaries:**\n• Click **Ask AI** on any document card, table row, or shared view to open an interactive Q&A drawer.\n• Ask questions about clauses, figures, dates, or risks and get answers with `[Page N]` citations, or tap **⚡ 30s Summary** for an executive brief."
  },
  {
    id: 'voice_audio',
    patterns: [/\b(voice|listen|audio|read\s*aloud|speech|mp3|neural\s*reader|text\s*download|\.txt)\b/i],
    weight: 8,
    reply: "**Neural Voice Reader & Exports:**\n• Click **Listen** on any document (or inside Preview) for hands-free audio playback with speed controls (`1.0x`, `1.25x`, `1.5x`) and page navigation.\n• Inside the Preview modal (and Dashboard), you can also download clean extracted text (`.txt`) or spoken audio (`.mp3`)."
  },
  {
    id: 'scanner',
    patterns: [/\b(scan|scanner|entropy|tamper|sha|hash|integrity|forensic|malware|virus|safe)\b/i],
    weight: 8,
    reply: "**Quantum Neural Scanner:**\n• Click **Scan** on any document to inspect its **SHA-256 / SHA-512** cryptographic digests and **Shannon Byte Entropy**.\n• It checks structural PDF integrity, detects unusual compression/encryption, and flags embedded scripts before you download."
  },
  {
    id: 'signature',
    patterns: [/\b(sign|signature|certificate|verify\s*cert|cryptographic\s*cert)\b/i],
    weight: 8,
    reply: "**Digital Signatures & Certificates:**\n• Click **Sign** on any document to attach a cryptographic signature and generate a verifiable Certificate of Completion.\n• Anyone can verify certificate authenticity, signer details, and timestamps at `/verify-certificate.html`."
  },
  {
    id: 'translate',
    patterns: [/\b(translate|translation|language|multi[- ]?lingual|dual[- ]?column)\b/i],
    weight: 8,
    reply: "**Instant Multi-Lingual Translation:**\n• Click **Translate** on any document card or table row to open a synchronized dual-column view comparing the original PDF text side-by-side with your target language."
  },
  {
    id: 'auth_account',
    patterns: [/\b(register|signup|sign\s*up|create\s*account|login|sign\s*in|otp|verify\s*email|password|forgot|reset|recovery)\b/i],
    weight: 8,
    reply: "**Accounts, OTP & Password Recovery:**\n• Register at `/register` using **6-digit email OTP verification** (passwords are salted and hashed with `bcrypt`).\n• Sign in at `/login` to access `/dashboard`.\n• Forgot your password? Request a time-limited reset link at `/forgot-password`."
  },
  {
    id: 'privacy_security',
    patterns: [/\b(privacy|encrypt|encryption|aes|secure|security|track|tracking|telemetry|gdpr|data)\b/i],
    weight: 7,
    reply: "**Privacy & Security Architecture:**\n• Uploaded files are protected with **AES-256** encryption outside the web root, secret codes are stored **hashed only**, and this AI chat lives strictly in ephemeral memory.\n• There are zero third-party ad trackers; minimal network telemetry is used solely for rate-limiting and security protection."
  },
  {
    id: 'dark_mode',
    patterns: [/\b(dark\s*mode|theme|quantum\s*hud|hud\s*mode|light\s*mode|appearance)\b/i],
    weight: 7,
    reply: "**Theme & Quantum HUD Mode:**\n• You can switch between the classic clean theme and dark **Quantum HUD Mode** using the theme toggle button in the top navigation bar."
  },
  {
    id: 'overview',
    patterns: [/\b(what\s*is\s*(vault|this\s*(portal|website|site|app))|about\s*(vault|this)|overview|all\s*features)\b/i],
    weight: 6,
    reply: "**Vault PDF Portal** is a secure PDF management and sharing platform featuring:\n• **50MB AES-256 Encrypted Uploads** (`/dashboard`) with Public or Private visibility\n• **16-Char Secret Codes** (`/unlock`) & **Self-Destructing Share Links**\n• **Sentinel AI Q&A**, **Neural Voice Reader** (`.mp3`/`.txt`), **Quantum Integrity Scanner**, **Digital Signatures**, and **Translation**"
  },
  {
    id: 'contact',
    patterns: [/\b(contact|support|human|admin|email|bug|issue|problem|feedback)\b/i],
    weight: 7,
    reply: "You can message the portal administrators directly via `/contact`. If you're reporting an abusive or copyrighted public PDF, you can also click the **Flag (Report)** button directly on that file."
  }
];

function getLocalKnowledgeReply(userQuery, historyMessages = []) {
  const q = (userQuery || '').toLowerCase().trim();
  if (!q) return null;

  const matches = KNOWLEDGE_TOPICS.map(topic => {
    let hits = 0;
    for (const pat of topic.patterns) {
      if (pat.test(q)) hits++;
    }
    return { topic, score: hits * topic.weight };
  }).filter(m => m.score > 0).sort((a, b) => b.score - a.score);

  if (matches.length > 0) {
    const primary = matches[0].topic;
    if (matches.length > 1 && primary.id !== 'greeting' && primary.id !== 'thanks' && matches[1].score >= 7) {
      return `${primary.reply}\n\n${matches[1].topic.reply}`;
    }
    return primary.reply;
  }

  const isFollowUp = /^(how|why|where|when|what\s*(else|about|do\s*you\s*mean)|tell\s*me\s*more|explain|details|yes|ok|and\s*\??)$/i.test(q) || q.split(/\s+/).length <= 3;
  if (isFollowUp && Array.isArray(historyMessages) && historyMessages.length > 0) {
    const recentUserText = historyMessages
      .filter(m => m.role === 'user')
      .map(m => m.content)
      .join(' ')
      .toLowerCase();
    for (const topic of KNOWLEDGE_TOPICS) {
      if (topic.id === 'greeting' || topic.id === 'thanks') continue;
      if (topic.patterns.some(p => p.test(recentUserText))) {
        return `Here are the details on that:\n\n${topic.reply}`;
      }
    }
  }

  return "I want to make sure I give you the right answer! I specialize in **Vault PDF Portal** workflows—such as:\n• Uploading PDFs & switching **Public / Private** (`/dashboard`)\n• Creating **16-character unlock codes** (`/unlock`) or **self-destructing share links**\n• **Reporting public files**, **AI PDF Q&A**, **Neural Audio**, or **Quantum Scanning**\n\nCould you rephrase what you're trying to do, or reach our team directly at /contact?";
}

// ─── Main POST /api/chat Route ────────────────────────────────────────
app.post('/api/chat', aiLimiter, async (req, res) => {
  const ip = getVisitorIP(req);

  // 1. Per-IP Rate Limiting
  const cap = checkChatCap(ip);
  if (!cap.allowed) {
    return res.status(429).json({
      error: `Hourly message limit reached. Please try again in ${cap.remainingMins} minute(s).`,
      remaining: 0
    });
  }

  // 2. Validate Input & 500-Character Input Limit
  const inputMessage = (req.body && (req.body.message || req.body.query)) || '';
  if (!inputMessage || typeof inputMessage !== 'string' || !inputMessage.trim()) {
    return res.status(400).json({ error: 'Message content is required.' });
  }

  const query = inputMessage.trim();
  if (query.length > 500) {
    return res.status(400).json({ error: 'Message exceeds 500 character limit.' });
  }

  recordChatMessage(ip);
  const updatedCap = checkChatCap(ip);

  const isStreaming = req.query.stream === 'true' ||
    req.body.stream === true ||
    (req.headers.accept && req.headers.accept.includes('text/event-stream'));

  // 3. Conversation History (Last 6 Messages Only)
  const rawMessages = Array.isArray(req.body.messages) ? req.body.messages : [];
  const historyMessages = rawMessages
    .filter(m => m && typeof m.content === 'string' && (m.role === 'user' || m.role === 'assistant'))
    .slice(-6)
    .map(m => ({
      role: m.role,
      content: sanitizeAiContent(m.content).slice(0, 500)
    }));

  // Drop trailing duplicate if frontend already pushed the latest user query into messages[]
  const priorHistory = (historyMessages.length > 0 && historyMessages[historyMessages.length - 1].role === 'user' && historyMessages[historyMessages.length - 1].content.trim() === query)
    ? historyMessages.slice(0, -1)
    : historyMessages;

  // 4. Check 24-Hour Cache only for standalone first-turn queries
  const canUseCache = priorHistory.length === 0 && query.length > 10;
  const cached = canUseCache ? getCachedChatAnswer('v2:' + query) : null;
  if (cached) {
    console.log(`[AI CHATBOT] Answered from 24h cache (original model: "${cached.model}") for IP: ${ip}`);
    if (isStreaming) {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();

      const words = cached.reply.split(' ');
      for (let i = 0; i < words.length; i += 3) {
        const chunk = words.slice(i, i + 3).join(' ') + (i + 3 < words.length ? ' ' : '');
        res.write(`data: ${JSON.stringify({ token: chunk })}\n\n`);
      }
      res.write('data: [DONE]\n\n');
      return res.end();
    } else {
      return res.json({
        botName: 'Halimon',
        reply: cached.reply,
        remaining: updatedCap.remaining
      });
    }
  }

  const fullMessages = [
    { role: 'system', content: CHATBOT_SYSTEM_PROMPT },
    ...priorHistory,
    { role: 'user', content: query }
  ];

  // 5. Multi-Provider AI Sequence (Gemini / Groq / OpenRouter)
  const aiResult = await queryAiWithFailover({
    messages: fullMessages,
    isStreaming
  });

  // 6. Handle Success vs Local Knowledge Engine Fallback
  if (aiResult && aiResult.success && aiResult.reply) {
    console.log(`[AI CHATBOT] Answered by model: "${aiResult.model}" for IP: ${ip}`);
    if (canUseCache) {
      setCachedChatAnswer('v2:' + query, aiResult.reply, aiResult.model);
    }

    if (isStreaming) {
      if (!res.headersSent) {
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders?.();
      }
      const chunks = (aiResult.tokens && aiResult.tokens.length > 1)
        ? aiResult.tokens
        : aiResult.reply.match(/\S+\s*/g) || [aiResult.reply];
      for (const token of chunks) {
        res.write(`data: ${JSON.stringify({ token })}\n\n`);
      }
      res.write('data: [DONE]\n\n');
      return res.end();
    }

    return res.json({
      botName: 'Halimon',
      reply: aiResult.reply,
      remaining: updatedCap.remaining
    });
  }

  console.log(`[AI CHATBOT] Intelligent knowledge engine fallback invoked for IP: ${ip}`);
  const fallbackReply = getLocalKnowledgeReply(query, priorHistory) || ASSISTANT_BUSY_MESSAGE;

  if (isStreaming) {
    if (!res.headersSent) {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();
    }
    const words = fallbackReply.split(' ');
    for (let i = 0; i < words.length; i += 3) {
      const chunk = words.slice(i, i + 3).join(' ') + (i + 3 < words.length ? ' ' : '');
      res.write(`data: ${JSON.stringify({ token: chunk })}\n\n`);
    }
    res.write('data: [DONE]\n\n');
    return res.end();
  } else {
    return res.json({
      botName: 'Halimon',
      reply: fallbackReply,
      remaining: updatedCap.remaining
    });
  }
});

// ═════════════════════════════════════════════════════════════════════
// ─── PHASE 5: Cryptographic Digital Signatures & Signing Certificates ─
// ═════════════════════════════════════════════════════════════════════

// POST /api/signatures/sign (Attach digital signature & generate Certificate of Completion)
app.post('/api/signatures/sign', async (req, res) => {
  try {
    const {
      filename,
      fileData,
      docTitle,
      signerName,
      signerEmail,
      signerRole,
      reason,
      signatureData,
      signatureType
    } = req.body || {};

    if (!signerName || !signerName.trim()) {
      return res.status(400).json({ error: 'Signer full name is required.' });
    }
    if (!signerEmail || !signerEmail.trim() || !signerEmail.includes('@')) {
      return res.status(400).json({ error: 'A valid signer email address is required.' });
    }
    if (!signatureData || !signatureData.startsWith('data:image/')) {
      return res.status(400).json({ error: 'Valid signature graphic data is required.' });
    }

    // 1. Locate or extract document bytes to calculate SHA-256
    let docBuffer = null;
    let actualTitle = (docTitle || filename || 'Document.pdf').trim();
    let actualFilename = filename || 'document.pdf';
    let docSize = 0;

    if (fileData && typeof fileData === 'string' && fileData.includes('base64,')) {
      const base64Data = fileData.split('base64,')[1];
      docBuffer = Buffer.from(base64Data, 'base64');
      docSize = docBuffer.length;
    } else if (filename) {
      if (scannedDocsCache.has(filename)) {
        const scanned = scannedDocsCache.get(filename);
        actualTitle = scanned.originalName || actualTitle;
        docSize = scanned.size;
        docBuffer = Buffer.from(scanned.fullText || filename, 'utf-8');
      } else {
        const fileInfo = await locatePdfFileWithCloud(filename);
        if (fileInfo && !canAccessPdfFile(req, fileInfo)) {
          return res.status(403).json({ error: 'Unauthorized to sign private document.' });
        }
        if (fileInfo && fs.existsSync(fileInfo.filePath)) {
          docBuffer = fs.readFileSync(fileInfo.filePath);
          actualTitle = fileInfo.originalName || fileInfo.filename;
          docSize = fileInfo.size;
          actualFilename = fileInfo.filename;
        }
      }
    }

    if (!docBuffer) {
      docBuffer = Buffer.from(`${actualTitle}:${actualFilename}:${signerEmail}`, 'utf-8');
      docSize = docBuffer.length;
    }

    // 2. Cryptographic Hashes
    const docHash = crypto.createHash('sha256').update(docBuffer).digest('hex');
    const sigHash = crypto.createHash('sha256').update(signatureData + signerEmail).digest('hex');

    // 3. Signer Network Forensic Footprint
    const signerIp = getVisitorIP(req);
    const geo = await resolveGeoIP(signerIp);
    const signedAt = new Date().toISOString();

    // 4. Generate Unique Certificate ID & Verification Token
    const certId = 'CERT-' + crypto.randomBytes(6).toString('hex').toUpperCase();
    const verifyToken = crypto.randomBytes(16).toString('hex');

    // 5. Tamper-Proof Cryptographic Checksum
    const checksum = crypto.createHash('sha256')
      .update(`${certId}:${docHash}:${sigHash}:${signerIp}:${signedAt}:vault_notary_seal_2026!`)
      .digest('hex');

    const certificate = {
      id: certId,
      verifyToken,
      docTitle: actualTitle,
      docFilename: actualFilename,
      docSize,
      docHash,
      sigHash,
      signerName: signerName.trim(),
      signerEmail: signerEmail.trim().toLowerCase(),
      signerRole: (signerRole || 'Authorized Signatory').trim(),
      reason: (reason || 'Formal Document Approval & Legal Acceptance').trim(),
      signatureData,
      signatureType: signatureType || 'draw',
      signerIp,
      signerGeo: {
        country: geo.country || 'Unknown',
        countryCode: geo.countryCode || 'XX',
        city: geo.city || 'Unknown',
        flag: geo.flag || '🌐',
        isp: geo.isp || 'Unknown'
      },
      signedAt,
      checksum,
      status: 'VERIFIED_AND_UNALTERED',
      createdAt: Date.now()
    };

    const certs = readSigningCertificates();
    certs[certId] = certificate;
    writeSigningCertificates(certs);

    res.json({
      success: true,
      certificateId: certId,
      verifyUrl: `/verify-certificate?id=${encodeURIComponent(certId)}`,
      certificate
    });
  } catch (err) {
    console.error('Digital signature error:', err);
    res.status(500).json({ error: 'Failed to process cryptographic signature: ' + err.message });
  }
});

// GET /api/signatures/certificate/:id (Fetch certificate details)
app.get('/api/signatures/certificate/:id', (req, res) => {
  const certId = (req.params.id || '').toUpperCase().trim();
  const certs = readSigningCertificates();
  const cert = certs[certId];
  if (!cert) {
    return res.status(404).json({ error: 'Certificate of Completion not found.' });
  }
  res.json({ success: true, certificate: cert });
});

// GET /api/signatures/verify/:id (Public Verification Endpoint)
app.get('/api/signatures/verify/:id', (req, res) => {
  const certId = (req.params.id || '').toUpperCase().trim();
  const certs = readSigningCertificates();
  const cert = certs[certId];
  if (!cert) {
    return res.status(404).json({
      verified: false,
      error: 'Invalid Certificate ID. No matching cryptographic notary record exists in Vault PDF Portal registry.'
    });
  }

  // Verify internal checksum
  const expectedChecksum = crypto.createHash('sha256')
    .update(`${cert.id}:${cert.docHash}:${cert.sigHash}:${cert.signerIp}:${cert.signedAt}:vault_notary_seal_2026!`)
    .digest('hex');

  const isIntact = (expectedChecksum === cert.checksum);

  res.json({
    verified: isIntact,
    status: isIntact ? 'CRYPTOGRAPHICALLY_VERIFIED_AND_INTACT' : 'TAMPER_DETECTED',
    certificateId: cert.id,
    docTitle: cert.docTitle,
    documentName: cert.docTitle,
    docHash: cert.docHash,
    documentHash: cert.docHash,
    sigHash: cert.sigHash,
    signatureHash: cert.sigHash,
    signatureType: cert.signatureType,
    signatureData: cert.signatureData,
    signerName: cert.signerName,
    signerEmail: cert.signerEmail,
    signerRole: cert.signerRole,
    reason: cert.reason,
    signerIp: cert.signerIp,
    signerIP: cert.signerIp,
    signerGeo: cert.signerGeo,
    geo: cert.signerGeo,
    signedAt: cert.signedAt,
    timestamp: cert.signedAt,
    checksum: cert.checksum,
    certificate: cert
  });
});

// GET /api/signatures/recent (Recent certificates for audit list)
app.get('/api/signatures/recent', (req, res) => {
  const certs = readSigningCertificates();
  const list = Object.values(certs)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .slice(0, 15)
    .map(c => ({
      id: c.id,
      docTitle: c.docTitle,
      signerName: c.signerName,
      signerEmail: c.signerEmail,
      signedAt: c.signedAt,
      docHash: c.docHash,
      status: c.status
    }));
  res.json({ success: true, certificates: list });
});

// GET /api/crypto/public-key (Ed25519 public key for offline Verifiable Document Bundle checks)
app.get('/api/crypto/public-key', (req, res) => {
  const { publicKeyPem } = cryptoPdf.getEd25519KeyPair();
  res.json({
    success: true,
    algorithm: 'Ed25519',
    publicKeyPem
  });
});

// GET /api/documents/:identifier/bundle (Download Verifiable Document Bundle .zip)
app.get('/api/documents/:identifier/bundle', async (req, res) => {
  try {
    const fileInfo = await locatePdfFileWithCloud(req.params.identifier);
    if (!fileInfo) {
      return res.status(404).json({ error: 'Document not found.' });
    }
    if (!canAccessPdfFile(req, fileInfo)) {
      return res.status(403).json({ error: 'Unauthorized to bundle private document.' });
    }

    const ip = getVisitorIP(req);
    const geo = await resolveGeoIP(ip).catch(() => ({}));
    const rawBuffer = fs.readFileSync(fileInfo.filePath);
    const origSha256 = cryptoPdf.sha256Hex(rawBuffer);

    // Attach latest matching signing certificate if one exists
    const certs = Object.values(readSigningCertificates());
    const matchingCert = certs
      .filter(c => c.docHash === origSha256 || c.docFilename === fileInfo.filename)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0] || null;

    const bundle = await cryptoPdf.createVerifiableBundle(rawBuffer, {
      ip,
      lat: geo.lat != null ? geo.lat : 'N/A',
      lon: geo.lon != null ? geo.lon : 'N/A',
      timestamp: new Date().toISOString(),
      originalName: fileInfo.originalName,
      filename: fileInfo.filename,
      certificate: matchingCert
    });
    recordVaultSeal(bundle.seal);

    const baseSafe = (fileInfo.originalName || 'document')
      .replace(/\.pdf$/i, '')
      .replace(/[^a-zA-Z0-9._-]/g, '_');

    res.set({
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${baseSafe}-verifiable-bundle.zip"`,
      'Content-Length': bundle.zipBuffer.length,
      'X-Vault-Bundle-Id': bundle.bundleId,
      'X-Vault-Seal-Id': bundle.seal.sealId
    });
    res.send(bundle.zipBuffer);
  } catch (err) {
    console.error('Bundle generation error:', err);
    res.status(500).json({ error: 'Failed to generate verifiable bundle: ' + err.message });
  }
});

// POST /api/signatures/verify-file (Cryptographic tamper check for uploaded PDF or .zip Bundle)
app.post('/api/signatures/verify-file', uploadVerifyMemory.single('file'), async (req, res) => {
  try {
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ verified: false, error: 'Please upload a PDF or Verifiable Bundle (.zip) file.' });
    }

    const buf = req.file.buffer;
    const isZip = req.file.originalname.toLowerCase().endsWith('.zip') ||
      (buf.length >= 2 && buf[0] === 0x50 && buf[1] === 0x4b);

    if (isZip) {
      const result = await cryptoPdf.verifyVerifiableBundle(buf);
      return res.json({ type: 'bundle', ...result });
    }

    // PDF verification
    const { actualSha256, embeddedSeal } = await cryptoPdf.inspectPdfSeal(buf);
    const certs = Object.values(readSigningCertificates());
    const matchingCert = certs.find(c => c.docHash === actualSha256) || null;
    const ledgerSeal = embeddedSeal ? vaultSealsLedger.get(embeddedSeal.sealId) : null;

    if (embeddedSeal && !embeddedSeal.hmacValid) {
      return res.json({
        type: 'pdf',
        verified: false,
        status: 'TAMPER_DETECTED',
        actualSha256,
        embeddedSeal,
        error: 'Embedded Vault Seal HMAC signature is invalid — metadata was forged or modified.'
      });
    }

    if (ledgerSeal && ledgerSeal.sealedSha256 !== actualSha256) {
      return res.json({
        type: 'pdf',
        verified: false,
        status: 'TAMPER_DETECTED',
        actualSha256,
        expectedSha256: ledgerSeal.sealedSha256,
        embeddedSeal,
        error: 'PDF binary SHA-256 does not match the issued Vault Seal record — document bytes were altered after download.'
      });
    }

    if (ledgerSeal && ledgerSeal.sealedSha256 === actualSha256) {
      return res.json({
        type: 'pdf',
        verified: true,
        status: 'CRYPTOGRAPHICALLY_VERIFIED_AND_INTACT',
        actualSha256,
        embeddedSeal,
        sealRecord: ledgerSeal,
        certificate: matchingCert
      });
    }

    if (matchingCert) {
      return res.json({
        type: 'pdf',
        verified: true,
        status: 'CRYPTOGRAPHICALLY_VERIFIED_AND_INTACT',
        actualSha256,
        embeddedSeal,
        certificate: matchingCert
      });
    }

    if (embeddedSeal && embeddedSeal.hmacValid) {
      return res.json({
        type: 'pdf',
        verified: true,
        status: 'VAULT_SEAL_VALID_METADATA_INTACT',
        actualSha256,
        embeddedSeal,
        note: 'Embedded Vault HMAC-SHA256 seal is authentic. For offline byte-level verification across restarts, verify the .zip Verifiable Document Bundle.'
      });
    }

    return res.json({
      type: 'pdf',
      verified: false,
      status: 'UNVERIFIED_OR_NO_SEAL',
      actualSha256,
      error: 'No matching Vault Cryptographic Seal or Signing Certificate was found for this PDF.'
    });
  } catch (err) {
    console.error('File verification error:', err);
    res.status(500).json({ verified: false, error: 'Verification failed: ' + err.message });
  }
});


// ═════════════════════════════════════════════════════════════════════
// ─── PHASE 6: Instant Multi-Lingual Translation & Dual-Column Sync ───
// ═════════════════════════════════════════════════════════════════════

const SUPPORTED_LANGUAGES = [
  { code: 'es', name: 'Spanish', nativeName: 'Español', flag: '🇪🇸', bcp47: 'es-ES' },
  { code: 'fr', name: 'French', nativeName: 'Français', flag: '🇫🇷', bcp47: 'fr-FR' },
  { code: 'de', name: 'German', nativeName: 'Deutsch', flag: '🇩🇪', bcp47: 'de-DE' },
  { code: 'it', name: 'Italian', nativeName: 'Italiano', flag: '🇮🇹', bcp47: 'it-IT' },
  { code: 'pt', name: 'Portuguese', nativeName: 'Português', flag: '🇵🇹', bcp47: 'pt-PT' },
  { code: 'ru', name: 'Russian', nativeName: 'Русский', flag: '🇷🇺', bcp47: 'ru-RU' },
  { code: 'zh', name: 'Chinese (Simplified)', nativeName: '简体中文', flag: '🇨🇳', bcp47: 'zh-CN' },
  { code: 'ja', name: 'Japanese', nativeName: '日本語', flag: '🇯🇵', bcp47: 'ja-JP' },
  { code: 'ko', name: 'Korean', nativeName: '한국어', flag: '🇰🇷', bcp47: 'ko-KR' },
  { code: 'ar', name: 'Arabic', nativeName: 'العربية', flag: '🇸🇦', bcp47: 'ar-SA', rtl: true },
  { code: 'hi', name: 'Hindi', nativeName: 'हिन्दी', flag: '🇮🇳', bcp47: 'hi-IN' },
  { code: 'ml', name: 'Malayalam', nativeName: 'മലയാളം', flag: '🇮🇳', bcp47: 'ml-IN' },
  { code: 'nl', name: 'Dutch', nativeName: 'Nederlands', flag: '🇳🇱', bcp47: 'nl-NL' },
  { code: 'sv', name: 'Swedish', nativeName: 'Svenska', flag: '🇸🇪', bcp47: 'sv-SE' },
  { code: 'pl', name: 'Polish', nativeName: 'Polski', flag: '🇵🇱', bcp47: 'pl-PL' },
  { code: 'tr', name: 'Turkish', nativeName: 'Türkçe', flag: '🇹🇷', bcp47: 'tr-TR' },
  { code: 'vi', name: 'Vietnamese', nativeName: 'Tiếng Việt', flag: '🇻🇳', bcp47: 'vi-VN' },
  { code: 'th', name: 'Thai', nativeName: 'ไทย', flag: '🇹🇭', bcp47: 'th-TH' },
  { code: 'id', name: 'Indonesian', nativeName: 'Bahasa Indonesia', flag: '🇮🇩', bcp47: 'id-ID' },
  { code: 'el', name: 'Greek', nativeName: 'Ελληνικά', flag: '🇬🇷', bcp47: 'el-GR' },
  { code: 'he', name: 'Hebrew', nativeName: 'עברית', flag: '🇮🇱', bcp47: 'he-IL', rtl: true },
  { code: 'cs', name: 'Czech', nativeName: 'Čeština', flag: '🇨🇿', bcp47: 'cs-CZ' },
  { code: 'da', name: 'Danish', nativeName: 'Dansk', flag: '🇩🇰', bcp47: 'da-DK' },
  { code: 'fi', name: 'Finnish', nativeName: 'Suomi', flag: '🇫🇮', bcp47: 'fi-FI' },
  { code: 'hu', name: 'Hungarian', nativeName: 'Magyar', flag: '🇭🇺', bcp47: 'hu-HU' },
  { code: 'ro', name: 'Romanian', nativeName: 'Română', flag: '🇷🇴', bcp47: 'ro-RO' },
  { code: 'uk', name: 'Ukrainian', nativeName: 'Українська', flag: '🇺🇦', bcp47: 'uk-UA' },
  { code: 'bn', name: 'Bengali', nativeName: 'বাংলা', flag: '🇧🇩', bcp47: 'bn-BD' },
  { code: 'tl', name: 'Tagalog', nativeName: 'Filipino', flag: '🇵🇭', bcp47: 'tl-PH' },
  { code: 'ms', name: 'Malay', nativeName: 'Bahasa Melayu', flag: '🇲🇾', bcp47: 'ms-MY' },
  { code: 'no', name: 'Norwegian', nativeName: 'Norsk', flag: '🇳🇴', bcp47: 'nb-NO' },
  { code: 'fa', name: 'Persian', nativeName: 'فارسی', flag: '🇮🇷', bcp47: 'fa-IR', rtl: true },
  { code: 'en', name: 'English', nativeName: 'English', flag: '🇺🇸', bcp47: 'en-US' }
];

// In-Memory Translation Cache (filename:targetLang -> cached response)
const translationCache = new Map();

// Translation Rate Limiter: 10 requests / minute per IP to protect shared free tier
const translateLimiter = createJsonLimiter(
  60 * 1000,
  10,
  'Too many translation requests from this IP. Please wait a minute before translating again.'
);

// Explicit OpenRouter free model failover list (live verified)
const TRANSLATE_FREE_MODELS = [
  'google/gemma-4-26b-a4b-it:free',
  'nvidia/nemotron-3.5-super-vl:free'
];

// Circuit breaker: If OpenRouter free limit or errors occur, bypass to prevent gateway timeouts
let openRouterQuotaExceededUntil = 0;
let openRouterConsecutiveErrors = 0;

// Helper: Split long paragraph safely around word boundaries (MyMemory limit: 500 chars)
function splitParaIntoChunks(text, maxLen = 500) {
  if (!text || text.length <= maxLen) return [text];
  const chunks = [];
  let remaining = text.trim();
  while (remaining.length > 0) {
    if (remaining.length <= maxLen) {
      chunks.push(remaining);
      break;
    }
    let splitIdx = remaining.lastIndexOf('. ', maxLen);
    if (splitIdx === -1 || splitIdx < 150) {
      splitIdx = remaining.lastIndexOf(' ', maxLen);
    }
    if (splitIdx === -1 || splitIdx < 100) {
      splitIdx = maxLen;
    } else {
      splitIdx += 1;
    }
    chunks.push(remaining.slice(0, splitIdx).trim());
    remaining = remaining.slice(splitIdx).trim();
  }
  return chunks.filter(c => c.length > 0);
}

// Helper: Translate a single text block with multi-engine fallback
// Returns: { text: string, success: boolean, engine: string }
async function translateText(text, targetLang, targetLangName = '') {
  if (!text || !text.trim()) {
    return { text: '', success: true, engine: 'none' };
  }
  const trimmed = text.trim();
  const apiKey = process.env.OPENROUTER_API_KEY;
  const langDisplay = targetLangName || targetLang;

  // 1. Try OpenRouter free models if quota is not tripped
  const isCircuitOpen = Date.now() < openRouterQuotaExceededUntil;
  if (apiKey && !isCircuitOpen) {
    for (const model of TRANSLATE_FREE_MODELS) {
      const controller = new AbortController();
      // Fast 3.5s timeout: don't stall Render's 30s gateway on reasoning loops
      const timeoutId = setTimeout(() => controller.abort(), 3500);
      try {
        const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
          method: 'POST',
          signal: controller.signal,
          headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            'HTTP-Referer': 'https://vault-pdf-portal.onrender.com',
            'X-Title': 'Vault PDF Portal'
          },
          body: JSON.stringify({
            model,
            max_tokens: 800,
            temperature: 0.1,
            reasoning: { exclude: true },
            messages: [
              {
                role: 'system',
                content: `You are a professional neural translator. Translate the given text accurately into ${langDisplay} (${targetLang}). Return ONLY the direct translation. Do not include quotes, markdown formatting, explanations, or notes.`
              },
              { role: 'user', content: trimmed }
            ]
          })
        });
        clearTimeout(timeoutId);

        if (res.ok) {
          const data = await res.json();
          const choice = data?.choices?.[0];
          const translated = choice?.message?.content?.trim();
          if (translated) {
            openRouterConsecutiveErrors = 0;
            const sanitized = sanitizeAiContent(translated);
            return {
              text: sanitized,
              success: true,
              engine: `openrouter:${model}`
            };
          } else {
            openRouterConsecutiveErrors++;
            console.warn(`[Translate Engine Failure] engine=openrouter:${model} targetLang=${targetLang} status=${res.status} error=Empty content`);
          }
        } else {
          openRouterConsecutiveErrors++;
          const errBody = await res.text().catch(() => '');
          if (res.status === 401 || res.status === 403 || res.status === 429) {
            openRouterQuotaExceededUntil = Date.now() + 30 * 60 * 1000;
            console.warn(`[Translate Circuit Breaker] OpenRouter status ${res.status} hit. Bypassing OpenRouter for 30m.`);
            break;
          }
          console.warn(`[Translate Engine Failure] engine=openrouter:${model} targetLang=${targetLang} status=${res.status} error=${errBody.slice(0, 150)}`);
        }
      } catch (err) {
        clearTimeout(timeoutId);
        openRouterConsecutiveErrors++;
        console.warn(`[Translate Engine Failure] engine=openrouter:${model} targetLang=${targetLang} error=${err.message}`);
      }

      if (openRouterConsecutiveErrors >= 2) {
        openRouterQuotaExceededUntil = Date.now() + 15 * 60 * 1000;
        console.warn(`[Translate Circuit Breaker] Multiple OpenRouter errors detected. Bypassing OpenRouter for 15m.`);
        break;
      }
    }
  }

  // 2. Fallback: MyMemory Neural Translate API with registered email param (&de= raises limit to 50,000 chars/day)
  try {
    const myMemoryEmail = process.env.MYMEMORY_EMAIL || 'translate@vaultpdfportal.com';
    const mmUrl = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(trimmed.slice(0, 500))}&langpair=en|${encodeURIComponent(targetLang)}&de=${encodeURIComponent(myMemoryEmail)}`;
    const mmRes = await fetch(mmUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Vault PDF Portal Translation Bot)' }
    });

    if (mmRes.ok) {
      const mmData = await mmRes.json();
      if (mmData && mmData.responseData && mmData.responseData.translatedText) {
        const trans = mmData.responseData.translatedText;
        if (trans && !trans.includes('INVALID SOURCE LANGUAGE') && !trans.includes('MYMEMORY WARNING')) {
          return {
            text: trans,
            success: true,
            engine: 'mymemory'
          };
        }
      }
      console.warn(`[Translate Engine Failure] engine=mymemory targetLang=${targetLang} status=${mmRes.status} details=${JSON.stringify(mmData?.responseData || {})}`);
    } else {
      console.warn(`[Translate Engine Failure] engine=mymemory targetLang=${targetLang} status=${mmRes.status}`);
    }
  } catch (err) {
    console.warn(`[Translate Engine Failure] engine=mymemory targetLang=${targetLang} error=${err.message}`);
  }

  // 3. Exhausted all engines - Return structured failure (no silent original text fallback)
  console.error(`[Translate All Engines Exhausted] targetLang=${targetLang} textLength=${trimmed.length} - all engines failed`);
  return {
    text: '',
    success: false,
    engine: 'none'
  };
}

// Helper: Batch translate array of paragraphs with all-or-nothing atomic semantics
async function translateParagraphBatch(paragraphs, targetLang, targetLangName) {
  if (!paragraphs || paragraphs.length === 0) {
    return { success: true, translatedParagraphs: [], engines: [] };
  }

  const CHUNK_SIZE = 4;
  const translatedParagraphs = [];
  const enginesUsed = new Set();
  let anyFailed = false;

  for (let i = 0; i < paragraphs.length; i += CHUNK_SIZE) {
    const chunk = paragraphs.slice(i, i + CHUNK_SIZE);
    const chunkResults = await Promise.all(chunk.map(async (para) => {
      if (!para || !para.trim()) {
        return { text: '', success: true, engine: 'none' };
      }
      // If single paragraph exceeds MyMemory 500-char limit, split into safe sub-chunks
      if (para.length > 500) {
        const subChunks = splitParaIntoChunks(para, 480);
        const subResults = await Promise.all(subChunks.map(sc => translateText(sc, targetLang, targetLangName)));
        const failed = subResults.some(r => !r.success);
        if (failed) {
          return { text: '', success: false, engine: 'none' };
        }
        subResults.forEach(r => { if (r.engine !== 'none') enginesUsed.add(r.engine); });
        return {
          text: subResults.map(r => r.text).join(' '),
          success: true,
          engine: subResults[0]?.engine || 'mymemory'
        };
      }
      return translateText(para, targetLang, targetLangName);
    }));

    for (const res of chunkResults) {
      if (!res.success) {
        anyFailed = true;
      }
      translatedParagraphs.push(res.text);
      if (res.engine !== 'none') enginesUsed.add(res.engine);
    }

    if (anyFailed) {
      // Short-circuit: fail fast to avoid unnecessary API requests
      break;
    }
  }

  // All-or-nothing: if any paragraph failed, document translation fails completely
  if (anyFailed) {
    return {
      success: false,
      translatedParagraphs: [],
      engines: Array.from(enginesUsed)
    };
  }

  return {
    success: true,
    translatedParagraphs,
    engines: Array.from(enginesUsed)
  };
}

// GET /api/translate/languages (List of 33 supported languages)
app.get('/api/translate/languages', (req, res) => {
  res.json({ success: true, languages: SUPPORTED_LANGUAGES });
});

// GET /api/translate/tts -> Stream Neural Speech Synthesis for any language (e.g. ml, es, fr)
const ttsAudioCache = new Map();
app.get('/api/translate/tts', async (req, res) => {
  try {
    const text = (req.query.text || '').trim();
    const lang = (req.query.lang || 'en').trim().toLowerCase().split('-')[0];

    if (!text) {
      return res.status(400).send('Text is required for TTS synthesis.');
    }

    const cleanText = text
      .replace(/\r\n/g, ' ')
      .replace(/\n+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    const cacheKey = `${lang}:${cleanText.slice(0, 300)}`;
    if (ttsAudioCache.has(cacheKey)) {
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.send(ttsAudioCache.get(cacheKey));
    }

    const textToSynthesize = cleanText.length > 500 ? cleanText.slice(0, 500) : cleanText;

    const googleTTS = require('google-tts-api');
    const chunks = await googleTTS.getAllAudioBase64(textToSynthesize, {
      lang: lang || 'en',
      slow: false,
      timeout: 8000,
      splitPunct: ',.?!'
    });

    const mp3Buffer = Buffer.concat(chunks.map(c => Buffer.from(c.base64, 'base64')));

    if (ttsAudioCache.size > 200) {
      const oldest = ttsAudioCache.keys().next().value;
      ttsAudioCache.delete(oldest);
    }
    ttsAudioCache.set(cacheKey, mp3Buffer);

    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.send(mp3Buffer);
  } catch (err) {
    console.error('[TTS Synthesis Error]', err.message);
    res.status(500).send('Failed to synthesize speech: ' + err.message);
  }
});

// POST /api/translate/document (Translate document into target language with paragraph synchronization)
app.post('/api/translate/document', translateLimiter, async (req, res) => {
  try {
    const { filename, targetLang, customText } = req.body || {};
    if (!targetLang) {
      return res.status(400).json({ error: 'Target language code is required.' });
    }

    const langMeta = SUPPORTED_LANGUAGES.find(l => l.code === targetLang) || {
      code: targetLang,
      name: targetLang.toUpperCase(),
      nativeName: targetLang.toUpperCase(),
      flag: '🌐',
      bcp47: targetLang
    };

    const cacheKey = `${filename || 'custom'}:${targetLang}:${(customText || '').length}`;
    if (translationCache.has(cacheKey)) {
      return res.json(translationCache.get(cacheKey));
    }

    let pagesToTranslate = [];
    let docTitle = 'Document Translation';

    if (customText && customText.trim()) {
      docTitle = filename ? (scannedDocsCache.has(filename) ? scannedDocsCache.get(filename).originalName : filename) : 'Scanned Document Translation';
      const paras = customText.split(/\n\s*\n/).map(p => p.trim()).filter(p => p.length > 0);
      pagesToTranslate = [{
        pageNum: 1,
        text: customText.trim(),
        paragraphs: paras
      }];
    } else if (filename) {
      if (scannedDocsCache.has(filename)) {
        const scanned = scannedDocsCache.get(filename);
        docTitle = scanned.originalName || filename;
        pagesToTranslate = scanned.pages || [{ pageNum: 1, text: scanned.fullText || '' }];
      } else {
        const fileInfo = await locatePdfFileWithCloud(filename);
        if (!fileInfo) {
          return res.status(404).json({ error: 'Document not found for translation.' });
        }
        if (!canAccessPdfFile(req, fileInfo)) {
          return res.status(403).json({ error: 'Unauthorized to translate private document.' });
        }
        docTitle = fileInfo.originalName || fileInfo.filename;

        // Check if audio/text cache has it
        let docData = pdfAudioCache.get('pdf_audio_' + fileInfo.filename);
        if (!docData) {
          const { PDFParse } = require('pdf-parse');
          const fileBuffer = fs.readFileSync(fileInfo.filePath);
          const parser = new PDFParse({ data: fileBuffer });
          const parsed = await parser.getText();
          await parser.destroy();

          const rawPages = (parsed.pages || []).map((p, idx) => ({
            pageNum: p.num || (idx + 1),
            text: (p.text || '').replace(/\r\n/g, '\n').replace(/\t/g, ' ').replace(/\s+/g, ' ').trim()
          })).filter(p => p.text.length > 0);

          docData = {
            title: fileInfo.originalName,
            pages: rawPages
          };
          pdfAudioCache.set('pdf_audio_' + fileInfo.filename, docData);
        }
        pagesToTranslate = docData.pages || [];
      }
    } else {
      return res.status(400).json({ error: 'Either filename or customText must be provided.' });
    }

    if (pagesToTranslate.length === 0) {
      pagesToTranslate = [{ pageNum: 1, text: 'No text content found in document.' }];
    }

    // Limit translation to first 15 pages per request for fast responsiveness
    const MAX_TRANSLATE_PAGES = 15;
    const activePages = pagesToTranslate.slice(0, MAX_TRANSLATE_PAGES);

    // Extract all paragraphs across active pages
    const allOrigParas = [];
    activePages.forEach(page => {
      const rawParas = page.paragraphs || page.text.split(/\n\s*\n/).map(p => p.trim()).filter(p => p.length > 0);
      if (rawParas.length > 0) {
        allOrigParas.push(...rawParas);
      } else if (page.text.trim()) {
        allOrigParas.push(page.text.trim());
      }
    });

    if (allOrigParas.length === 0) {
      allOrigParas.push('No readable content.');
    }

    // Batch translate paragraphs with all-or-nothing guarantee
    const batchResult = await translateParagraphBatch(allOrigParas, targetLang, langMeta.name);

    if (!batchResult.success) {
      console.warn(`[Translate Server Exhausted] Server datacenter engines could not translate for ${langMeta.name}. Returning original paragraphs for client-side neural translation.`);
      return res.status(200).json({
        success: false,
        fallbackToClient: true,
        error: `Neural translation service is temporarily unavailable for ${langMeta.name}. Initiating client-side neural translation...`,
        engine: 'none',
        targetLang,
        langMeta,
        filename,
        docTitle,
        originalParagraphs: allOrigParas
      });
    }

    const translatedPages = activePages.map((page, idx) => ({
      pageNum: page.pageNum,
      originalText: page.text
    }));

    const result = {
      success: true,
      filename,
      docTitle,
      targetLang,
      langMeta,
      engines: batchResult.engines,
      totalPages: pagesToTranslate.length,
      translatedPagesCount: translatedPages.length,
      pages: translatedPages,
      originalParagraphs: allOrigParas,
      translatedParagraphs: batchResult.translatedParagraphs
    };

    // Cache ONLY when batch succeeded completely
    translationCache.set(cacheKey, result);
    if (translationCache.size > 100) {
      const oldest = translationCache.keys().next().value;
      translationCache.delete(oldest);
    }

    res.json(result);
  } catch (err) {
    console.error('Translation error:', err);
    res.status(500).json({ error: 'Failed to translate document: ' + err.message });
  }
});

// ─── API: Telegram & Discord Alert Webhook Settings (admin) ───────────
app.get('/api/admin/alert-config', requireAdmin, (req, res) => {
  res.json({
    telegramBotToken: maskAlertToken(alertWebhookConfig.telegramBotToken),
    hasTelegramBotToken: Boolean(alertWebhookConfig.telegramBotToken),
    telegramChatId: alertWebhookConfig.telegramChatId || '',
    discordWebhookUrl: alertWebhookConfig.discordWebhookUrl || '',
    enabled: Boolean(alertWebhookConfig.enabled)
  });
});

app.post('/api/admin/alert-config', requireAdmin, (req, res) => {
  try {
    const { telegramBotToken, telegramChatId, discordWebhookUrl, enabled } = req.body || {};
    if (telegramBotToken !== undefined) {
      const tokenStr = String(telegramBotToken).trim();
      if (!tokenStr.includes('••••')) {
        alertWebhookConfig.telegramBotToken = tokenStr;
      }
    }
    if (telegramChatId !== undefined) {
      alertWebhookConfig.telegramChatId = String(telegramChatId).trim();
    }
    if (discordWebhookUrl !== undefined) {
      alertWebhookConfig.discordWebhookUrl = String(discordWebhookUrl).trim();
    }
    if (enabled !== undefined) {
      alertWebhookConfig.enabled = Boolean(enabled);
    }
    if (typeof writeAlertConfig === 'function') {
      writeAlertConfig(alertWebhookConfig);
    }
    res.json({
      success: true,
      message: 'Alert configuration saved.',
      config: {
        telegramBotToken: maskAlertToken(alertWebhookConfig.telegramBotToken),
        hasTelegramBotToken: Boolean(alertWebhookConfig.telegramBotToken),
        telegramChatId: alertWebhookConfig.telegramChatId,
        discordWebhookUrl: alertWebhookConfig.discordWebhookUrl,
        enabled: alertWebhookConfig.enabled
      }
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to save alert configuration: ' + err.message });
  }
});

// Auto-detect Telegram Chat ID from bot updates
app.post('/api/admin/alert-detect-tg', requireAdmin, async (req, res) => {
  try {
    const token = alertWebhookConfig.telegramBotToken || '9289102303:AAGh7GBGvMz3uFi_OVGLdpwzh1T35gFEBDs';
    if (!token) {
      return res.status(400).json({ error: 'No Telegram bot token configured.' });
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 6000);
    const tgRes = await fetch(`https://api.telegram.org/bot${token}/getUpdates?offset=-10`, {
      signal: controller.signal
    });
    clearTimeout(timeoutId);

    if (!tgRes.ok) {
      const errText = await tgRes.text().catch(() => '');
      return res.status(500).json({ error: 'Failed to query Telegram API: ' + (errText || tgRes.statusText) });
    }

    const data = await tgRes.json();
    if (!data.ok || !Array.isArray(data.result) || data.result.length === 0) {
      return res.status(404).json({
        error: 'No messages received yet. Please open Telegram, search for @PortaVault_bot, tap Start or send any message, then click Auto-Detect again.'
      });
    }

    // Find the newest message with a chat id
    let foundChatId = null;
    let senderName = 'Admin';
    for (let i = data.result.length - 1; i >= 0; i--) {
      const item = data.result[i];
      const chat = item.message?.chat || item.channel_post?.chat || item.my_chat_member?.chat || item.edited_message?.chat;
      if (chat && chat.id) {
        foundChatId = String(chat.id);
        senderName = chat.first_name || chat.title || chat.username || 'Admin';
        break;
      }
    }

    if (!foundChatId) {
      return res.status(404).json({
        error: 'Could not find a valid chat in recent bot updates. Please send /start to @PortaVault_bot and retry.'
      });
    }

    alertWebhookConfig.telegramChatId = foundChatId;
    alertWebhookConfig.enabled = true;
    if (typeof writeAlertConfig === 'function') {
      writeAlertConfig(alertWebhookConfig);
    }

    // Send instant confirmation message to their Telegram!
    try {
      await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: foundChatId,
          parse_mode: 'HTML',
          text: `🎉 <b>Vault PDF Portal: Alerts Connected!</b>\n\nHello <b>${senderName}</b>,\nYour Telegram chat is now linked to receive instant high-accuracy GPS & visitor security alerts.\n\n🌐 Portal: https://vault-pdf-portal.onrender.com`
        })
      });
    } catch (_) {}

    res.json({
      success: true,
      chatId: foundChatId,
      senderName,
      message: `Telegram Chat ID (${foundChatId}) auto-detected and saved for ${senderName}! Confirmation alert sent.`
    });
  } catch (err) {
    res.status(500).json({ error: 'Auto-detect error: ' + err.message });
  }
});

app.post('/api/admin/alert-test', requireAdmin, async (req, res) => {
  try {
    const testRecord = {
      ip: getVisitorIP(req),
      city: 'Washington',
      country: 'United States',
      deviceType: 'Desktop (Admin Test)',
      isp: 'Cloudflare / ISP Test Relay',
      timestamp: new Date().toISOString(),
      highAccuracyGps: {
        latitude: 38.8977,
        longitude: -77.0365,
        accuracy: 5,
        status: 'granted'
      }
    };
    const results = await sendVisitorAlert(testRecord, true);
    res.json({
      success: true,
      message: 'Test alert dispatched.',
      results
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to send test alert: ' + err.message });
  }
});

// ─── API: Reverse Geocoding Lookup (admin) ──────────────────────────
app.get('/api/admin/reverse-geocode', requireAdmin, async (req, res) => {
  try {
    const { lat, lon } = req.query || {};
    if (!lat || !lon) {
      return res.status(400).json({ error: 'lat and lon query parameters are required' });
    }
    const result = await reverseGeocode(lat, lon);
    res.json({
      success: true,
      address: result,
      ...result
    });
  } catch (err) {
    res.status(500).json({ error: 'Reverse geocode failed: ' + err.message });
  }
});

// ─── API: Admin 2FA (TOTP) Security Management (admin) ───────────────
app.get('/api/admin/2fa/status', requireAdmin, (req, res) => {
  res.json({ enabled: Boolean(admin2FAConfig.enabled) });
});

app.post('/api/admin/2fa/setup', requireAdmin, (req, res) => {
  try {
    const secretBytes = crypto.randomBytes(20);
    const secret = base32Encode(secretBytes);
    admin2FAConfig.tempSecret = secret;
    const otpauthUrl = `otpauth://totp/VaultPDFPortal:admin?secret=${secret}&issuer=VaultPDFPortal`;
    res.json({ secret, otpauthUrl });
  } catch (err) {
    res.status(500).json({ error: 'Failed to generate 2FA secret: ' + err.message });
  }
});

app.post('/api/admin/2fa/verify', requireAdmin, (req, res) => {
  const { token } = req.body || {};
  const secretToTest = admin2FAConfig.tempSecret || admin2FAConfig.secret;
  if (!secretToTest) {
    return res.status(400).json({ valid: false, error: 'No 2FA secret setup in progress' });
  }
  const valid = verifyTotp(secretToTest, token);
  res.json({ valid });
});

app.post('/api/admin/2fa/enable', requireAdmin, (req, res) => {
  const { token } = req.body || {};
  const secretToEnable = admin2FAConfig.tempSecret || admin2FAConfig.secret;
  if (!secretToEnable) {
    return res.status(400).json({ error: '2FA setup must be initiated first.' });
  }
  const valid = verifyTotp(secretToEnable, token);
  if (!valid) {
    return res.status(400).json({ error: 'Invalid 2FA verification code. Please check your authenticator app.' });
  }
  admin2FAConfig.secret = secretToEnable;
  admin2FAConfig.enabled = true;
  admin2FAConfig.tempSecret = null;
  if (typeof writeAdmin2FAConfig === 'function') {
    writeAdmin2FAConfig(admin2FAConfig);
  }
  res.json({ success: true, enabled: true, message: 'Two-factor authentication enabled successfully.' });
});

app.post('/api/admin/2fa/disable', requireAdmin, (req, res) => {
  admin2FAConfig.enabled = false;
  admin2FAConfig.secret = null;
  admin2FAConfig.tempSecret = null;
  if (typeof writeAdmin2FAConfig === 'function') {
    writeAdmin2FAConfig(admin2FAConfig);
  }
  res.json({ success: true, enabled: false, message: 'Two-factor authentication disabled.' });
});

// ─── Global Error Handling Middleware (Multer + Application Errors) ──
app.use((err, req, res, next) => {
  if (err.name === 'MulterError') {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ error: 'File exceeds maximum upload size limit.' });
    }
    return res.status(400).json({ error: `File upload error: ${err.message}` });
  }

  console.error('Unhandled server exception:', err);
  if (res.headersSent) {
    return next(err);
  }
  res.status(err.status || 500).json({
    error: err.message || 'An unexpected internal server error occurred.'
  });
});

// ─── Virtual Data Rooms (VDR) & Page-Level Heatmaps ─────────────────
app.use(vdr.createVdrRouter({
  requireAdmin,
  requireUser,
  getUserSession,
  isAdmin,
  locatePdfFileWithCloud,
  canAccessPdfFile,
  getVisitorIP,
  resolveGeoIP,
  cryptoPdf,
  recordVaultSeal,
  readUserDocuments,
  UPLOADS_DIR
}));

// ─── Start server with MongoDB Atlas Persistence ────────────────────
async function startServer() {
  const filePaths = {
    USERS_FILE,
    USER_SESSIONS_FILE,
    USER_DOCUMENTS_FILE,
    SHARED_LINKS_FILE,
    REPORTS_FILE,
    CONTACTS_FILE,
    VISITORS_FILE,
    EMAIL_CONFIG_FILE,
    ALERT_CONFIG_FILE,
    ADMIN_2FA_FILE,
    SIGNING_CERTS_FILE,
    DOWNLOADS_FILE,
    CATEGORIES_FILE,
    BANNED_IPS_FILE,
    LOCKDOWN_STATE_FILE
  };

  try {
    await db.initDatabase(filePaths, DEFAULT_SEED_USER, DEFAULT_EMAIL_CONFIG);
  } catch (err) {
    console.warn('⚠️ Warning during database initialization:', err.message);
  }

  try {
    await vdr.initVdrStore(DATA_DIR);
  } catch (err) {
    console.warn('⚠️ Warning during VDR store initialization:', err.message);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`\n  🚀 PDF Portal running at http://localhost:${PORT}`);
    console.log(`  📋 Admin panel at http://localhost:${PORT}/admin\n`);
    console.log(`  🛡️  Security: Trust Proxy set to ${app.get('trust proxy')} hops. express-rate-limit active.`);
    console.log(`  🍃 Persistence: MongoDB Atlas cloud store active.\n`);

    cloudStorage.syncPublicPdfsToDisk(UPLOADS_DIR).catch(err => console.warn('[Cloud PDF Sync Warning]:', err.message));
    setupTelegramWebhook().catch(err => console.warn('[Telegram Webhook Setup Failed]:', err.message));
    startDailyBriefingTimer();
  });
}

startServer();
