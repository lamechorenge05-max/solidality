// ══════════════════════════════════════════════════════════════════
//  SOLIDARITY CYBER — mpesa.js
//  Daraja API primitives: token cache, STK Push, STK Query.
//  Includes full diagnostic logging for debugging 500 errors.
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
  MPESA_ENV = 'sandbox',
} = process.env;

const PARTY_B = MPESA_PARTY_B || MPESA_SHORTCODE;

// ── Startup diagnostics ───────────────────────────────────────────
console.log('═══════════════════════════════════════════════════════════');
console.log('[MPESA] Configuration loaded:');
console.log(`[MPESA]   Environment:       ${MPESA_ENV}`);
console.log(`[MPESA]   Base URL:          ${BASE}`);
console.log(`[MPESA]   Shortcode:         ${MPESA_SHORTCODE}`);
console.log(`[MPESA]   Party B:           ${PARTY_B}${MPESA_PARTY_B ? '' : ' (fallback to shortcode)'}`);
console.log(`[MPESA]   Transaction type:  ${MPESA_TRANSACTION_TYPE}`);
console.log(`[MPESA]   Callback URL:      ${MPESA_CALLBACK_URL}`);
console.log(`[MPESA]   Consumer key:      ${MPESA_CONSUMER_KEY ? MPESA_CONSUMER_KEY.slice(0, 8) + '…' : 'MISSING'}`);
console.log(`[MPESA]   Passkey set:       ${MPESA_PASSKEY ? 'YES (' + MPESA_PASSKEY.length + ' chars)' : 'NO'}`);
console.log('═══════════════════════════════════════════════════════════');

// Loud warnings for common misconfigurations
if (MPESA_TRANSACTION_TYPE === 'CustomerBuyGoodsOnline' && !MPESA_PARTY_B) {
  console.warn('⚠️  CustomerBuyGoodsOnline selected but MPESA_PARTY_B is empty. PartyB will fall back to shortcode.');
}
if (MPESA_TRANSACTION_TYPE === 'CustomerPayBillOnline' && MPESA_PARTY_B && MPESA_PARTY_B !== MPESA_SHORTCODE) {
  console.warn('⚠️  PayBill mode: MPESA_PARTY_B differs from MPESA_SHORTCODE — ignoring MPESA_PARTY_B.');
}
if (MPESA_ENV === 'sandbox' && MPESA_TRANSACTION_TYPE === 'CustomerBuyGoodsOnline') {
  console.warn('⚠️  Sandbox + CustomerBuyGoodsOnline is unreliable — Safaricom sandbox only supports PayBill (174379).');
  console.warn('⚠️  Switch MPESA_TRANSACTION_TYPE=CustomerPayBillOnline and MPESA_SHORTCODE=174379 to test in sandbox.');
}

// ── Token cache ───────────────────────────────────────────────────
let tokenCache = { token: null, expiresAt: 0 };

