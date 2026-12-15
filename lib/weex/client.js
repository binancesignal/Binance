/**
 * WEEX Futures public market data (api-contract.weex.com).
 * Symbols use Binance-style names: BTCUSDT.
 */
const LIVE = 'https://api-contract.weex.com';
const SIM = 'https://api-sim.weex.com';

export function publicBase(mode = 'live') {
  return mode === 'mock' || mode === 'sim' ? SIM : LIVE;
}

const klineCache = new Map();
const CACHE_TTL_MS = 15_000;

function cacheKey(symbol, interval, limit) {
  return `${symbol}|${interval}|${limit}`;
}

export function clearKlineCache() {
  klineCache.clear();
}

async function publicGet(path, params = {}, mode = 'live') {
  const base = publicBase(mode);
  const qs = new URLSearchParams(
    Object.fromEntries(
      Object.entries(params).filter(([, v]) => v !== undefined && v !== null)
    )
  ).toString();
  const url = `${base}${path}${qs ? `?${qs}` : ''}`;
  const r = await fetch(url, { headers: { Accept: 'application/json' }, cache: 'no-store' });
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) {}
  if (!r.ok) {
    const msg = data?.msg || data?.message || text?.slice(0, 200) || `HTTP ${r.status}`;
    throw new Error(`WEEX public ${path}: ${msg}`);
  }
  if (data && typeof data === 'object' && data.code != null && Number(data.code) !== 0 && data.code !== '00000') {
    // some responses wrap in {code, data}
    if (data.data !== undefined) return data.data;
    throw new Error(`WEEX public ${path}: ${data.msg || data.message || data.code}`);
  }
  return data?.data !== undefined ? data.data : data;
}

/** Normalize interval to WEEX allowed set */
function mapInterval(interval) {
  const m = String(interval || '15m').toLowerCase();
  const allowed = new Set(['1m', '5m', '15m', '30m', '1h', '4h', '12h', '1d', '1w']);
  if (allowed.has(m)) return m;
  if (m === '60m' || m === '1hr') return '1h';
  if (m === '240m') return '4h';
  return '15m';
}

/**
 * Returns candles as [{openTime, open, high, low, close, volume, closeTime}, ...] oldest→newest
 */
export async function getKlines(symbol, interval, limit = 200, opts = {}) {
  const sym = String(symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const iv = mapInterval(interval);
  const lim = Math.min(Math.max(Number(limit) || 200, 1), 1000);
  const key = cacheKey(sym, iv, lim);
  const hit = klineCache.get(key);
  if (hit && Date.now() - hit.ts < CACHE_TTL_MS && !opts.force) return hit.rows;

  const raw = await publicGet('/capi/v3/market/klines', { symbol: sym, interval: iv, limit: lim }, opts.mode || 'live');
  const arr = Array.isArray(raw) ? raw : [];
  const rows = arr.map((c) => {
    // [openTime, open, high, low, close, volume, closeTime, ...]
    if (Array.isArray(c)) {
      return {
        openTime: Number(c[0]),
        open: +c[1],
        high: +c[2],
        low: +c[3],
        close: +c[4],
        volume: +c[5],
        closeTime: Number(c[6] ?? c[0]),
      };
    }
    return {
      openTime: Number(c.openTime ?? c.t ?? c[0]),
      open: +(c.open ?? c.o),
      high: +(c.high ?? c.h),
      low: +(c.low ?? c.l),
      close: +(c.close ?? c.c),
      volume: +(c.volume ?? c.v ?? 0),
      closeTime: Number(c.closeTime ?? c.T ?? c.openTime ?? 0),
    };
  }).filter((r) => Number.isFinite(r.openTime) && Number.isFinite(r.close));

  rows.sort((a, b) => a.openTime - b.openTime);
  klineCache.set(key, { ts: Date.now(), rows });
  return rows;
}

export async function loadExchangeInfo(mode = 'live') {
  const data = await publicGet('/capi/v3/market/exchangeInfo', {}, mode);
  const symbols = data?.symbols || data || [];
  const list = Array.isArray(symbols) ? symbols : [];
  return {
    symbols: list.map((s) => ({
      symbol: String(s.symbol || s.pair || '').toUpperCase(),
      status: s.status || 'TRADING',
      baseAsset: s.baseAsset || s.base || '',
      quoteAsset: s.quoteAsset || s.quote || 'USDT',
      filters: s.filters || [],
    })).filter((s) => s.symbol),
    raw: data,
  };
}

export async function loadTickers(mode = 'live') {
  // Prefer 24hr ticker if available; fallback to exchangeInfo symbols only
  try {
    const data = await publicGet('/capi/v3/market/tickers', {}, mode);
    const arr = Array.isArray(data) ? data : (data?.list || data?.tickers || []);
    return arr.map((t) => ({
      symbol: String(t.symbol || '').toUpperCase(),
      last: +(t.lastPrice ?? t.close ?? t.c ?? 0),
      volume: +(t.quoteVolume ?? t.volume ?? t.v ?? 0),
      changePct: +(t.priceChangePercent ?? t.changePercent ?? 0),
    })).filter((t) => t.symbol);
  } catch (_) {
    const info = await loadExchangeInfo(mode);
    return info.symbols.map((s) => ({ symbol: s.symbol, last: 0, volume: 0, changePct: 0 }));
  }
}

export async function getServerTime(mode = 'live') {
  const data = await publicGet('/capi/v3/market/time', {}, mode);
  return Number(data?.serverTime ?? data?.time ?? Date.now());
}
