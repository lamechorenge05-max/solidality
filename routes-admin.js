// ══════════════════════════════════════════════════════════════════
//  SOLIDARITY CYBER — routes-admin.js
//  Admin dashboard API. Mounted at /api/admin by server.js.
//  Auth: HMAC-signed bearer tokens issued by /login.
// ══════════════════════════════════════════════════════════════════
const express = require('express');
const crypto  = require('crypto');

const { Service, Order, Settings, EmailLog } = require('./db');
const mailer = require('./mailer');

const router = express.Router();

const TOKEN_SECRET = process.env.ADMIN_TOKEN_SECRET || '';
const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

if (!TOKEN_SECRET) {
  console.error('❌ ADMIN_TOKEN_SECRET not set — admin auth will reject all requests.');
}

// ── Token helpers ─────────────────────────────────────────────────
// Format: "<expiry-ms>.<hmac-sha256-hex>"
// Stateless, no session store. Rotating ADMIN_TOKEN_SECRET logs
// everyone out — acceptable for a single-admin system.
function signToken(exp) {
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(String(exp)).digest('hex');
  return `${exp}.${sig}`;
}

function verifyToken(token) {
  if (!token || !TOKEN_SECRET) return false;
  const parts = String(token).split('.');
  if (parts.length !== 2) return false;

  const [expStr, sig] = parts;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || Date.now() > exp) return false;

  const expected = crypto.createHmac('sha256', TOKEN_SECRET).update(expStr).digest('hex');
  const a = Buffer.from(sig, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length) return false;
  try { return crypto.timingSafeEqual(a, b); }
  catch { return false; }
}

// ── Auth middleware ───────────────────────────────────────────────
function auth(req, res, next) {
  const header = req.headers.authorization || '';
  const token  = header.replace(/^Bearer\s+/i, '').trim();
  if (!verifyToken(token)) return res.status(401).json({ error: 'Unauthorized' });
  next();
}

const getSettings = () => Settings.findOne({ key: 'main' });

function slugify(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60) || 'service';
}

// ══════════════════════════════════════════════════════════════════
//  AUTH
// ══════════════════════════════════════════════════════════════════

// POST /api/admin/login  — rate-limited in server.js (10 / 15min)
router.post('/login', (req, res) => {
  const expected = process.env.ADMIN_PASSWORD;
  if (!expected) return res.status(500).json({ error: 'Admin password not configured on server.' });

  const submitted = String(req.body?.password || '');
  if (!submitted) return res.status(400).json({ error: 'Password required.' });

  // Constant-time compare — prevents timing oracle on the password
  const a = Buffer.from(submitted);
  const b = Buffer.from(expected);
  const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!ok) {
    console.warn(`[ADMIN] failed login from ip=${req.ip}`);
    return res.status(401).json({ error: 'Invalid password.' });
  }

  const exp = Date.now() + TOKEN_TTL_MS;
  console.log(`[ADMIN] login ok from ip=${req.ip}`);
  res.json({ token: signToken(exp), expiresAt: exp });
});

// GET /api/admin/me — sanity check that the stored token is valid
router.get('/me', auth, (_req, res) => res.json({ ok: true }));

// ══════════════════════════════════════════════════════════════════
//  DASHBOARD STATS
// ══════════════════════════════════════════════════════════════════

