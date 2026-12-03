// ══════════════════════════════════════════════════════════════════
//  SOLIDARITY CYBER — routes-public.js
//  Customer-facing API. Mounted at /api by server.js.
// ══════════════════════════════════════════════════════════════════
const express = require('express');
const crypto  = require('crypto');

const { Service, Order, Settings } = require('./db');
const { stkPush, queryStk, normalizePhone } = require('./mpesa');
const mailer = require('./mailer');

const router = express.Router();

// ── Helpers ───────────────────────────────────────────────────────
const getSettings = () => Settings.findOne({ key: 'main' });

function makeRef() {
  const y  = new Date().getFullYear().toString().slice(-2);
  const r  = crypto.randomBytes(3).toString('hex').toUpperCase(); // 6 chars
  return `SC${y}${r}`;                                            // e.g. SC25A3F9
}

function maskPhone(p) {
  const s = String(p || '');
  return s.length >= 9 ? s.slice(0, 4) + '****' + s.slice(-3) : '****';
}

// Only expose what the customer needs to see. Never leak admin fields,
// internal ObjectIds, or another client's data.
function publicOrder(order) {
  return {
    ref:            order.ref,
    serviceName:    order.serviceName,
    price:          order.price,
    payMode:        order.payMode,
    paymentStatus:  order.paymentStatus,
    orderStatus:    order.orderStatus,
    amountPaid:     order.amountPaid ?? null,
    mpesaReceipt:   order.mpesaReceipt || null,
    adminNotes:     order.orderStatus === 'completed' ? (order.adminNotes || '') : '',
    createdAt:      order.createdAt,
    completedAt:    order.completedAt || null,
  };
}

// Resolve final pay mode: per-service overrides default; customer
// choice only wins if admin has enabled it in Settings.
function resolvePayMode(service, settings, customerChoice) {
  if (service.payMode === 'prepay' || service.payMode === 'postpay') {
    return service.payMode;
  }
  if (settings?.allowClientChoosePayMode && ['prepay', 'postpay'].includes(customerChoice)) {
    return customerChoice;
  }
  return settings?.defaultPayMode || 'postpay';
}

// ══════════════════════════════════════════════════════════════════
//  GET /api/services — public catalogue + business info
// ══════════════════════════════════════════════════════════════════
router.get('/services', async (_req, res, next) => {
  try {
    const [services, settings] = await Promise.all([
      Service.find({ active: true }).sort({ order: 1, name: 1 }).lean(),
      getSettings(),
    ]);

    res.json({
      services: services.map(s => ({
        id: s._id, name: s.name, category: s.category,
        description: s.description, price: s.price, payMode: s.payMode,
      })),
      business: {
        name:          settings?.businessName  || 'Solidarity Cyber',
        tagline:       settings?.tagline       || 'Instant Online Cyber Services',
        whatsapp:      settings?.whatsapp      || '',
        contactEmail:  settings?.contactEmail  || '',
        defaultPayMode: settings?.defaultPayMode || 'postpay',
        allowClientChoosePayMode: settings?.allowClientChoosePayMode !== false,
      },
    });
  } catch (err) { next(err); }
});

