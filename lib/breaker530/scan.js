import { getState, setState } from '../database/appState.js';
import { findSignals, emaArr } from './engine.js';
import { runAutoSell } from './autoSell.js';

export const KEY = 'breaker530';
export const INTERVAL_MIN = 7;          // cron-job.org: every 7 minutes
export const TF_OPTIONS = { '15m': 9e5, '30m': 18e5, '1h': 36e5, '2h': 72e5, '4h': 144e5, '6h': 216e5, '8h': 288e5, '12h': 432e5 };
export const MAX_TFS = 4;
const FAPI = 'https://fapi.binance.com';
const DAY_MS = 864e5;
const WEIGHT_PER_MIN = 2000;             // Binance limit is 2400
const KLINE_LIMIT = 1000;                // weight 5
const CONCURRENCY = 8;
const BUDGET_MS = 270000;                // Vercel maxDuration is 300s

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dayStartUtc = (t = Date.now()) => Math.floor(t / DAY_MS) * DAY_MS; // 00:00 UTC = 5:30 AM Sri Lanka

let wlog = [];
async function limited(w) {
  for (;;) {
    const now = Date.now();
    wlog = wlog.filter((x) => now - x[0] < 60000);
    if (wlog.reduce((a, x) => a + x[1], 0) + w <= WEIGHT_PER_MIN) { wlog.push([now, w]); return; }
    await sleep(500);
  }
}
async function api(path, w) {
  for (let t = 0; t < 3; t++) {
    await limited(w);
    const r = await fetch(FAPI + path, { cache: 'no-store' });
    if (r.status === 429 || r.status === 418) throw new Error('Binance rate limit (HTTP ' + r.status + ')');
    if (r.ok) return r.json();
    if (t === 2) throw new Error(path.split('?')[0] + ' HTTP ' + r.status);
    await sleep(800 * (t + 1));
  }
}

export const defaultState = () => ({
  enabled: false, running: false, signals: [], dayStart: dayStartUtc(), timeframes: ['1h'],
  lastRunAt: null, runStartedAt: null, durationMs: null, scanned: 0, failed: 0, total: 0,
  newCount: 0, lastError: null, nextRunAt: null, lastSource: null, intervalMin: INTERVAL_MIN, partial: false,
});
export async function loadState() {
  return { ...defaultState(), ...((await getState(KEY, null)) || {}) };
}
export async function saveState(patch) {
  const cur = await loadState();
  const next = { ...cur, ...patch };
  await setState(KEY, next);
  return next;
}

let priceCache = { at: 0, map: {} };
export async function livePrices(symbols, maxAgeMs = 3000) {
  if (!symbols.length) return {};
  if (Date.now() - priceCache.at > maxAgeMs) {
    try {
      const all = await fetch(FAPI + '/fapi/v1/ticker/price', { cache: 'no-store' }).then((r) => r.json());
      priceCache = { at: Date.now(), map: Object.fromEntries(all.map((x) => [x.symbol, +x.price])) };
    } catch (_) {}
  }
  return Object.fromEntries(symbols.map((s) => [s, priceCache.map[s] ?? null]));
}

/**
 * Scan every active Binance USDT-M perpetual on the selected timeframes; keep only TODAY's 5:30 AM
 * (00:00 UTC) candle signals, then track whether price has touched EMA 200 since.
 */
