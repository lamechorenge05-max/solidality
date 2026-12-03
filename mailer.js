// ══════════════════════════════════════════════════════════════════
//  SOLIDARITY CYBER — mailer.js
//  Brevo transactional email + template rendering + EmailLog.
//  Routes call the four helpers; helpers never throw.
// ══════════════════════════════════════════════════════════════════
const { EmailLog } = require('./db');

const BREVO_API = 'https://api.brevo.com/v3/smtp/email';
const REQUEST_TIMEOUT_MS = 15_000;

// ── Template rendering ────────────────────────────────────────────
// Simple {{token}} substitution. No logic, no partials — that's
// intentional. Admin-editable templates should stay safe to edit.
function fillTemplate(tpl, vars) {
  return String(tpl || '').replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => {
    const v = vars[k];
    return v === undefined || v === null ? '' : String(v);
  });
}

// Strip HTML for the plain-text fallback of each email.
function toText(html) {
  return String(html)
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h\d|li|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ── HTML wrapper ──────────────────────────────────────────────────
// Every outgoing email gets the same branded shell. The body
// is injected in the middle; templates only supply the body.
function wrapHtml(bodyHtml, settings) {
  const biz     = settings?.businessName || 'Solidarity Cyber';
  const tagline = settings?.tagline || 'Instant Online Cyber Services';
  const wa      = settings?.whatsapp || '';
  const email   = settings?.contactEmail || '';

  return `<!DOCTYPE html>
<html><body style="margin:0;padding:0;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <div style="max-width:600px;margin:0 auto;padding:24px 16px;">
    <div style="background:linear-gradient(135deg,#0f172a,#1e293b);color:#fff;padding:22px 24px;border-radius:14px 14px 0 0;">
      <h1 style="margin:0;font-size:22px;letter-spacing:.3px;">${biz}</h1>
      <p style="margin:4px 0 0;opacity:.7;font-size:13px;">${tagline}</p>
    </div>
    <div style="background:#fff;padding:26px 24px;border-radius:0 0 14px 14px;color:#0f172a;line-height:1.65;font-size:15px;">
      ${bodyHtml}
    </div>
    <p style="text-align:center;font-size:12px;color:#64748b;margin-top:20px;line-height:1.7;">
      ${biz}${wa ? `<br>WhatsApp: ${wa}` : ''}${email ? `<br>${email}` : ''}
    </p>
  </div>
</body></html>`;
}

// ── Core send ─────────────────────────────────────────────────────
// Returns the EmailLog document (sent or failed) so callers can
// inspect it, but never throws — email must not break payments.
async function sendEmail({ to, subject, html, type, orderId, settings }) {
  if (!to) {
    return EmailLog.create({
      to: '(none)', subject: subject || '(no subject)', type, orderId,
      status: 'failed', error: 'No recipient address',
    });
  }

  const apiKey = process.env.BREVO_API_KEY;
  if (!apiKey) {
    console.warn(`[MAIL] ✗ "${subject}" → ${to}  (BREVO_API_KEY missing)`);
    return EmailLog.create({
      to, subject, type, orderId,
      status: 'failed', error: 'BREVO_API_KEY missing',
    });
  }

  // Sender resolution: admin dashboard overrides env.
  const senderEmail = settings?.brevoSenderEmail || process.env.BREVO_SENDER_EMAIL;
  const senderName  = settings?.brevoSenderName  || process.env.BREVO_SENDER_NAME || 'Solidarity Cyber';

  if (!senderEmail) {
    console.warn(`[MAIL] ✗ "${subject}" → ${to}  (no sender email)`);
    return EmailLog.create({
      to, subject, type, orderId,
      status: 'failed', error: 'Sender email not configured',
    });
  }

  const fullHtml = wrapHtml(html, settings);

  try {
    const res = await fetch(BREVO_API, {
      method: 'POST',
      headers: {
        'api-key':      apiKey,
        'Content-Type': 'application/json',
        'Accept':       'application/json',
      },
      body: JSON.stringify({
        sender:      { name: senderName, email: senderEmail },
        to:          [{ email: to }],
        subject,
        htmlContent: fullHtml,
        textContent: toText(html),
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    const bodyText = await res.text();

    if (!res.ok) {
      // Brevo returns helpful JSON — surface the message, not the whole blob.
      let msg = bodyText;
      try {
        const j = JSON.parse(bodyText);
        msg = j.message || j.error || bodyText;
      } catch { /* keep raw */ }
      throw new Error(`Brevo ${res.status}: ${msg}`);
    }

    console.log(`[MAIL] ✓ "${subject}" → ${to}  (${type || 'generic'})`);
    return EmailLog.create({ to, subject, type, orderId, status: 'sent' });
  } catch (err) {
    const isTimeout = err.name === 'TimeoutError' || /aborted/i.test(err.message || '');
    const msg = isTimeout ? 'Brevo request timed out' : err.message;
    console.error(`[MAIL] ✗ "${subject}" → ${to}  ${msg}`);
    return EmailLog.create({
      to, subject, type, orderId,
      status: 'failed', error: String(msg).slice(0, 500),
    });
  }
}

// ══════════════════════════════════════════════════════════════════
//  Event helpers — one per notification type.
//
//  Every helper:
//    • Pulls subject/body from Settings (admin-editable)
//    • Fills {{tokens}} with values from the order
//    • Sends, logs, returns
//    • Never throws
// ══════════════════════════════════════════════════════════════════

// Tokens shared by every order-related template.
function orderVars(order) {
  return {
    ref:          order.ref,
    service:      order.serviceName,
    price:        order.price,
    payMode:      order.payMode,
    paymentStatus:order.paymentStatus,
    orderStatus:  order.orderStatus,
    client_name:  order.client?.name  || '',
    client_email: order.client?.email || '',
    client_phone: order.client?.phone || '',
    description:  order.description  || '',
    requirements: order.requirements || '',
    receipt:      order.mpesaReceipt || '—',
    adminNotes:   order.adminNotes   || '',
  };
}

// ── New order → admin ─────────────────────────────────────────────
async function sendNewOrderToAdmin(order, settings) {
  const recipients = (settings?.adminEmails || []).filter(Boolean);
  if (!recipients.length) {
    console.warn('[MAIL] ⚠ No adminEmails configured — new-order email skipped.');
    return [];
  }

  const vars    = orderVars(order);
  const subject = fillTemplate(settings.emailNewOrderSubject, vars);
  const body    = fillTemplate(settings.emailNewOrderBody,    vars);

  const results = [];
  for (const to of recipients) {
    results.push(await sendEmail({
      to, subject, html: body, type: 'admin_new_order',
      orderId: order._id, settings,
    }));
  }
  return results;
}

// ── Order received → client ───────────────────────────────────────
async function sendClientReceived(order, settings) {
  const to = order.client?.email;
  if (!to) return null;

  const vars = orderVars(order);
  return sendEmail({
    to,
    subject: fillTemplate(settings.emailClientReceivedSubject, vars),
    html:    fillTemplate(settings.emailClientReceivedBody,    vars),
    type:    'client_received',
    orderId: order._id,
    settings,
  });
}

// ── Payment confirmed → client ────────────────────────────────────
async function sendClientPaid(order, settings) {
  const to = order.client?.email;
  if (!to) return null;

  const vars = orderVars(order);
  return sendEmail({
    to,
    subject: fillTemplate(settings.emailClientPaidSubject, vars),
    html:    fillTemplate(settings.emailClientPaidBody,    vars),
    type:    'client_paid',
    orderId: order._id,
    settings,
  });
}

// ── Order completed → client ──────────────────────────────────────
async function sendClientCompleted(order, settings) {
  const to = order.client?.email;
  if (!to) return null;

  const vars = orderVars(order);
  return sendEmail({
    to,
    subject: fillTemplate(settings.emailClientCompletedSubject, vars),
    html:    fillTemplate(settings.emailClientCompletedBody,    vars),
    type:    'client_completed',
    orderId: order._id,
    settings,
  });
}

// ── Custom email (admin dashboard → arbitrary recipient) ──────────
// Same wrapper, but subject + body come straight from the admin's
// textarea. Optionally linked to an order for the log panel.
async function sendCustom({ to, subject, body, orderId, settings }) {
  return sendEmail({
    to,
    subject: String(subject || '(no subject)').slice(0, 200),
    html:    body || '',
    type:    'custom',
    orderId,
    settings,
  });
}

module.exports = {
  fillTemplate,
  wrapHtml,
  sendEmail,
  sendNewOrderToAdmin,
  sendClientReceived,
  sendClientPaid,
  sendClientCompleted,
  sendCustom,
};