// ══════════════════════════════════════════════════════════════════
//  POST /api/orders — create an order (STK optional if prepay)
// ══════════════════════════════════════════════════════════════════
router.post('/orders', async (req, res, next) => {
  try {
    const {
      serviceId, name, email, phone,
      description, requirements,
      payMode: customerChoice,
    } = req.body || {};

    // ── Validation ────────────────────────────────────────────────
    if (!serviceId) return res.status(400).json({ error: 'Please choose a service.' });

    const cleanName = String(name || '').trim();
    if (!cleanName)                  return res.status(400).json({ error: 'Your full name is required.' });
    if (cleanName.length > 120)      return res.status(400).json({ error: 'Name is too long (max 120 chars).' });

    const cleanEmail = String(email || '').trim().toLowerCase();
    if (cleanEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }

    const cleanDesc = String(description || '').trim();
    if (!cleanDesc)                  return res.status(400).json({ error: 'Please describe what you need.' });
    if (cleanDesc.length > 5000)     return res.status(400).json({ error: 'Description is too long (max 5000 chars).' });

    const cleanReqs = String(requirements || '').trim();
    if (cleanReqs.length > 2000)     return res.status(400).json({ error: 'Requirements text is too long (max 2000 chars).' });

    let msisdn;
    try { msisdn = normalizePhone(phone); }
    catch (e) { return res.status(400).json({ error: e.message }); }

    // ── Load service + settings ──────────────────────────────────
    const service = await Service.findById(serviceId).lean();
    if (!service || !service.active) {
      return res.status(404).json({ error: 'That service is not available.' });
    }

    const settings = await getSettings();
    const payMode  = resolvePayMode(service, settings, customerChoice);

    // ── Create the order ─────────────────────────────────────────
    const order = await Order.create({
      ref: makeRef(),
      client: { name: cleanName, email: cleanEmail, phone: msisdn },
      serviceId:   service._id,
      serviceName: service.name,
      price:       service.price,
      description: cleanDesc,
      requirements: cleanReqs,
      payMode,
      history: [{ action: 'created', note: `Pay mode: ${payMode}` }],
    });

    // Fire-and-forget emails. Failures are logged, not surfaced.
    mailer.sendNewOrderToAdmin(order, settings).catch(() => {});
    mailer.sendClientReceived(order, settings).catch(() => {});

    // ── STK push, only for prepay ────────────────────────────────
    let stk = null;
    if (payMode === 'prepay') {
      try {
        const push = await stkPush({
          phone:      msisdn,
          amount:     service.price,
          accountRef: order.ref,
          description: service.name.slice(0, 60),
        });

        order.checkoutRequestId = push.checkoutRequestId;
        order.merchantRequestId = push.merchantRequestId;
        order.history.push({ action: 'stk_sent', note: `CRQ ${push.checkoutRequestId}` });
        await order.save();

        stk = {
          checkoutRequestId: push.checkoutRequestId,
          customerMessage:   push.customerMessage,
        };
      } catch (err) {
        // STK failed but order exists — customer can retry via /pay.
        order.history.push({ action: 'stk_failed', note: String(err.message || '').slice(0, 200) });
        await order.save();
        console.error(`[ORDER ${order.ref}] STK push failed: ${err.message}`);
      }
    }

    console.log(`[ORDER] ${order.ref} created  service="${service.name}"  price=${service.price}  payMode=${payMode}  phone=${maskPhone(msisdn)}`);

    res.json({
      ok:      true,
      ref:     order.ref,
      price:   order.price,
      payMode: order.payMode,
      stk,
      message: payMode === 'prepay'
        ? (stk
            ? 'STK push sent. Enter your M-Pesa PIN to complete payment.'
            : 'Order created. Click "Pay Now" to trigger the M-Pesa prompt.')
        : 'Order received. We will contact you shortly.',
    });
  } catch (err) { next(err); }
});

// ══════════════════════════════════════════════════════════════════
//  POST /api/orders/:ref/pay — trigger or retry STK for an order
// ══════════════════════════════════════════════════════════════════
router.post('/orders/:ref/pay', async (req, res, next) => {
  try {
    const order = await Order.findOne({ ref: String(req.params.ref).toUpperCase() });
    if (!order)                          return res.status(404).json({ error: 'Order not found.' });
    if (order.paymentStatus === 'paid')  return res.status(400).json({ error: 'This order is already paid.' });
    if (order.orderStatus === 'cancelled') return res.status(400).json({ error: 'This order has been cancelled.' });
    if (order.orderStatus === 'completed' && order.paymentStatus !== 'paid') {
      // Edge case: admin marked complete but payment never landed.
      // Still allow — admin may have settled offline.
    }

    // Cooldown: don't allow retries within 30s of a previous STK attempt.
    const lastAttempt = [...order.history].reverse().find(h =>
      h.action === 'stk_sent' || h.action === 'stk_retry');
    if (lastAttempt && Date.now() - new Date(lastAttempt.at).getTime() < 30_000) {
      return res.status(429).json({ error: 'Please wait a moment before requesting another M-Pesa prompt.' });
    }

    const push = await stkPush({
      phone:      order.client.phone,
      amount:     order.price,
      accountRef: order.ref,
      description: order.serviceName.slice(0, 60),
    });

    order.checkoutRequestId = push.checkoutRequestId;
    order.merchantRequestId = push.merchantRequestId;
    order.paymentStatus     = 'pending';
    order.history.push({ action: 'stk_retry' });
    await order.save();

    console.log(`[ORDER] ${order.ref} STK retry → CRQ ${push.checkoutRequestId}`);

    res.json({
      ok:      true,
      checkoutRequestId: push.checkoutRequestId,
      customerMessage:   push.customerMessage,
    });
  } catch (err) {
    // Surface validation errors from stkPush as 400s
    if (/Amount|phone/i.test(err.message || '')) {
      return res.status(400).json({ error: err.message });
    }
    next(err);
  }
});