export async function runScan(source = 'cron') {
  const st = await loadState();
  const now = Date.now();
  if (st.running && st.runStartedAt && now - st.runStartedAt < 5 * 60000) return { skipped: 'already running' };
  await saveState({ running: true, runStartedAt: now, lastSource: source });
  try {
    const tfs = (st.timeframes || ['1h']).filter((t) => TF_OPTIONS[t]).slice(0, MAX_TFS);
    const dayStart = dayStartUtc();
    // a TF only has a usable signal once today's 00:00 UTC candle of that TF has closed
    const activeTfs = tfs.filter((t) => dayStart + TF_OPTIONS[t] <= now);
    const [info, tick] = await Promise.all([api('/fapi/v1/exchangeInfo', 1), api('/fapi/v1/ticker/24hr', 40)]);
    const ok = new Set(info.symbols.filter((s) => s.status === 'TRADING' && s.contractType === 'PERPETUAL' && s.quoteAsset === 'USDT').map((s) => s.symbol));
    const syms = tick.filter((t) => ok.has(t.symbol)).sort((a, b) => +b.quoteVolume - +a.quoteVolume).map((t) => t.symbol);
    const prev = new Map((st.dayStart === dayStart ? st.signals || [] : []).map((s) => [`${s.sym}|${s.tf}`, s]));
    const jobs = [];
    for (const tf of activeTfs) for (const sym of syms) jobs.push([sym, tf]);
    const found = [];
    let scanned = 0, failed = 0, i = 0, partial = false;
    await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
      while (i < jobs.length) {
        if (Date.now() - now > BUDGET_MS) { partial = true; return; }
        const [sym, tf] = jobs[i++];
        try {
          const d = await api(`/fapi/v1/klines?symbol=${sym}&interval=${tf}&limit=${KLINE_LIMIT}`, 5);
          const bars = d.filter((r) => r[6] < Date.now()).map((r) => ({ t: r[0], o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5] }));
          if (bars.length >= 250) {
            const sigs = findSignals(bars, true).filter((s) => bars[s.i].t >= dayStart);
            if (sigs.length) {
              const e200 = emaArr(bars.map((b) => b.c), 200);
              for (const s of sigs) {
                let touchedAt = null;
                for (let j = s.i + 1; j < bars.length; j++) if (bars[j].h >= e200[j]) { touchedAt = bars[j].t; break; }
                found.push({ sym, tf, signalCandle: bars[s.i].t, entryTs: bars[s.i].t + TF_OPTIONS[tf], info: s.info || '', ema200: e200[bars.length - 1], touchedAt });
              }
            }
          }
          scanned++;
        } catch (e) { failed++; }
      }
    }));
    // live price check at the end of the run (catches a touch inside the still-open candle)
    const prices = await livePrices(found.map((s) => s.sym), 0);
    const nowTs = Date.now();
    const signals = found.map((s) => {
      const p = prev.get(`${s.sym}|${s.tf}`);
      const touched = !!(s.touchedAt || (prices[s.sym] != null && prices[s.sym] >= s.ema200) || p?.touched);
      return {
        ...s,
        firstSeen: p?.firstSeen || nowTs,
        touched,
        touchedAt: p?.touchedAt || s.touchedAt || (touched ? nowTs : null),
        detectedAt: p?.detectedAt || (touched ? nowTs : null),
        preTouched: p ? !!p.preTouched : touched,   // already touched when first seen → never auto-sold
      };
    });
    // keep earlier-found signals of TFs not re-scanned this run (e.g. time budget hit)
    if (partial) for (const [k, p] of prev) if (!signals.some((s) => `${s.sym}|${s.tf}` === k)) signals.push(p);
    signals.sort((a, b) => b.firstSeen - a.firstSeen);
    const newCount = signals.filter((s) => !prev.has(`${s.sym}|${s.tf}`)).length;
    const end = Date.now();
    const saved = await saveState({
      running: false, signals, dayStart, lastRunAt: end, durationMs: end - now, scanned, failed,
      total: jobs.length, newCount, lastError: null, partial, nextRunAt: now + INTERVAL_MIN * 60000,
    });
    try { await runAutoSell(saved.signals); } catch (e) { console.error('[breaker530 autoSell]', e); }
    return saved;
  } catch (e) {
    await saveState({ running: false, lastError: String(e.message || e), lastRunAt: Date.now(), nextRunAt: now + INTERVAL_MIN * 60000 });
    throw e;
  }
}
