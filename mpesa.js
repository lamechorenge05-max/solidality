// ══════════════════════════════════════════════════════════════════
//  SOLIDARITY CYBER — mpesa.js
//  Daraja client with normalized env, safe timestamp, token cache.
// ══════════════════════════════════════════════════════════════════

// ── Environment (normalized) ──────────────────────────────────────
// Trim + lowercase MPESA_ENV so "Production", "production ", and
// "PRODUCTION" all select the same endpoint. Any other value falls
// back to sandbox — never to production by accident.
const MPESA_ENV = String(process.env.MPESA_ENV || 'sandbox').trim().toLowerCase();

const BASE = MPESA_ENV === 'production'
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

const PARTY_B = MPESA_PARTY_B || MPESA_SHORTCODE;

// ══════════════════════════════════════════════════════════════════
//  TIME MODULE
// ══════════════════════════════════════════════════════════════════

/**
 * Current Africa/Nairobi time as "YYYYMMDDHHmmss".
 *
 * Uses Intl.DateTimeFormat with an explicit timeZone so the result
 * does not depend on the server's TZ setting. hourCycle:'h23' fixes
 * a Node gotcha where hour12:false produces "24" for midnight —
 * Daraja rejects "24".
 */
function nairobiTimestamp(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Nairobi',
    year:   'numeric',
    month:  '2-digit',
    day:    '2-digit',
    hour:   '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date).reduce((acc, p) => {
    if (p.type !== 'literal') acc[p.type] = p.value;
    return acc;
  }, {});

  return (
    parts.year + parts.month + parts.day +
    parts.hour + parts.minute + parts.second
  );
}

/**
 * Parse "YYYYMMDDHHmmss" as Nairobi-local time. Used only for the
 * sanity check — a Date whose UTC millis are the actual instant.
 */
function parseNairobiTimestamp(ts) {
  const s = String(ts);
  if (!/^\d{14}$/.test(s)) return null;
  const y  = Number(s.slice(0, 4));
  const mo = Number(s.slice(4, 6)) - 1;
  const d  = Number(s.slice(6, 8));
  const h  = Number(s.slice(8, 10));
  const mi = Number(s.slice(10, 12));
  const se = Number(s.slice(12, 14));
  return new Date(Date.UTC(y, mo, d, h - 3, mi, se)); // EAT = UTC+3
}

/**
 * Reject timestamps that are more than 5 minutes from server time.
 * Daraja rejects anything outside a ~5min window with 500.001.1001.
 */
function assertTimestampIsCurrent(ts) {
  const parsed = parseNairobiTimestamp(ts);
  if (!parsed) {
    throw new Error(`Invalid timestamp format: "${ts}" (expected YYYYMMDDHHmmss)`);
  }
  const skewMs = Math.abs(Date.now() - parsed.getTime());
  if (skewMs > 5 * 60 * 1000) {
    throw new Error(
      `Timestamp ${ts} is ${Math.round(skewMs / 1000)}s from server time — ` +
      `server clock is likely wrong. Fix the clock before retrying.`
    );
  }
}

// ══════════════════════════════════════════════════════════════════
//  STARTUP DIAGNOSTICS
// ══════════════════════════════════════════════════════════════════

