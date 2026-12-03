// ══════════════════════════════════════════════════════════════════
//  SOLIDARITY CYBER — mpesa.js
//  Daraja API primitives: token cache, STK Push, STK Query.
//  Fixed: EAT timestamp via Intl (no clock-skew), Buy Goods validation.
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
console.log('═══════════════════════════════════════════════════════════');

// ── Buy Goods validation ──────────────────────────────────────────
if (MPESA_TRANSACTION_TYPE === 'CustomerBuyGoodsOnline') {
  if (!MPESA_PARTY_B) {
    console.error('❌ FATAL: CustomerBuyGoodsOnline requires MPESA_PARTY_B (the till number).');
    console.error('   For Buy Goods, set MPESA_SHORTCODE to your store/head-office number');
    console.error('   and MPESA_PARTY_B to your till number.');
    process.exit(1);
  }
  if (MPESA_PARTY_B === MPESA_SHORTCODE) {
    console.warn('⚠️  MPESA_PARTY_B equals MPESA_SHORTCODE.');
    console.warn('   For Buy Goods, the store number and till number are usually different.');
    console.warn('   Double-check both values on the M-Pesa Org portal.');
  }
}

if (MPESA_ENV === 'sandbox' && MPESA_TRANSACTION_TYPE === 'CustomerBuyGoodsOnline') {
  console.warn('⚠️  Sandbox + CustomerBuyGoodsOnline is unreliable.');
  console.warn('   Safaricom sandbox only supports PayBill (174379).');
}

// ── Token cache ───────────────────────────────────────────────────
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

// ── Timestamp (East Africa Time, via Intl) ────────────────────────
// This is the correct way to generate YYYYMMDDHHmmss in Africa/Nairobi,
// independent of the server's timezone setting.
function timestamp() {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Nairobi',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(
    fmt.formatToParts(new Date()).map(p => [p.type, p.value])
  );
  return `${parts.year}${parts.month}${parts.day}${parts.hour}${parts.minute}${parts.second}`;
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

// ── STK Push ──────────────────────────────────────────────────────
async function stkPush({ phone, amount, accountRef, description }) {
  const msisdn = normalizePhone(phone);

  const amt = Number(amount);
  if (!Number.isInteger(amt) || amt < 1) {
    throw new Error('Amount must be a whole number of at least KES 1');
  }
  if (amt > 250_000) {
    throw new Error('Amount cannot exceed KES 250,000');
  }

  // ONE timestamp, used for both Password and body. This is critical:
  // the "two-clock bug" occurs when these differ by even one second.
  const ts = timestamp();

  const password = Buffer.from(`${MPESA_SHORTCODE}${MPESA_PASSKEY}${ts}`).toString('base64');
  const token = await getToken();

  const body = {
    BusinessShortCode: MPESA_SHORTCODE, // For Buy Goods: store/head-office number
    Password:          password,
    Timestamp:         ts,
    TransactionType:   MPESA_TRANSACTION_TYPE,
    Amount:            amt,
    PartyA:            msisdn,
    PartyB:            PARTY_B, // For Buy Goods: till number
    PhoneNumber:       msisdn,
    CallBackURL:       MPESA_CALLBACK_URL,
    AccountReference:  String(accountRef || 'ORDER').slice(0, 12),
    TransactionDesc:   String(description || 'Payment').slice(0, 100),
  };

  // ── Log request (password redacted) ─────────────────────────────
  console.log('───────────────────────────────────────────────────────────');
  console.log('[STK] Sending STK Push:');
  console.log(`[STK]   Phone:            ${msisdn}`);
  console.log(`[STK]   Amount:           KES ${amt}`);
  console.log(`[STK]   Timestamp (EAT):  ${ts}`);
  console.log(`[STK]   Shortcode:        ${MPESA_SHORTCODE}`);
  console.log(`[STK]   PartyB:           ${PARTY_B}`);
  console.log(`[STK]   Type:             ${MPESA_TRANSACTION_TYPE}`);
  console.log('[STK]   Body: ' + JSON.stringify({ ...body, Password: '[REDACTED]' }));

  // ── Send ────────────────────────────────────────────────────────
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
  console.log(`[STK] HTTP ${res.status}`);
  console.log(`[STK] Raw response: ${text}`);

  // ── Parse response ──────────────────────────────────────────────
  let data;
  try { data = JSON.parse(text); }
  catch {
    console.error('[STK] ✗ Response is not JSON.');
    throw new Error(`Daraja returned non-JSON (HTTP ${res.status}). See logs.`);
  }

  // ── Check for failure ───────────────────────────────────────────
  if (!res.ok || String(data.ResponseCode) !== '0') {
    const errorCode = data.errorCode || data.ResponseCode || `HTTP ${res.status}`;
    const errorMessage = data.errorMessage || data.ResponseDescription || '(no message)';
    const requestId = data.requestId || data.MerchantRequestID || '(no requestId)';

    console.error('[STK] ✗ Request rejected by Daraja');
    console.error(`[STK] ✗ Error code:    ${errorCode}`);
    console.error(`[STK] ✗ Error message: ${errorMessage}`);
    console.error(`[STK] ✗ Request ID:    ${requestId}`);
    console.error(`[STK] ✗ Timestamp used: ${ts}`);

    // 500.001.1001 with empty message is usually a timestamp or shortcode issue.
    if (errorCode === '500.001.1001') {
      console.error('[STK] 500.001.1001 usually means:');
      console.error('[STK]   • The Timestamp in the Password differs from the Timestamp in the body');
      console.error('[STK]   • The Timestamp is not current East Africa Time');
      console.error('[STK]   • The shortcode/passkey combination is invalid for this environment');
      console.error('[STK]   • For Buy Goods: BusinessShortCode must be the store number, PartyB the till');
    }

    throw new Error(`${errorCode}: ${errorMessage}`);
  }

  // ── Success ─────────────────────────────────────────────────────
  console.log(`[STK] ✓ Success — CRQ=${data.CheckoutRequestID}`);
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

module.exports = { stkPush, queryStk, normalizePhone };