router.get('/stats', auth, async (_req, res, next) => {
  try {
    const [
      total, newCount, inProgress, completed, cancelled,
      paidCount, failedCount,
      revenueAgg,
      activeServices,
      recentOrders,
    ] = await Promise.all([
      Order.countDocuments(),
      Order.countDocuments({ orderStatus: 'new' }),
      Order.countDocuments({ orderStatus: 'in_progress' }),
      Order.countDocuments({ orderStatus: 'completed' }),
      Order.countDocuments({ orderStatus: 'cancelled' }),
      Order.countDocuments({ paymentStatus: 'paid' }),
      Order.countDocuments({ paymentStatus: 'failed' }),
      Order.aggregate([
        { $match: { paymentStatus: 'paid' } },
        { $group: { _id: null, total: { $sum: '$amountPaid' } } },
      ]),
      Service.countDocuments({ active: true }),
      Order.find().sort({ createdAt: -1 }).limit(10)
        .select('ref client.name serviceName price paymentStatus orderStatus createdAt')
        .lean(),
    ]);

    res.json({
      orders: {
        total, new: newCount, in_progress: inProgress,
        completed, cancelled,
      },
      payments: {
        paid: paidCount,
        failed: failedCount,
        unpaid: total - paidCount,
        revenue: revenueAgg[0]?.total || 0,
      },
      services: { active: activeServices },
      recentOrders,
    });
  } catch (err) { next(err); }
});

// ══════════════════════════════════════════════════════════════════
//  SERVICES CRUD
// ══════════════════════════════════════════════════════════════════

router.get('/services', auth, async (_req, res, next) => {
  try {
    res.json(await Service.find().sort({ order: 1, name: 1 }).lean());
  } catch (err) { next(err); }
});

router.post('/services', auth, async (req, res, next) => {
  try {
    const { name, category, description, price, payMode, active, order } = req.body || {};

    const cleanName = String(name || '').trim();
    if (!cleanName) return res.status(400).json({ error: 'Name is required.' });
    if (cleanName.length > 120) return res.status(400).json({ error: 'Name too long (max 120).' });

    const numPrice = Number(price);
    if (!Number.isFinite(numPrice) || numPrice < 0) {
      return res.status(400).json({ error: 'Price must be a number ≥ 0.' });
    }

    // Slug collision handling — append short random suffix if needed
    let slug = slugify(cleanName);
    if (await Service.exists({ slug })) {
      slug = `${slug}-${crypto.randomBytes(2).toString('hex')}`;
    }

    const service = await Service.create({
      name: cleanName,
      slug,
      category: String(category || 'General').trim().slice(0, 60),
      description: String(description || '').trim().slice(0, 500),
      price: numPrice,
      payMode: ['default', 'prepay', 'postpay'].includes(payMode) ? payMode : 'default',
      active: active !== false,
      order: Number.isFinite(Number(order)) ? Number(order) : 0,
    });

    console.log(`[ADMIN] service created "${service.name}" slug=${service.slug}`);
    res.json(service);
  } catch (err) { next(err); }
});

router.patch('/services/:id', auth, async (req, res, next) => {
  try {
    const allowed = ['name', 'category', 'description', 'price', 'payMode', 'active', 'order'];
    const update = {};

    for (const k of allowed) {
      if (!(k in req.body)) continue;
      const v = req.body[k];
      if (k === 'price') {
        const n = Number(v);
        if (!Number.isFinite(n) || n < 0) return res.status(400).json({ error: 'Invalid price.' });
        update.price = n;
      } else if (k === 'order') {
        const n = Number(v);
        update.order = Number.isFinite(n) ? n : 0;
      } else if (k === 'active') {
        update.active = Boolean(v);
      } else if (k === 'payMode') {
        if (!['default', 'prepay', 'postpay'].includes(v)) {
          return res.status(400).json({ error: 'Invalid payMode.' });
        }
        update.payMode = v;
      } else {
        update[k] = String(v || '').trim().slice(0, 500);
      }
    }

    const svc = await Service.findByIdAndUpdate(req.params.id, { $set: update }, { new: true });
    if (!svc) return res.status(404).json({ error: 'Service not found.' });
    res.json(svc);
  } catch (err) { next(err); }
});

