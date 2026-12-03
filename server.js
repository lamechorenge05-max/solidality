// ══════════════════════════════════════════════════════════════════
//  SOLIDARITY CYBER — server.js
//  Express bootstrap: env validation → Mongo → routes → static.
// ══════════════════════════════════════════════════════════════════
require('dotenv').config();

const express = require('express');
const rateLimit = require('express-rate-limit');
const mongoose = require('mongoose');
const path = require('path');

// ── 1. Environment pre-flight ─────────────────────────────────────
// Fail fast with ONE clear message listing everything that's missing,
// instead of dying halfway through require() with a cryptic error.
const REQUIRED_ENV = [
  'MONGODB_URI',
  'ADMIN_PASSWORD',
  'ADMIN_TOKEN_SECRET',
  'MPESA_CONSUMER_KEY',
  'MPESA_CONSUMER_SECRET',
  'MPESA_SHORTCODE',
  'MPESA_PASSKEY',
  'MPESA_CALLBACK_URL',
];
const missing = REQUIRED_ENV.filter(k => !process.env[k]);
if (missing.length) {
  console.error('❌ Missing required environment variables:');
  missing.forEach(k => console.error(`   • ${k}`));
  console.error('   See .env.example');
  process.exit(1);
}

// Soft warnings — app runs, but these will bite you in production.
if ((process.env.ADMIN_PASSWORD || '').length < 12) {
  console.warn('⚠️  ADMIN_PASSWORD is under 12 chars — use something longer.');
}
if ((process.env.ADMIN_TOKEN_SECRET || '').length < 32) {
  console.warn('⚠️  ADMIN_TOKEN_SECRET is under 32 chars — generate a longer random value.');
}
if (!process.env.BREVO_API_KEY) {
  console.warn('⚠️  BREVO_API_KEY not set — outgoing emails will be logged as failed.');
}
if (!process.env.BREVO_SENDER_EMAIL) {
  console.warn('⚠️  BREVO_SENDER_EMAIL not set — outgoing emails will be logged as failed.');
}
if (process.env.MPESA_ENV === 'production' && !String(process.env.MPESA_CALLBACK_URL || '').startsWith('https://')) {
  console.warn('⚠️  MPESA_CALLBACK_URL must be HTTPS in production.');
}

// Require modules that depend on env AFTER validation.
const { connectDB } = require('./db');
const publicRoutes = require('./routes-public');
const adminRoutes = require('./routes-admin');

const app = express();
app.disable('x-powered-by');

// ── 2. Core middleware ────────────────────────────────────────────
// Render is a single-layer proxy — trust X-Forwarded-For for req.ip.
app.set('trust proxy', 1);

app.use(express.json({ limit: '200kb' }));
app.use(express.urlencoded({ extended: true, limit: '200kb' }));

// Concise request log for API traffic — proves whether Safaricom
// callbacks actually reach us and shows real client IPs.
app.use((req, _res, next) => {
  if (req.path.startsWith('/api/') || req.path === '/health') {
    console.log(`[REQ] ${req.method} ${req.path} ip=${req.ip}`);
  }
  next();
});

// ── 3. Rate limits ────────────────────────────────────────────────
const rl = (windowMs, max, error) => rateLimit({
  windowMs, max, standardHeaders: true, legacyHeaders: false, message: { error },
});

const generalApiLimit = rl(60 * 1000,        120, 'Too many requests. Please slow down.');
const orderCreateLimit = rl(60 * 1000,        5, 'Too many order attempts. Please wait a minute.');
const payLimit        = rl(60 * 1000,        5, 'Too many payment attempts. Please wait a minute.');
const statusLimit     = rl(60 * 1000,       60, 'Too many status checks.');
const loginLimit      = rl(15 * 60 * 1000,  10, 'Too many login attempts. Try again in 15 minutes.');

// Broad gate on all /api — specific limits below tighten it further.
app.use('/api', generalApiLimit);

// Per-route overrides applied BEFORE the routers mount.
// req.path here is relative to '/api/orders'.
app.use('/api/orders', (req, res, next) => {
  if (req.method === 'POST' && req.path === '/')          return orderCreateLimit(req, res, next);
  if (req.method === 'POST' && /\/[^/]+\/pay$/.test(req.path)) return payLimit(req, res, next);
  if (req.method === 'GET'  && /^\/[^/]+$/.test(req.path))     return statusLimit(req, res, next);
  next();
});

app.use('/api/admin/login', loginLimit);

// ── 4. Routes ─────────────────────────────────────────────────────
app.use('/api/admin', adminRoutes);
app.use('/api',       publicRoutes);

// ── 5. Static site + page routes ──────────────────────────────────
app.use(express.static(path.join(__dirname, 'public')));

app.get('/admin', (_req, res) =>
  res.sendFile(path.join(__dirname, 'public', 'admin.html')));

// ── 6. Health (outside /api so it bypasses rate limits) ───────────
app.get('/health', (_req, res) => {
  const dbState = ['disconnected', 'connected', 'connecting', 'disconnecting'][mongoose.connection.readyState] || 'unknown';
  res.json({
    ok: true,
    env: process.env.MPESA_ENV || 'sandbox',
    db: dbState,
    uptime: Math.floor(process.uptime()),
  });
});

// ── 7. 404 for unknown API + SPA fallback ─────────────────────────
app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found' });
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ── 8. Central error handler (must be last) ───────────────────────
app.use((err, req, res, _next) => {
  console.error(`[ERR] ${req.method} ${req.path}:`, err.message);
  if (res.headersSent) return;
  const status = err.status || 500;
  const expose = err.expose || status < 500;
  res.status(status).json({ error: expose ? err.message : 'Server error' });
});

// ── 9. Boot ───────────────────────────────────────────────────────
(async () => {
  try {
    await connectDB();
  } catch (err) {
    console.error('❌ MongoDB connection failed:', err.message);
    process.exit(1);
  }

  const port = Number(process.env.PORT) || 3000;
  const server = app.listen(port, () => {
    console.log(`\n✅ Solidarity Cyber — running on port ${port}`);
    console.log(`   M-Pesa env:  ${process.env.MPESA_ENV || 'sandbox'}`);
    console.log(`   Callback:    ${process.env.MPESA_CALLBACK_URL}`);
    if (process.env.PUBLIC_URL) console.log(`   Public URL:  ${process.env.PUBLIC_URL}`);
    console.log('');
  });

  // Graceful shutdown so Render can drain in-flight requests.
  const shutdown = (sig) => {
    console.log(`\n${sig} received — shutting down...`);
    server.close(async () => {
      try { await mongoose.connection.close(); } catch (_) {}
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT',  () => shutdown('SIGINT'));
})();