function logStartupDiagnostics() {
  const now    = new Date();
  const eatStr = nairobiTimestamp(now);
  const parsed = parseNairobiTimestamp(eatStr);
  const drift  = parsed ? Math.abs(now.getTime() - parsed.getTime()) : Infinity;

  console.log('═══════════════════════════════════════════════════════════');
  console.log('[MPESA] Configuration:');
  console.log(`[MPESA]   Environment:       ${MPESA_ENV}`);
  console.log(`[MPESA]   Base URL:          ${BASE}`);
  console.log(`[MPESA]   Shortcode:         ${MPESA_SHORTCODE}`);
  console.log(`[MPESA]   Party B:           ${PARTY_B}${MPESA_PARTY_B ? '' : ' (fallback)'}`);
  console.log(`[MPESA]   Transaction type:  ${MPESA_TRANSACTION_TYPE}`);
  console.log(`[MPESA]   Callback URL:      ${MPESA_CALLBACK_URL}`);
  console.log(`[MPESA]   Passkey length:    ${MPESA_PASSKEY ? MPESA_PASSKEY.length : 0} chars`);
  console.log('───────────────────────────────────────────────────────────');
  console.log('[TIME] Diagnostic:');
  console.log(`[TIME]   Server UTC:       ${now.toISOString()}`);
  console.log(`[TIME]   Nairobi (EAT):    ${eatStr}`);
  console.log(`[TIME]   Server TZ:        ${Intl.DateTimeFormat().resolvedOptions().timeZone}`);
  console.log(`[TIME]   Clock drift:      ${drift === Infinity ? 'PARSE FAILED' : drift + 'ms'}`);
  console.log('═══════════════════════════════════════════════════════════');

  if (!parsed) {
    console.error('❌ [TIME] Generated timestamp is not parseable — Intl may be broken.');
  } else if (drift > 120_000) {
    console.error('❌ [TIME] Server clock is >2 min off from computed EAT.');
    console.error('   Daraja will reject every request with 500.001.1001.');
    console.error('   Restart the service (Render → Clear cache & redeploy).');
  } else {
    console.log('✅ [TIME] Clock is correct.');
  }

  if (MPESA_ENV === 'production' && MPESA_TRANSACTION_TYPE === 'CustomerPayBillOnline' &&
      MPESA_PARTY_B && MPESA_PARTY_B !== MPESA_SHORTCODE) {
    console.warn('⚠️  PayBill: MPESA_PARTY_B differs from MPESA_SHORTCODE — PartyB will be ignored.');
  }
  if (MPESA_TRANSACTION_TYPE === 'CustomerBuyGoodsOnline' && !MPESA_PARTY_B) {
    console.error('❌ FATAL: CustomerBuyGoodsOnline requires MPESA_PARTY_B (till number).');
    process.exit(1);
  }
  if (MPESA_TRANSACTION_TYPE === 'CustomerBuyGoodsOnline' && MPESA_PARTY_B === MPESA_SHORTCODE) {
    console.warn('⚠️  Buy Goods: store number and till number are equal — double-check both.');
  }
  if (MPESA_ENV === 'sandbox' && MPESA_TRANSACTION_TYPE === 'CustomerBuyGoodsOnline') {
    console.warn('⚠️  Sandbox + Buy Goods is unreliable — Safaricom only tests PayBill (174379) in sandbox.');
  }
}

logStartupDiagnostics();

// ══════════════════════════════════════════════════════════════════
//  TOKEN CACHE
// ══════════════════════════════════════════════════════════════════

let tokenCache = { token: null, expiresAt: 0 };

async function getToken() {
  if (tokenCache.token && Date.now() < tokenCache.expiresAt - 60_000) {
    return tokenCache.token;
  }

  const creds = Buffer.from(`${MPESA_CONSUMER_KEY}:${MPESA_CONSUMER_SECRET}`).toString('base64');
  const res = await fetch(`${BASE}/oauth/v1/generate?grant_type=client_credentials`, {
    headers: { Authorization: `Basic ${creds}` },
    signal: AbortSignal.timeout(20_000),
  });

  const text = await res.text();
  if (!res.ok) throw new Error(`Daraja OAuth HTTP ${res.status}: ${text.slice(0, 200)}`);

  let data;
  try { data = JSON.parse(text); }
  catch { throw new Error(`Daraja OAuth returned non-JSON: ${text.slice(0, 200)}`); }

  if (!data.access_token) throw new Error(`No access_token: ${text.slice(0, 200)}`);

  tokenCache = {
    token: data.access_token,
    expiresAt: Date.now() + Number(data.expires_in || 3599) * 1000,
  };
  return data.access_token;
}

// ══════════════════════════════════════════════════════════════════
//  PHONE NORMALISER
// ══════════════════════════════════════════════════════════════════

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

// ══════════════════════════════════════════════════════════════════
//  STK PUSH
// ══════════════════════════════════════════════════════════════════

