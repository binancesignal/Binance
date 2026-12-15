/**
 * WEEX Futures private REST (HMAC-SHA256 + Base64, ACCESS-* headers).
 * Requires API Key + Secret + Passphrase.
 */
import crypto from 'node:crypto';
import { publicBase } from './client.js';

export class WeexApiError extends Error {
  constructor(status, data, path) {
    const code = data?.code ?? data?.errorCode ?? null;
    const msg = data?.msg || data?.message || data?.errorMessage || `HTTP ${status}`;
    super(`WEEX ${code != null ? `code=${code} ` : ''}${msg}`);
    this.name = 'WeexApiError';
    this.status = status;
    this.code = code;
    this.path = path;
  }
}

function sign(secret, timestamp, method, requestPath, queryString, body) {
  const qs = queryString ? `?${queryString}` : '';
  const message = `${timestamp}${method.toUpperCase()}${requestPath}${qs}${body || ''}`;
  return crypto.createHmac('sha256', secret).update(message).digest('base64');
}

/**
 * @param {object} opts
 * @param {string} opts.method
 * @param {string} opts.path - e.g. /capi/v3/account/balance
 * @param {object} [opts.query]
 * @param {object} [opts.body]
 * @param {string} opts.apiKey
 * @param {string} opts.apiSecret
 * @param {string} opts.passphrase
 * @param {'live'|'mock'} [opts.mode]
 */
export async function signedRequest({
  method = 'GET',
  path,
  query = null,
  body = null,
  apiKey,
  apiSecret,
  passphrase,
  mode = 'live',
}) {
  if (!apiKey || !apiSecret || !passphrase) {
    throw new Error('WEEX requires apiKey, apiSecret and passphrase');
  }
  const base = publicBase(mode);
  const qs = query
    ? new URLSearchParams(
        Object.fromEntries(
          Object.entries(query)
            .filter(([, v]) => v !== undefined && v !== null)
            .map(([k, v]) => [k, String(v)])
        )
      ).toString()
    : '';
  const bodyStr = body ? JSON.stringify(body) : '';
  const ts = String(Date.now());
  const signature = sign(apiSecret, ts, method, path, qs, bodyStr);
  const url = `${base}${path}${qs ? `?${qs}` : ''}`;
  const headers = {
    'ACCESS-KEY': apiKey,
    'ACCESS-SIGN': signature,
    'ACCESS-TIMESTAMP': ts,
    'ACCESS-PASSPHRASE': passphrase,
    Accept: 'application/json',
  };
  if (bodyStr) headers['Content-Type'] = 'application/json';

  const r = await fetch(url, {
    method,
    headers,
    body: bodyStr || undefined,
    cache: 'no-store',
  });
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) {}
  if (!r.ok) throw new WeexApiError(r.status, data, path);
  if (data && typeof data === 'object' && data.success === false) {
    throw new WeexApiError(r.status, data, path);
  }
  // unwrap { code, data } wrappers when present
  if (data && typeof data === 'object' && data.data !== undefined && (data.code === 0 || data.code === '00000' || data.code == null)) {
    return data.data;
  }
  return data;
}

export async function getAccountBalance(apiKey, apiSecret, passphrase, mode = 'live') {
  const data = await signedRequest({
    method: 'GET',
    path: '/capi/v3/account/balance',
    apiKey,
    apiSecret,
    passphrase,
    mode,
  });
  return Array.isArray(data) ? data : (data?.list || data?.balances || []);
}

export async function getAllPositions(apiKey, apiSecret, passphrase, mode = 'live') {
  const data = await signedRequest({
    method: 'GET',
    path: '/capi/v3/account/position/allPosition',
    apiKey,
    apiSecret,
    passphrase,
    mode,
  });
  return Array.isArray(data) ? data : (data?.list || data?.positions || []);
}

export async function getOpenOrders(apiKey, apiSecret, passphrase, mode = 'live', symbol = null) {
  try {
    const data = await signedRequest({
      method: 'GET',
      path: '/capi/v3/openOrders',
      query: symbol ? { symbol } : null,
      apiKey,
      apiSecret,
      passphrase,
      mode,
    });
    return Array.isArray(data) ? data : (data?.list || data?.orders || []);
  } catch (_) {
    return [];
  }
}

export async function setLeverage(symbol, leverage, apiKey, apiSecret, passphrase, mode = 'live') {
  return signedRequest({
    method: 'POST',
    path: '/capi/v3/account/leverage',
    body: { symbol: String(symbol).toUpperCase(), leverage: String(leverage) },
    apiKey,
    apiSecret,
    passphrase,
    mode,
  });
}

/**
 * Place order. Supports LIMIT/MARKET + optional tpTriggerPrice / slTriggerPrice.
 */
export async function placeOrder({
  symbol,
  side, // BUY | SELL
  positionSide, // LONG | SHORT
  type = 'MARKET', // LIMIT | MARKET
  quantity,
  price,
  clientOrderId,
  timeInForce = 'GTC',
  reduceOnly = false,
  tpTriggerPrice,
  slTriggerPrice,
}, apiKey, apiSecret, passphrase, mode = 'live') {
  const body = {
    symbol: String(symbol).toUpperCase(),
    side: String(side).toUpperCase(),
    positionSide: String(positionSide).toUpperCase(),
    type: String(type).toUpperCase(),
    quantity: String(quantity),
    newClientOrderId: String(clientOrderId || `wx_${Date.now()}`).slice(0, 36),
  };
  if (body.type === 'LIMIT') {
    body.timeInForce = timeInForce;
    body.price = String(price);
  }
  if (reduceOnly) body.reduceOnly = true;
  if (tpTriggerPrice) body.tpTriggerPrice = String(tpTriggerPrice);
  if (slTriggerPrice) body.slTriggerPrice = String(slTriggerPrice);

  return signedRequest({
    method: 'POST',
    path: '/capi/v3/order',
    body,
    apiKey,
    apiSecret,
    passphrase,
    mode,
  });
}

export async function cancelOrder({ orderId, origClientOrderId }, apiKey, apiSecret, passphrase, mode = 'live') {
  const query = {};
  if (orderId) query.orderId = orderId;
  if (origClientOrderId) query.origClientOrderId = origClientOrderId;
  return signedRequest({
    method: 'DELETE',
    path: '/capi/v3/order',
    query,
    apiKey,
    apiSecret,
    passphrase,
    mode,
  });
}

export async function closePositions({ symbol, positionId } = {}, apiKey, apiSecret, passphrase, mode = 'live') {
  const body = {};
  if (symbol) body.symbol = String(symbol).toUpperCase();
  if (positionId) body.positionId = positionId;
  return signedRequest({
    method: 'POST',
    path: '/capi/v3/closePositions',
    body: Object.keys(body).length ? body : undefined,
    apiKey,
    apiSecret,
    passphrase,
    mode,
  });
}

export function roundToStep(value, step) {
  const s = Number(step) || 0.001;
  const n = Math.floor((Number(value) + 1e-12) / s) * s;
  const decimals = String(s).includes('.') ? String(s).split('.')[1].length : 0;
  return Number(n.toFixed(decimals));
}
