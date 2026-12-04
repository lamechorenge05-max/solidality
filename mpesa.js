// ══════════════════════════════════════════════════════════════════
//  SOLIDARITY CYBER — mpesa.js
//  Concurrency-safe Daraja client.
//
//  Guarantees:
//   • Single-flight OAuth — only ONE token call ever in flight.
//   • STK pushes serialized against a global min-interval (protects
//     against Daraja's per-shortcode rate limit).
//   • Same CheckoutRequestID can never be queried twice in parallel.
//   • Real clock skew detected via Safaricom's own Date header.
//
//  Requires (server layer): per-phone dedup + atomic payment state.
//  See /api/pay and transitionPayment() snippets in the accompanying
//  server patch.
// ══════════════════════════════════════════════════════════════════

// ── Environment (strict) ─────────────────────────────────────────
const RAW_ENV = process.env.MPESA_ENV;
if (!RAW_ENV || !RAW_ENV.trim()) {
  console.error('❌ MPESA_ENV is required. Set it to "sandbox" or "production".');
  process.exit(1);
}
const MPESA_ENV = RAW_ENV.trim().toLowerCase();
if (MPESA_ENV !== 'sandbox' && MPESA_ENV !== 'production') {
  console.error(`❌ Invalid MPESA_ENV "${RAW_ENV}". Must be "sandbox" or "production".`);
  process.exit(1);
}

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
} = process.env;

const MPESA_TRANSACTION_TYPE =
  process.env.MPESA_TRANSACTION_TYPE || 'CustomerPayBillOnline';

// Minimum gap between STK pushes. 1200ms ≈ 0.83 req/s, safe for most
// production shortcodes. If your shortcode is provisioned for higher
// throughput, override with MPESA_STK_MIN_INTERVAL_MS=800.
const STK_MIN_INTERVAL_MS = Number(process.env.MPESA_STK_MIN_INTERVAL_MS || 1200);

// Required env — restored from v1 (was dropped in v2).
const missing = [
  ['MPESA_CONSUMER_KEY',    MPESA_CONSUMER_KEY],
  ['MPESA_CONSUMER_SECRET', MPESA_CONSUMER_SECRET],
  ['MPESA_SHORTCODE',       MPESA_SHORTCODE],
  ['MPESA_PASSKEY',         MPESA_PASSKEY],
  ['MPESA_CALLBACK_URL',    MPESA_CALLBACK_URL],
].filter(([, v]) => !v).map(([k]) => k);

if (missing.length) {
  console.error(`❌ Missing required M-Pesa env vars: ${missing.join(', ')}`);
  process.exit(1);
}

if (!/^https:\/\//i.test(MPESA_CALLBACK_URL) ||
    /localhost|127\.0\.0\.1/i.test(MPESA_CALLBACK_URL)) {
  console.error('❌ MPESA_CALLBACK_URL must be a public https URL.');
  process.exit(1);
}

if (MPESA_TRANSACTION_TYPE === 'CustomerBuyGoodsOnline' && !MPESA_PARTY_B) {
  console.error('❌ CustomerBuyGoodsOnline requires MPESA_PARTY_B (the till).');
  process.exit(1);
}

const PARTY_B = MPESA_PARTY_B || MPESA_SHORTCODE;

// ══════════════════════════════════════════════════════════════════
//  TIME MODULE
// ══════════════════════════════════════════════════════════════════

function nairobiTimestamp(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Nairobi',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date).reduce((acc, p) => {
    if (p.type !== 'literal') acc[p.type] = p.value;
    return acc;
  }, {});
  return parts.year + parts.month + parts.day + parts.hour + parts.minute + parts.second;
}

function parseNairobiTimestamp(ts) {
  const s = String(ts);
  if (!/^\d{14}$/.test(s)) return null;
  return new Date(Date.UTC(
    Number(s.slice(0, 4)),
    Number(s.slice(4, 6)) - 1,
    Number(s.slice(6, 8)),
    Number(s.slice(8, 10)) - 3,   // EAT = UTC+3
    Number(s.slice(10, 12)),
    Number(s.slice(12, 14)),
  ));
}

/**
 * Self-consistency check. Confirms that nairobiTimestamp() → parse →
 * back-round-trips to within a second. This does NOT detect real clock
 * skew (it can't — both sides use Date.now()). Real skew is detected
 * via the OAuth Date header inside getToken().
 */
function assertTimestampIsCurrent(ts) {
  const parsed = parseNairobiTimestamp(ts);
  if (!parsed) {
    throw new Error(`Invalid timestamp "${ts}" (expected YYYYMMDDHHmmss)`);
  }
  const skewMs = Math.abs(Date.now() - parsed.getTime());
  if (skewMs > 1000) {
    throw new Error(
      `Timestamp self-check failed (${skewMs}ms off — Intl broken?). ts=${ts}`
    );
  }
}

// ══════════════════════════════════════════════════════════════════
//  TOKEN CACHE — single-flight
// ══════════════════════════════════════════════════════════════════

let tokenCache = { token: null, expiresAt: 0 };
let tokenInFlight = null;