async function stkPush({ phone, amount, accountRef, description }) {
  const msisdn = normalizePhone(phone);

  const amt = Number(amount);
  if (!Number.isInteger(amt) || amt < 1) {
    throw new Error('Amount must be a whole number of at least KES 1');
  }
  if (amt > 250_000) {
    throw new Error('Amount cannot exceed KES 250,000');
  }

  // ── Token FIRST — a slow OAuth call must not stale the timestamp ─
  const token = await getToken();

  // ── Timestamp generated immediately before the request ─────────
  // (Same timestamp goes into both the password and the body.)
  const ts = nairobiTimestamp();
  assertTimestampIsCurrent(ts);

  const password = Buffer.from(`${MPESA_SHORTCODE}${MPESA_PASSKEY}${ts}`).toString('base64');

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

  // ── Log request with full time context ─────────────────────────
  console.log('───────────────────────────────────────────────────────────');
  console.log('[STK] Sending request:');
  console.log(`[STK]   Now (UTC):        ${new Date().toISOString()}`);
  console.log(`[STK]   Now (Nairobi):    ${ts}`);
  console.log(`[STK]   Shortcode:        ${MPESA_SHORTCODE}`);
  console.log(`[STK]   PartyB:           ${PARTY_B}`);
  console.log(`[STK]   Type:             ${MPESA_TRANSACTION_TYPE}`);
  console.log(`[STK]   Amount:           KES ${amt}`);
  console.log(`[STK]   Phone:            ${msisdn}`);
  console.log(`[STK]   Password raw:     ${MPESA_SHORTCODE} + [${MPESA_PASSKEY?.length || 0}-char passkey] + ${ts}`);
  console.log(`[STK]   Body:             ${JSON.stringify({ ...body, Password: '[REDACTED]' })}`);

  let res;
  try {
    res = await fetch(`${BASE}/mpesa/stkpush/v1/processrequest`, {
      method:  'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body:    JSON.stringify(body),
      signal:  AbortSignal.timeout(30_000),
    });
  } catch (err) {
    console.error(`[STK] ✗ Fetch error: ${err.message}`);
    throw new Error(`STK push network error: ${err.message}`);
  }

  const text = await res.text();
  console.log(`[STK] HTTP ${res.status} — response: ${text.slice(0, 400)}`);

  let data;
  try { data = JSON.parse(text); }
  catch { throw new Error(`Daraja returned non-JSON (HTTP ${res.status}).`); }

  if (!res.ok || String(data.ResponseCode) !== '0') {
    const code = data.errorCode || data.ResponseCode || `HTTP ${res.status}`;
    const msg  = data.errorMessage || data.ResponseDescription || '(no message)';

    console.error(`[STK] ✗ Rejected — code=${code} msg=${msg} requestId=${data.requestId || '?'}`);

    if (code === '500.001.1001') {
      console.error('[STK] 500.001.1001 — check in this order:');
      console.error('[STK]   1. [TIME] log at startup — was clock drift >2min?');
      console.error('[STK]   2. Passkey matches MPESA_SHORTCODE in M-Pesa Org portal?');
      console.error('[STK]   3. Buy Goods: BusinessShortCode=store, PartyB=till?');
      console.error('[STK]   4. Subscriber has an open prompt → wait 2 min.');
    }
    throw new Error(`${code}: ${msg}`);
  }

  console.log(`[STK] ✓ CRQ=${data.CheckoutRequestID}`);
  console.log('───────────────────────────────────────────────────────────');

  return {
    checkoutRequestId: data.CheckoutRequestID,
    merchantRequestId: data.MerchantRequestID,
    customerMessage:   data.CustomerMessage || 'Check your phone and enter your M-Pesa PIN.',
    msisdn,
    amount:            amt,
  };
}

// ══════════════════════════════════════════════════════════════════
//  STK QUERY
// ══════════════════════════════════════════════════════════════════

async function queryStk(checkoutRequestId) {
  // Same ordering rule: token first, then timestamp, then request.
  const token = await getToken();
  const ts = nairobiTimestamp();
  assertTimestampIsCurrent(ts);
  const password = Buffer.from(`${MPESA_SHORTCODE}${MPESA_PASSKEY}${ts}`).toString('base64');

  const res = await fetch(`${BASE}/mpesa/stkpushquery/v1/query`, {
    method:  'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      BusinessShortCode: MPESA_SHORTCODE,
      Password:          password,
      Timestamp:         ts,
      CheckoutRequestID: checkoutRequestId,
    }),
    signal: AbortSignal.timeout(20_000),
  });

  const text = await res.text();
  let data;
  try { data = JSON.parse(text); }
  catch { return { status: 'pending', resultCode: 'parse-error', message: 'Non-JSON response' }; }

  const code = String(data.ResultCode ?? data.errorCode ?? '');
  if (code === '4999' || code === '500.001.1001') {
    return { status: 'pending', resultCode: code, message: 'Still processing' };
  }
  if (code === '0') {
    return { status: 'success', resultCode: code, message: 'Payment successful', receipt: null };
  }
  return {
    status:     'failed',
    resultCode: code,
    message:    data.ResultDesc || data.errorMessage || 'Payment failed',
  };
}

module.exports = { stkPush, queryStk, normalizePhone, nairobiTimestamp };