// ══════════════════════════════════════════════════════════════════
//  GET /api/orders/:ref — status polling + STK query fallback
// ══════════════════════════════════════════════════════════════════
router.get('/orders/:ref', async (req, res, next) => {
  try {
    const order = await Order.findOne({ ref: String(req.params.ref).toUpperCase() });
    if (!order) return res.status(404).json({ error: 'Order not found.' });

    // ── STK query fallback ──────────────────────────────────────
    // If the customer is polling and we're still pending, ask
    // Safaricom directly. Capped so a stuck order can't loop forever.
    if (
      order.paymentStatus === 'pending' &&
      order.checkoutRequestId &&
      order.payMode === 'prepay'
    ) {
      const stkSentAt = order.history.find(h => h.action === 'stk_sent' || h.action === 'stk_retry');
      const age = stkSentAt ? Date.now() - new Date(stkSentAt.at).getTime() : Infinity;

      const queryCount = order.history.filter(h => h.action === 'stk_query').length;
      const lastQuery  = order.history.filter(h => h.action === 'stk_query').pop();
      const sinceQuery = lastQuery ? Date.now() - new Date(lastQuery.at).getTime() : Infinity;

      // Only query after 8s, at most once per 10s, max 8 attempts.
      if (age > 8_000 && sinceQuery > 10_000 && queryCount < 8) {
        try {
          const q = await queryStk(order.checkoutRequestId);
          order.history.push({ action: 'stk_query', note: `${q.status}:${q.resultCode}` });

          if (q.status === 'success') {
            const wasUnpaid = order.paymentStatus !== 'paid';
            order.paymentStatus = 'paid';
            order.amountPaid = order.price;
            order.history.push({ action: 'paid', note: 'Confirmed via STK query' });
            await order.save();
            if (wasUnpaid) {
              const s = await getSettings();
              mailer.sendClientPaid(order, s).catch(() => {});
            }
          } else if (q.status === 'failed') {
            order.paymentStatus = 'failed';
            order.history.push({ action: 'payment_failed', note: q.message || '' });
            await order.save();
          } else {
            await order.save(); // just record the query attempt
          }
        } catch (err) {
          console.error(`[ORDER ${order.ref}] STK query failed: ${err.message}`);
          order.history.push({ action: 'stk_query_error', note: String(err.message).slice(0, 200) });
          await order.save();
        }
      }
    }

    res.json(publicOrder(order));
  } catch (err) { next(err); }
});

// ══════════════════════════════════════════════════════════════════
//  POST /api/mpesa/callback — Safaricom result callback
// ══════════════════════════════════════════════════════════════════
// IMPORTANT: always reply 200 immediately. Safaricom retries on any
// non-2xx, which causes duplicate callbacks. Process after the ACK.
router.post('/mpesa/callback', (req, res) => {
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });

  // ── Async processing below ───────────────────────────────────
  (async () => {
    try {
      const cb = req.body?.Body?.stkCallback;
      if (!cb) {
        console.warn('[CB] Body.stkCallback missing — ignored');
        return;
      }

      const crq = cb.CheckoutRequestID;
      const order = await Order.findOne({ checkoutRequestId: crq });

      if (!order) {
        console.warn(`[CB] Unknown CheckoutRequestID ${crq} — ignoring (server restart or wrong env)`);
        return;
      }

      const items = cb.CallbackMetadata?.Item || [];
      const get   = name => items.find(i => i.Name === name)?.Value;

      const resultCode = Number(cb.ResultCode);
      const resultDesc = cb.ResultDesc || '';

      // ── Success path ─────────────────────────────────────────
      if (resultCode === 0) {
        // Guard against replay: if already paid, only backfill receipt.
        if (order.paymentStatus === 'paid') {
          if (!order.mpesaReceipt && get('MpesaReceiptNumber')) {
            order.mpesaReceipt = get('MpesaReceiptNumber');
            await order.save();
          }
          return;
        }

        // Verify amount matches — protects against a mismatched callback
        // arriving on the wrong order (shouldn't happen, but cheap to check).
        const cbAmount = Number(get('Amount'));
        if (Number.isFinite(cbAmount) && cbAmount !== order.price) {
          console.error(`[CB] ${order.ref}: amount mismatch expected=${order.price} got=${cbAmount}`);
          order.history.push({ action: 'callback_rejected', note: `Amount mismatch: ${cbAmount}` });
          await order.save();
          return;
        }

        order.paymentStatus = 'paid';
        order.mpesaReceipt  = get('MpesaReceiptNumber') || order.mpesaReceipt;
        order.amountPaid    = cbAmount || order.price;
        order.history.push({ action: 'paid', note: `Receipt ${order.mpesaReceipt}` });
        await order.save();

        console.log(`[CB] ✓ ${order.ref} PAID  KES ${order.amountPaid}  receipt=${order.mpesaReceipt}`);

        const s = await getSettings();
        mailer.sendClientPaid(order, s).catch(() => {});
        return;
      }

      // ── Failure path ─────────────────────────────────────────
      // Never override an already-paid order with a late failure callback.
      if (order.paymentStatus === 'paid') return;

      order.paymentStatus = 'failed';
      order.history.push({ action: 'payment_failed', note: `${resultCode}: ${resultDesc}` });
      await order.save();

      console.log(`[CB] ✗ ${order.ref} FAILED  code=${resultCode} "${resultDesc}"`);
    } catch (err) {
      console.error('[CB] processing error:', err.message);
    }
  })();
});

module.exports = router;