async function getToken() {
  if (tokenCache.token && Date.now() < tokenCache.expiresAt - 60_000) {
    return tokenCache.token;
  }
  // Single-flight: concurrent callers piggyback on the same promise.
  if (tokenInFlight) return tokenInFlight;

  tokenInFlight = (async () => {
    const creds = Buffer.from(
      `${MPESA_CONSUMER_KEY}:${MPESA_CONSUMER_SECRET}`
    ).toString('base64');

    const res = await fetch(
      `${BASE}/oauth/v1/generate?grant_type=client_credentials`,
      { headers: { Authorization: `Basic ${creds}` }, signal: AbortSignal.timeout(20_000) }
    );

    // Real clock check — Safaricom's Date header. Free, per-token.
    const serverDate = res.headers.get('date');
    if (serverDate) {
      const skewMs = Math.abs(Date.now() - new Date(serverDate).getTime());
      if (skewMs > 120_000) {
        console.error(
          `❌ [TIME] Clock skew vs Safaricom: ${Math.round(skewMs / 1000)}s. ` +
          `Every STK push will fail with 500.001.1001 until this is fixed.`
        );
      }
    }

    const text = await res.text();
    if (!res.ok) throw new Error(`Daraja OAuth HTTP ${res.status}: ${text.slice(0, 200)}`);

    let data;
    try { data = JSON.parse(text); }
    catch { throw new Error(`Daraja OAuth non-JSON: ${text.slice(0, 200)}`); }
    if (!data.access_token) throw new Error(`No access_token: ${text.slice(0, 200)}`);

    tokenCache = {
      token: data.access_token,
      expiresAt: Date.now() + Number(data.expires_in || 3599) * 1000,
    };
    return data.access_token;
  })().finally(() => { tokenInFlight = null; });

  return tokenInFlight;
}

// ══════════════════════════════════════════════════════════════════
//  STK PUSH QUEUE — global serialization
// ══════════════════════════════════════════════════════════════════

let stkChain = Promise.resolve();
let lastStkAt = 0;

function enqueueStk(fn) {
  const run = async () => {
    const wait = lastStkAt + STK_MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    try {
      return await fn();
    } finally {
      lastStkAt = Date.now();
    }
  };
  const next = stkChain.then(run, run);
  stkChain = next.catch(() => {}); // don't poison the chain on error
  return next;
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

  return enqueueStk(async () => {
    // Token FIRST — slow OAuth must not stale the timestamp.
    const token = await getToken();

    // Timestamp generated immediately before the request.
    const ts = nairobiTimestamp();
    assertTimestampIsCurrent(ts);

    const password = Buffer.from(
      `${MPESA_SHORTCODE}${MPESA_PASSKEY}${ts}`
    ).toString('base64');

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
      TransactionDesc:   String(description || 'Payment').slice(0, 13),
    };

    console.log(`[STK] → ${msisdn} KES ${amt} ts=${ts} sc=${MPESA_SHORTCODE} partyB=${PARTY_B} type=${MPESA_TRANSACTION_TYPE}`);

    let res, text;
    try {
      res = await fetch(`${BASE}/mpesa/stkpush/v1/processrequest`, {
        method:  'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body:    JSON.stringify(body),
        signal:  AbortSignal.timeout(30_000),
      });
      text = await res.text();
    } catch (err) {
      console.error(`[STK] ✗ network: ${err.message}`);
      const e = new Error(`STK push network error: ${err.message}`);
      e.code = 'NETWORK';
      throw e;
    }

    console.log(`[STK] ← HTTP ${res.status} ${text.slice(0, 300)}`);

    let data;
    try { data = JSON.parse(text); }
    catch {
      const e = new Error(`Daraja returned non-JSON (HTTP ${res.status})`);
      e.code = 'NON_JSON';
      throw e;
    }

    if (!res.ok || String(data.ResponseCode) !== '0') {
      const code = data.errorCode || data.ResponseCode || `HTTP ${res.status}`;
      const msg  = data.errorMessage || data.ResponseDescription || '(no message)';
      console.error(`[STK] ✗ ${code}: ${msg}`);
      if (code === '500.001.1001') {
        console.error('[STK] 500.001.1001 — check: (1) clock skew in OAuth log, (2) passkey matches shortcode, (3) Buy Goods pairing.');
      }
      const e = new Error(`${code}: ${msg}`);
      e.code = String(code);
      e.darajaResponse = data;
      throw e;
    }

    return {
      checkoutRequestId: data.CheckoutRequestID,
      merchantRequestId: data.MerchantRequestID,
      customerMessage:   data.CustomerMessage || 'Check your phone and enter your M-Pesa PIN.',
      msisdn,
      amount: amt,
    };
  });
}

// ══════════════════════════════════════════════════════════════════
//  STK QUERY — with in-flight dedup
// ══════════════════════════════════════════════════════════════════

const inFlightQueries = new Map(); // crq -> Promise

async function doQuery(checkoutRequestId) {
  const token = await getToken();
  const ts = nairobiTimestamp();
  assertTimestampIsCurrent(ts);
  const password = Buffer.from(
    `${MPESA_SHORTCODE}${MPESA_PASSKEY}${ts}`
  ).toString('base64');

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

  // 4999 = customer hasn't entered PIN yet. Pending.
  if (code === '4999') {
    return { status: 'pending', resultCode: code, message: 'Awaiting PIN entry' };
  }
  // 500.001.1001 in a *query* context = system unavailable, retryable.
  // Distinct from the STK-push meaning. Don't mark pending — signal retry.
  if (code === '500.001.1001') {
    return { status: 'retry', resultCode: code, message: 'Daraja temporarily unavailable' };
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

function queryStk(checkoutRequestId) {
  if (inFlightQueries.has(checkoutRequestId)) {
    return inFlightQueries.get(checkoutRequestId);
  }
  const p = doQuery(checkoutRequestId).finally(() => inFlightQueries.delete(checkoutRequestId));
  inFlightQueries.set(checkoutRequestId, p);
  return p;
}

module.exports = {
  stkPush,
  queryStk,
  normalizePhone,
  nairobiTimestamp,
};
