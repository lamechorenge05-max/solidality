// ══════════════════════════════════════════════════════════════════
//  SOLIDARITY CYBER — mpesa.js
//  Daraja API primitives: token cache, STK Push, STK Query.
//  No Express, no Mongo — pure functions the routes compose.
// ══════════════════════════════════════════════════════════════════

const BASE = (process.env.MPESA_ENV || 'sandbox') === 'production'
  ? 'https://api.safaricom.co.ke'
  : 'https://sandbox.safaricom.co.ke';

const {
  MPESA_CONSUMER_KEY,
  MPESA_CONSUMER_SECRET,
  MPESA_SHORTCODE,
  MPESA_PARTY_B,
  MPESA_PASSKEY,
  MPESA_CALLBACK_URL,
  MPESA_TRANSACTION_TYPE = 'CustomerPayBillOnline',
} = process.env;

// The value sent as PartyB in STK requests.
// PayBill  → PartyB must equal BusinessShortCode.
// Till     → PartyB is the till number (may differ from shortcode).
const PARTY_B = MPESA_PARTY_B || MPESA_SHORTCODE;

// Loud warning if the admin picked a mode that doesn't match their config.
if (MPESA_TRANSACTION_TYPE === 'CustomerBuyGoodsOnline' && !MPESA_PARTY_B) {
  console.warn('⚠️  CustomerBuyGoodsOnline selected but MPESA_PARTY_B is empty. PartyB will fall back to shortcode.');
}
if (MPESA_TRANSACTION_TYPE === 'CustomerPayBillOnline' && MPESA_PARTY_B && MPESA_PARTY_B !== MPESA_SHORTCODE) {
  console.warn('⚠️  PayBill mode: MPESA_PARTY_B differs from MPESA_SHORTCODE — ignoring MPESA_PARTY_B.');
}

// ── Token cache ───────────────────────────────────────────────────
// Daraja tokens last ~1h. Cached in-process; refreshed 60s before expiry.
// Cuts OAuth calls from every request to roughly once per hour.
let tokenCache = { token: null, expiresAt: 0 };

async function getToken() {
  if (tokenCache.token && Date.now() < tokenCache.expiresAt - 60_000) {
    return tokenCache.token;
  }

  const creds = Buffer.from(`${MPESA_CONSUMER_KEY}:${MPESA_CONSUMER_SECRET}`).toString('base64');
  const res = await fetch(`${BASE}/oauth/v1/generate?grant_type=client_credentials`, {
    headers: { Authorization: `Basic ${creds}` },
  });
  const text = await res.text();

  if (!res.ok) throw new Error(`Daraja OAuth ${res.status}: ${text}`);

  let data;
  try { data = JSON.parse(text); }
  catch { throw new Error(`Daraja OAuth returned non-JSON: ${text}`); }

  if (!data.access_token) throw new Error(`Daraja OAuth returned no token: ${text}`);

  tokenCache = {
    token: data.access_token,
    expiresAt: Date.now() + Number(data.expires_in || 3599) * 1000,
  };
  return tokenCache.token;
}

// ── Timestamp ─────────────────────────────────────────────────────
// Daraja requires YYYYMMDDHHmmss in the SHORTCODE's local timezone (EAT).
// Using server UTC would produce wrong times on Render. We force +3h.
function timestamp() {
  const now = new Date();
  const eat = new Date(now.getTime() + 3 * 60 * 60 * 1000); // UTC → EAT
  const p = n => String(n).padStart(2, '0');
  return (
    eat.getUTCFullYear() +
    p(eat.getUTCMonth() + 1) +
    p(eat.getUTCDate()) +
    p(eat.getUTCHours()) +
    p(eat.getUTCMinutes()) +
    p(eat.getUTCSeconds())
  );
}

// ── Phone normaliser ──────────────────────────────────────────────
// Accepts:  07XXXXXXXX  01XXXXXXXX  +2547XXXXXXXX  2547XXXXXXXX  7XXXXXXXX
// Returns:  2547XXXXXXXX
function normalizePhone(input) {
  let p = String(input || '').replace(/[^\d+]/g, '');
  if (p.startsWith('+')) p = p.slice(1);
  if (p.startsWith('0')) p = '254' + p.slice(1);
  if (/^(7|1)\d{8}$/.test(p)) p = '254' + p;
  if (!/^254(7|1)\d{8}$/.test(p)) {
    throw new Error('Invalid phone number. Use 07XXXXXXXX, 01XXXXXXXX, or 254XXXXXXXXX');
  }
  return p;
}

// Mask for logs — 2547****678
function maskPhone(p) {
  const s = String(p);
  return s.length >= 9 ? s.slice(0, 4) + '****' + s.slice(-3) : '****';
}