router.delete('/services/:id', auth, async (req, res, next) => {
  try {
    const svc = await Service.findByIdAndDelete(req.params.id);
    if (!svc) return res.status(404).json({ error: 'Service not found.' });
    console.log(`[ADMIN] service deleted "${svc.name}"`);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// ══════════════════════════════════════════════════════════════════
//  ORDERS
// ══════════════════════════════════════════════════════════════════

router.get('/orders', auth, async (req, res, next) => {
  try {
    const { status, payment, q, limit } = req.query;
    const filter = {};

    if (status && ['new', 'in_progress', 'completed', 'cancelled'].includes(status)) {
      filter.orderStatus = status;
    }
    if (payment && ['pending', 'paid', 'failed', 'expired', 'refunded'].includes(payment)) {
      filter.paymentStatus = payment;
    }
    if (q && String(q).trim()) {
      const rx = new RegExp(String(q).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [
        { ref: rx },
        { 'client.name': rx },
        { 'client.email': rx },
        { 'client.phone': rx },
        { serviceName: rx },
      ];
    }

    const cap = Math.min(Math.max(parseInt(limit, 10) || 100, 1), 500);
    const orders = await Order.find(filter)
      .sort({ createdAt: -1 })
      .limit(cap)
      .select('-history')
      .lean();

    res.json({ orders, count: orders.length });
  } catch (err) { next(err); }
});

router.get('/orders/:id', auth, async (req, res, next) => {
  try {
    const order = await Order.findById(req.params.id).lean();
    if (!order) return res.status(404).json({ error: 'Order not found.' });
    res.json(order);
  } catch (err) { next(err); }
});

// PATCH — status/notes/price changes
router.patch('/orders/:id', auth, async (req, res, next) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found.' });

    const { orderStatus, paymentStatus, adminNotes, price } = req.body || {};

    if (orderStatus !== undefined) {
      if (!['new', 'in_progress', 'completed', 'cancelled'].includes(orderStatus)) {
        return res.status(400).json({ error: 'Invalid orderStatus.' });
      }
      order.orderStatus = orderStatus;
      if (orderStatus === 'completed' && !order.completedAt) order.completedAt = new Date();
      order.history.push({ action: `status:${orderStatus}` });
    }

    if (paymentStatus !== undefined) {
      if (!['pending', 'paid', 'failed', 'expired', 'refunded'].includes(paymentStatus)) {
        return res.status(400).json({ error: 'Invalid paymentStatus.' });
      }
      order.paymentStatus = paymentStatus;
      order.history.push({ action: `payment:${paymentStatus}` });
    }

    if (adminNotes !== undefined) {
      order.adminNotes = String(adminNotes).slice(0, 5000);
    }

    if (price !== undefined) {
      const n = Number(price);
      if (!Number.isFinite(n) || n < 0) return res.status(400).json({ error: 'Invalid price.' });
      order.price = n;
      order.history.push({ action: 'price_change', note: `→ ${n}` });
    }

    await order.save();
    res.json(order);
  } catch (err) { next(err); }
});

// DELETE
router.delete('/orders/:id', auth, async (req, res, next) => {
  try {
    const order = await Order.findByIdAndDelete(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found.' });
    console.log(`[ADMIN] order deleted ${order.ref}`);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// POST /api/admin/orders/:id/complete — mark complete + email client
router.post('/orders/:id/complete', auth, async (req, res, next) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found.' });
    if (order.orderStatus === 'completed') {
      return res.status(400).json({ error: 'Order is already completed.' });
    }

    order.orderStatus = 'completed';
    order.completedAt = new Date();
    if (req.body?.adminNotes !== undefined) {
      order.adminNotes = String(req.body.adminNotes).slice(0, 5000);
    }
    order.history.push({ action: 'completed' });
    await order.save();

    // Notify the customer (fire-and-forget; failure logged)
    const settings = await getSettings();
    mailer.sendClientCompleted(order, settings).catch(() => {});

    console.log(`[ADMIN] order ${order.ref} marked COMPLETE`);
    res.json({ ok: true, order });
  } catch (err) { next(err); }
});

// ══════════════════════════════════════════════════════════════════
//  CUSTOM EMAIL
// ══════════════════════════════════════════════════════════════════

// POST /api/admin/email — send an arbitrary email to a client
router.post('/email', auth, async (req, res, next) => {
  try {
    const { to, subject, body, orderId } = req.body || {};

    const cleanTo = String(to || '').trim().toLowerCase();
    if (!cleanTo || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanTo)) {
      return res.status(400).json({ error: 'Valid recipient email required.' });
    }
    const cleanSubject = String(subject || '').trim();
    if (!cleanSubject) return res.status(400).json({ error: 'Subject is required.' });
    const cleanBody = String(body || '').trim();
    if (!cleanBody) return res.status(400).json({ error: 'Email body is required.' });

    const settings = await getSettings();
    const log = await mailer.sendCustom({
      to: cleanTo,
      subject: cleanSubject,
      body: cleanBody,
      orderId: orderId || undefined,
      settings,
    });

    res.json({ ok: log.status === 'sent', log });
  } catch (err) { next(err); }
});

// ══════════════════════════════════════════════════════════════════
//  SETTINGS
// ══════════════════════════════════════════════════════════════════

router.get('/settings', auth, async (_req, res, next) => {
  try {
    let s = await getSettings();
    if (!s) s = await Settings.create({ key: 'main' });
    res.json(s);
  } catch (err) { next(err); }
});

router.patch('/settings', auth, async (req, res, next) => {
  try {
    const s = await getSettings();
    if (!s) return res.status(500).json({ error: 'Settings document missing.' });

    const body = req.body || {};

    // Business fields
    if (body.businessName !== undefined) s.businessName = String(body.businessName).slice(0, 80);
    if (body.tagline      !== undefined) s.tagline      = String(body.tagline).slice(0, 200);
    if (body.whatsapp     !== undefined) s.whatsapp     = String(body.whatsapp).slice(0, 40);
    if (body.contactEmail !== undefined) s.contactEmail = String(body.contactEmail).toLowerCase().slice(0, 120);

    // Admin emails — array of valid addresses
    if (Array.isArray(body.adminEmails)) {
      s.adminEmails = body.adminEmails
        .map(e => String(e || '').trim().toLowerCase())
        .filter(e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e))
        .slice(0, 10);
    }

    // Pay defaults
    if (['prepay', 'postpay'].includes(body.defaultPayMode)) s.defaultPayMode = body.defaultPayMode;
    if (body.allowClientChoosePayMode !== undefined) {
      s.allowClientChoosePayMode = Boolean(body.allowClientChoosePayMode);
    }

    // Brevo sender (optional override of env)
    if (body.brevoSenderEmail !== undefined) s.brevoSenderEmail = String(body.brevoSenderEmail).toLowerCase().slice(0, 120);
    if (body.brevoSenderName  !== undefined) s.brevoSenderName  = String(body.brevoSenderName).slice(0, 80);

    // Email templates — all 8 fields
    const templateFields = [
      'emailNewOrderSubject', 'emailNewOrderBody',
      'emailClientReceivedSubject', 'emailClientReceivedBody',
      'emailClientPaidSubject', 'emailClientPaidBody',
      'emailClientCompletedSubject', 'emailClientCompletedBody',
    ];
    for (const f of templateFields) {
      if (body[f] !== undefined) s[f] = String(body[f]).slice(0, 20000);
    }

    await s.save();
    res.json(s);
  } catch (err) { next(err); }
});

// ══════════════════════════════════════════════════════════════════
//  EMAIL LOG
// ══════════════════════════════════════════════════════════════════

router.get('/emails', auth, async (req, res, next) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
    const filter = {};
    if (req.query.status && ['sent', 'failed'].includes(req.query.status)) {
      filter.status = req.query.status;
    }
    const logs = await EmailLog.find(filter)
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();
    res.json({ logs, count: logs.length });
  } catch (err) { next(err); }
});

module.exports = router;