async function getToken() {
  if (tokenCache.token && Date.now() < tokenCache.expiresAt - 60_000) {
    console.log('[TOKEN] Using cached token (valid for another ' +
      Math.round((tokenCache.expiresAt - Date.now()) / 1000) + 's)');
    return tokenCache.token;
  }

  console.log('[TOKEN] Requesting new OAuth token…');

  const creds = Buffer.from(`${MPESA_CONSUMER_KEY}:${MPESA_CONSUMER_SECRET}`).toString('base64');
  const url = `${BASE}/oauth/v1/generate?grant_type=client_credentials`;

  let res;
  try {
    res = await fetch(url, {
      headers: { Authorization: `Basic ${creds}` },
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    console.error(`[TOKEN] ✗ Fetch error: ${err.message}`);
    throw new Error(`OAuth fetch failed: ${err.message}`);
  }

  const text = await res.text();
  console.log(`[TOKEN] HTTP ${res.status}`);
  console.log(`[TOKEN] Response: ${text.slice(0, 500)}`);

  if (!res.ok) {
    throw new Error(`Daraja OAuth HTTP ${res.status}: ${text.slice(0, 200)}`);
  }

  let data;
  try { data = JSON.parse(text); }
  catch { throw new Error(`Daraja OAuth returned non-JSON: ${text.slice(0, 200)}`); }

  if (!data.access_token) {
    throw new Error(`Daraja OAuth returned no access_token: ${text.slice(0, 200)}`);
  }

  const expiresIn = Number(data.expires_in || 3599);
  tokenCache = {
    token: data.access_token,
    expiresAt: Date.now() + expiresIn * 1000,
  };

  console.log(`[TOKEN] ✓ New token acquired (expires in ${expiresIn}s)`);
  return data.access_token;
}

// ── Timestamp (East Africa Time) ──────────────────────────────────
function timestamp() {
  const now = new Date();
  const eat = new Date(now.getTime() + 3 * 60 * 60 * 1000);
  const p = n => String(n).padStart(2, '0');
  const ts =
    eat.getUTCFullYear() +
    p(eat.getUTCMonth() + 1) +
    p(eat.getUTCDate()) +
    p(eat.getUTCHours()) +
    p(eat.getUTCMinutes()) +
    p(eat.getUTCSeconds());
  return ts;
}

// ── Phone normaliser ──────────────────────────────────────────────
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

function maskPhone(p) {
  const s = String(p);
  return s.length >= 9 ? s.slice(0, 4) + '****' + s.slice(-3) : '****';
}

// ── STK Push ──────────────────────────────────────────────────────
async function stkPush({ phone, amount, accountRef, description }) {
  // ── Validate ────────────────────────────────────────────────
  const msisdn = normalizePhone(phone);

  const amt = Number(amount);
  if (!Number.isInteger(amt) || amt < 1) {
    throw new Error('Amount must be a whole number of at least KES 1');
  }
  if (amt > 250_000) {
    throw new Error('Amount cannot exceed KES 250,000');
  }

  // ── Build request ───────────────────────────────────────────
  const ts = timestamp();
  const passwordRaw = `${MPESA_SHORTCODE}${MPESA_PASSKEY}${ts}`;
  const password = Buffer.from(passwordRaw).toString('base64');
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

  // ── Log request (password redacted, timestamp visible for debugging) ─
  console.log('───────────────────────────────────────────────────────────');
  console.log('[STK] Sending request to Daraja:');
  console.log(`[STK]   URL:              ${BASE}/mpesa/stkpush/v1/processrequest`);
  console.log(`[STK]   Phone:            ${maskPhone(msisdn)}`);
  console.log(`[STK]   Amount:           KES ${amt}`);
  console.log(`[STK]   AccountRef:       ${body.AccountReference}`);
  console.log(`[STK]   Timestamp (EAT):  ${ts}   ← must be 14 digits, current Nairobi time`);
  console.log(`[STK]   Shortcode:        ${MPESA_SHORTCODE}`);
  console.log(`[STK]   PartyB:           ${PARTY_B}`);
  console.log(`[STK]   TransactionType:  ${MPESA_TRANSACTION_TYPE}`);
  console.log(`[STK]   Password raw:     ${MPESA_SHORTCODE} + [PASSKEY:${MPESA_PASSKEY?.length || 0} chars] + ${ts}`);
  console.log(`[STK]   Password base64:  ${password.slice(0, 12)}… (${password.length} chars)`);
  console.log('[STK]   Full body (password redacted):');
  console.log('[STK]   ' + JSON.stringify({ ...body, Password: '[REDACTED]' }, null, 2).replace(/\n/g, '\n[STK]   '));

  // ── Send ────────────────────────────────────────────────────
  let res;
  try {
    res = await fetch(`${BASE}/mpesa/stkpush/v1/processrequest`, {
      method:  'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body:    JSON.stringify(body),
      signal:  AbortSignal.timeout(30_000),
    });
  } catch (err) {
    console.error(`[STK] ✗ Network/fetch error: ${err.name}: ${err.message}`);
    throw new Error(`STK push network error: ${err.message}`);
  }

  const text = await res.text();

  console.log(`[STK] HTTP ${res.status} ${res.statusText}`);
  console.log(`[STK] Raw response body (${text.length} chars):`);
  console.log(`[STK] ${text}`);

  // ── Parse ───────────────────────────────────────────────────
  let data;
  try { data = JSON.parse(text); }
  catch {
    console.error('[STK] ✗ Response is not JSON — likely HTML error page from Safaricom gateway');
    console.error('[STK] ✗ First 500 chars: ' + text.slice(0, 500));
    throw new Error(`Daraja returned non-JSON (HTTP ${res.status}). See Render logs for raw response.`);
  }

  // ── Check for failure ───────────────────────────────────────
  if (!res.ok || String(data.ResponseCode) !== '0') {
    console.error('[STK] ✗ Request rejected by Daraja');
    console.error('[STK] ✗ Parsed response: ' + JSON.stringify(data, null, 2).replace(/\n/g, '\n[STK] ✗ '));

    // Try every possible error field Daraja might use
    const reasons = [
      data.errorMessage,
      data.ResponseDescription,
      data.errorCode,
      data.ResultDesc,
      data.fault?.faultstring,
      data.description,
    ].filter(Boolean);

    const friendlyMsg = reasons.length > 0
      ? reasons.join(' | ')
      : `STK push failed (HTTP ${res.status}). Check logs for raw Daraja response.`;

    console.error(`[STK] ✗ Friendly message: ${friendlyMsg}`);
    throw new Error(friendlyMsg);
  }

  // ── Success ─────────────────────────────────────────────────
  console.log(`[STK] ✓ Success — CRQ=${data.CheckoutRequestID}  MRQ=${data.MerchantRequestID}`);
  console.log(`[STK] ✓ Customer message: ${data.CustomerMessage}`);
  console.log('───────────────────────────────────────────────────────────');

  return {
    checkoutRequestId: data.CheckoutRequestID,
    merchantRequestId: data.MerchantRequestID,
    customerMessage:   data.CustomerMessage || 'Check your phone and enter your M-Pesa PIN.',
    msisdn,
    amount:            amt,
  };
}

// ── STK Query ─────────────────────────────────────────────────────
async function queryStk(checkoutRequestId) {
  const ts = timestamp();
  const password = Buffer.from(`${MPESA_SHORTCODE}${MPESA_PASSKEY}${ts}`).toString('base64');
  const token = await getToken();

  let res;
  try {
    res = await fetch(`${BASE}/mpesa/stkpushquery/v1/query`, {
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
  } catch (err) {
    console.error(`[QUERY] ✗ Network error for ${checkoutRequestId}: ${err.message}`);
    throw new Error(`STK query network error: ${err.message}`);
  }

  const text = await res.text();
  console.log(`[QUERY] HTTP ${res.status} for CRQ=${checkoutRequestId}`);
  console.log(`[QUERY] Response: ${text.slice(0, 300)}`);

  let data;
  try { data = JSON.parse(text); }
  catch {
    console.error(`[QUERY] ✗ Non-JSON response: ${text.slice(0, 200)}`);
    return {
      status:     'pending',
      resultCode: String(res.status),
      message:    'Could not parse Daraja query response',
    };
  }

  const code = String(data.ResultCode ?? data.errorCode ?? '');

  if (code === '4999' || code === '500.001.1001') {
    return { status: 'pending', resultCode: code, message: 'Still processing' };
  }

  if (code === '0') {
    return {
      status:     'success',
      resultCode: code,
      message:    'Payment successful (confirmed via STK query)',
      receipt:    null,
    };
  }

  return {
    status:     'failed',
    resultCode: code || String(res.status),
    message:    data.ResultDesc || data.errorMessage || data.ResponseDescription || 'Payment failed',
  };
}

module.exports = { stkPush, queryStk, normalizePhone };