// ── STK Push ──────────────────────────────────────────────────────
/**
 * Fire an STK push to a customer.
 *
 * @param {object} opts
 * @param {string} opts.phone        Any format accepted by normalizePhone
 * @param {number} opts.amount       Whole KES 1–250,000
 * @param {string} opts.accountRef   ≤12 chars, appears on the user's phone
 * @param {string} [opts.description] ≤100 chars
 * @returns {Promise<{
 *   checkoutRequestId: string,
 *   merchantRequestId: string,
 *   customerMessage:   string,
 *   msisdn:            string,
 *   amount:            number,
 * }>}
 */
async function stkPush({ phone, amount, accountRef, description }) {
  const msisdn = normalizePhone(phone);

  const amt = Number(amount);
  if (!Number.isInteger(amt) || amt < 1) {
    throw new Error('Amount must be a whole number of at least KES 1');
  }
  if (amt > 250_000) {
    throw new Error('Amount cannot exceed KES 250,000');
  }

  const ts = timestamp();
  const password = Buffer.from(`${MPESA_SHORTCODE}${MPESA_PASSKEY}${ts}`).toString('base64');
  const token = await getToken();

  const body = {
    BusinessShortCode: MPESA_SHORTCODE,
    Password:          password,
    Timestamp:         ts,
    TransactionType:   MPESA_TRANSACTION_TYPE,
    Amount:            amt,
    PartyA:            msisdn,
    PartyB:            PARTY_B,
    PhoneNumber:       msisdn,
    CallBackURL:       MPESA_CALLBACK_URL,
    AccountReference:  String(accountRef || 'ORDER').slice(0, 12),
    TransactionDesc:   String(description || 'Payment').slice(0, 100),
  };

  console.log(`[STK] → ${maskPhone(msisdn)} KES ${amt} ref=${body.AccountReference} type=${MPESA_TRANSACTION_TYPE}`);

  const res = await fetch(`${BASE}/mpesa/stkpush/v1/processrequest`, {
    method:  'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body:    JSON.stringify(body),
  });

  const text = await res.text();
  let data;
  try { data = JSON.parse(text); }
  catch { data = { raw: text }; }

  if (!res.ok || String(data.ResponseCode) !== '0') {
    const msg = data.errorMessage || data.ResponseDescription || data.raw || `STK push failed (${res.status})`;
    console.error(`[STK] ✗ ${msg}`);
    throw new Error(msg);
  }

  console.log(`[STK] ✓ CRQ=${data.CheckoutRequestID}`);

  return {
    checkoutRequestId: data.CheckoutRequestID,
    merchantRequestId: data.MerchantRequestID,
    customerMessage:   data.CustomerMessage || 'Check your phone and enter your M-Pesa PIN.',
    msisdn,
    amount:            amt,
  };
}

// ── STK Query (fallback when the callback is lost) ────────────────
/**
 * Query the current status of an STK push.
 * Called by GET /api/orders/:ref when the payment is still pending,
 * so a missed callback doesn't leave an order stuck forever.
 *
 * @param {string} checkoutRequestId
 * @returns {Promise<{
 *   status:     'pending' | 'success' | 'failed',
 *   resultCode: string,
 *   message?:   string,
 *   receipt?:   string|null,
 * }>}
 */
async function queryStk(checkoutRequestId) {
  const ts = timestamp();
  const password = Buffer.from(`${MPESA_SHORTCODE}${MPESA_PASSKEY}${ts}`).toString('base64');
  const token = await getToken();

  const res = await fetch(`${BASE}/mpesa/stkpushquery/v1/query`, {
    method:  'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      BusinessShortCode: MPESA_SHORTCODE,
      Password:          password,
      Timestamp:         ts,
      CheckoutRequestID: checkoutRequestId,
    }),
  });

  const text = await res.text();
  let data;
  try { data = JSON.parse(text); }
  catch { data = { raw: text }; }

  const code = String(data.ResultCode ?? data.errorCode ?? '');

  // 4999 / 500.001.1001 = "processing, not finished yet" — not an error.
  if (code === '4999' || code === '500.001.1001') {
    return { status: 'pending', resultCode: code, message: 'Still processing' };
  }

  if (code === '0') {
    return {
      status:     'success',
      resultCode: code,
      message:    'Payment successful (confirmed via STK query)',
      receipt:    null, // STK Query doesn't return the M-Pesa receipt number
    };
  }

  return {
    status:     'failed',
    resultCode: code || String(res.status),
    message:    data.ResultDesc || data.errorMessage || data.ResponseDescription || 'Payment failed',
  };
}

module.exports = { stkPush, queryStk, normalizePhone };
