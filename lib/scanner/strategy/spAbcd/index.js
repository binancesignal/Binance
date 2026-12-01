/**
 * SP Breaker + AB=CD — standalone strategy (not part of Harmonic).
 * Reuses only: coin universe / chunk scan plumbing + chart annotation shape.
 */
import { calcATR, findSwings, calcEMASeries } from '../../indicators.js';
import { detectBreakers } from '../harmonicScan/breakerBlock.js';
import { scanLifecycle } from '../harmonicScan/extraStrategies.js';
import { SP_ABCD_DEFAULTS, normalizeSpAbcdConfig } from './config.js';

export { SP_ABCD_DEFAULTS, normalizeSpAbcdConfig };

const finite = (n) => Number.isFinite(+n);
const r8 = (n) => +(+n).toFixed(8);
const ratioAbs = (a, b) => (Math.abs(b) > 1e-12 ? Math.abs(a) / Math.abs(b) : 0);

function cTouchesZone(c, top, bot) {
  if (!c) return false;
  const zoneTop = Math.max(+top, +bot);
  const zoneBot = Math.min(+top, +bot);
  const hi = +c.high;
  const lo = +c.low;
  return lo <= zoneTop && hi >= zoneBot;
}

/**
 * SP breaker: OB source (obBar) in AB or BC; born (break) not after C; C touches zone.
 * Fallback: opposing candle body in A..C that C touches.
 */
function findSpBreaker(breakers, A, B, C, candles, { allowFallback = false } = {}) {
  const aI = A.i;
  const cI = C.i;
  const candidates = [];

  for (const br of breakers || []) {
    const src = br.obBar ?? br.sourceBar ?? br.bar;
    const born = br.bornBar ?? br.breakBar;
    if (src == null) continue;
    if (src < aI - 1 || src > cI) continue;
    if (born != null && born > cI) continue;
    const top = +br.top;
    const bot = +br.bot;
    if (!finite(top) || !finite(bot)) continue;
    if (!cTouchesZone(candles[cI], top, bot)) continue;
    candidates.push({
      top: Math.max(top, bot),
      bot: Math.min(top, bot),
      quality: +(br.quality || 50),
      obBar: src,
      bornBar: born,
      side: br.side || (br.isBull ? 'BULL' : 'BEAR'),
      fromEngine: true,
    });
  }

  if (!candidates.length && allowFallback) {
    // Fallback order-block style: candle in A..C whose range C touches (loose — off by default)
    for (let k = aI; k <= cI; k++) {
      const bar = candles[k];
      if (!bar) continue;
      const top = +bar.high;
      const bot = +bar.low;
      if (!cTouchesZone(candles[cI], top, bot)) continue;
      // prefer opposing colour vs AB direction
      const bearish = +bar.close < +bar.open;
      const bullish = +bar.close > +bar.open;
      candidates.push({
        top,
        bot,
        quality: 40 + (k === cI ? 0 : 5),
        obBar: k,
        bornBar: k,
        side: bearish ? 'BEAR' : bullish ? 'BULL' : 'NA',
        fromEngine: false,
      });
    }
  }

  if (!candidates.length) return null;
  candidates.sort((a, b) => {
    if (b.quality !== a.quality) return b.quality - a.quality;
    return (b.obBar || 0) - (a.obBar || 0);
  });
  return candidates[0];
}

/**
 * FIRST fast × slow EMA cross that forms AFTER the given index (user rule: after D, never between C and D).
 * @returns {null | {i, frac, price, type:'GOLDEN'|'DEATH', time}}
 */
export function findEmaCrossAfter(emaFast, emaSlow, candles, afterIdx) {
  if (afterIdx == null || afterIdx < 0) return null;
  for (let j = afterIdx + 1; j < candles.length; j++) {
    const f0 = emaFast[j - 1], s0 = emaSlow[j - 1], f1 = emaFast[j], s1 = emaSlow[j];
    if (![f0, s0, f1, s1].every((v) => Number.isFinite(+v))) continue;
    const d0 = f0 - s0;
    const d1 = f1 - s1;
    const crossed = (d0 < 0 && d1 >= 0) || (d0 > 0 && d1 <= 0);
    if (!crossed || d0 === d1) continue;
    const t = d0 / (d0 - d1);
    const price = s0 + t * (s1 - s0);
    return {
      i: j,
      frac: t - 1,
      price,
      type: d1 > d0 ? 'GOLDEN' : 'DEATH',
      time: candles[j].time,
    };
  }
  return null;
}

/** @deprecated use findEmaCrossAfter — kept for any external imports */
export function findEmaCrossAfterC(emaFast, emaSlow, candles, cIdx, { pad = 0 } = {}) {
  const x = findEmaCrossAfter(emaFast, emaSlow, candles, cIdx);
  if (!x) return null;
  const C = candles[cIdx];
  return { ...x, inside: C ? x.price >= +C.low - pad && x.price <= +C.high + pad : false };
}

/**
 * Classic opposing-candle order block between fromIdx..toIdx (fallback when engine has none).
 * Bullish OB = last bearish candle before upward displacement.
 * Bearish OB = last bullish candle before downward displacement.
 */
function scanLocalOrderBlocks(candles, fromIdx, toIdx, atr) {
  const out = [];
  const lo = Math.max(1, fromIdx | 0);
  const hi = Math.min(candles.length - 2, toIdx | 0);
  for (let i = lo; i <= hi; i++) {
    const c = candles[i];
    const bull = +c.close > +c.open;
    const bear = +c.close < +c.open;
    if (!bull && !bear) continue;
    // look ahead for displacement of the opposite colour
    let disp = 0;
    for (let j = 1; j <= 5 && i + j < candles.length; j++) {
      const n = candles[i + j];
      if (bear && +n.close > +n.open) disp += +n.close - +n.open;
      if (bull && +n.close < +n.open) disp += +n.open - +n.close;
    }
    if (disp < atr * 0.8) continue;
    const top = +c.high;
    const bot = +c.low;
    // mitigated?
    let mitigated = false;
    for (let k = i + 1; k < candles.length; k++) {
      if (bear && +candles[k].close < bot) { mitigated = true; break; }
      if (bull && +candles[k].close > top) { mitigated = true; break; }
    }
    if (mitigated) continue;
    out.push({
      top,
      bot,
      mid: (top + bot) / 2,
      quality: 45 + Math.min(20, (disp / atr) * 8),
      obBar: i,
      bornBar: i,
      side: bear ? 'BULL' : 'BEAR', // bearish candle → bullish (demand) OB; bullish candle → bearish (supply) OB
      isBull: !!bear,
      fromEngine: false,
      source: 'local_ob',
    });
  }
  return out;
}

/**
 * After A is broken in the reversal direction, find the nearest REAL breaker/OB for entry.
 *
 * User rules:
 *  - Up ABCD (D = low, LONG)  → BUY / demand (bullish) breaker → long entry at mid, TP = A
 *  - Down ABCD (D = high, SHORT) → SELL / supply (bearish) breaker → short entry at mid, TP = A
 *
 * Prefer engine breakers; fall back to local opposing-candle OBs so the zone is always a real candle range
 * that can be drawn on the chart (matches what you see on TradingView OB/breaker indicators).
 */
function findEntryBreaker(breakers, A, D, candles, isLong, atr, cfg) {
  const aPrice = +A.price;
  let aBreakIdx = -1;
  for (let j = D.i + 1; j < candles.length; j++) {
    const c = candles[j];
    if (isLong && +c.close > aPrice) { aBreakIdx = j; break; }
    if (!isLong && +c.close < aPrice) { aBreakIdx = j; break; }
  }
  if (aBreakIdx < 0) return { aBroken: false, breaker: null };

  // Merge engine breakers + local OBs in the A→D (and a bit after) window
  const pool = [];
  for (const br of breakers || []) {
    const top = +br.top;
    const bot = +br.bot;
    if (!finite(top) || !finite(bot)) continue;
    const hi = Math.max(top, bot);
    const lo = Math.min(top, bot);
    const src = br.obBar ?? br.sourceBar ?? br.bar ?? 0;
    const isBull = br.isBull === true || br.side === 'BULL' || br.side === 'bullish';
    const isBear = br.isBull === false || br.side === 'BEAR' || br.side === 'bearish';
    pool.push({
      top: hi,
      bot: lo,
      mid: (hi + lo) / 2,
      quality: +(br.quality || br.score || 50),
      obBar: src,
      bornBar: br.bornBar ?? br.breakBar ?? src,
      side: isBull ? 'BULL' : isBear ? 'BEAR' : (isLong ? 'BULL' : 'BEAR'),
      isBull: !!isBull,
      fromEngine: true,
      source: 'engine',
    });
  }
  // Local OBs from structure window (A to a few bars after A-break) — only unmitigated
  const local = scanLocalOrderBlocks(candles, Math.max(0, A.i - 2), aBreakIdx + 3, atr);
  for (const ob of local) pool.push(ob);

  // Need BUY block for LONG, SELL block for SHORT
  const wantBull = isLong; // long → demand/bullish OB
  const candidates = [];
  for (const br of pool) {
    const isBull = br.isBull === true || br.side === 'BULL';
    if (wantBull && !isBull) continue;
    if (!wantBull && isBull) continue;
    // zone should sit on the pullback side relative to the A-break move
    // LONG (price above A): demand zone at or below current path / near A
    // SHORT (price below A): supply zone at or above current path / near A
    if (isLong && br.top < aPrice * 0.998) {
      // still valid — demand below A for pullback long after spike through A
    } else if (!isLong && br.bot > aPrice * 1.002) {
      // supply above A for pullback short
    }
    // must not be fully on the wrong side of the whole move from D
    const dPrice = +D.price;
    if (isLong && br.bot > Math.max(aPrice, dPrice) + atr * 0.5) continue;
    if (!isLong && br.top < Math.min(aPrice, dPrice) - atr * 0.5) continue;

    const dist = isLong
      ? Math.abs(br.mid - aPrice)
      : Math.abs(br.mid - aPrice);
    candidates.push({ ...br, dist });
  }

  if (!candidates.length) return { aBroken: true, aBreakIdx, breaker: null };

  // Prefer engine breakers, then nearest to A, then higher quality
  candidates.sort((a, b) => {
    if (!!b.fromEngine !== !!a.fromEngine) return b.fromEngine ? 1 : -1;
    if (Math.abs(a.dist - b.dist) > atr * 0.05) return a.dist - b.dist;
    return (b.quality || 0) - (a.quality || 0);
  });
  return { aBroken: true, aBreakIdx, breaker: candidates[0] };
}

function trendFromEma(A, B, C, D, emaAt) {
  if (!finite(emaAt)) return { trend: null, reject: true };
  const prices = [A.price, B.price, C.price, D.price];
  const mid = prices.reduce((s, p) => s + p, 0) / 4;
  const hi = Math.max(...prices);
  const lo = Math.min(...prices);
  // soft touch: only reject if mid is within 0.15% of EMA (true straddle)
  const span = Math.max(hi - lo, Math.abs(mid) * 0.001);
  const touchesHard = lo < emaAt && hi > emaAt && Math.abs(mid - emaAt) < span * 0.15;
  if (touchesHard) return { trend: null, reject: true, ema: emaAt };
  const trend = mid < emaAt ? 'DOWN' : 'UP';
  return { trend, reject: false, ema: emaAt, mid };
}

function classifyStatus(price, entry, cfg) {
  if (!(price > 0) || !(entry > 0)) return 'WATCHING';
  const distPct = (Math.abs(price - entry) / entry) * 100;
  if (distPct <= cfg.readyProximityPercent) return 'ENTRY_READY';
  if (distPct <= cfg.watchingProximityPercent) return 'WATCHING';
  return 'WAITING';
}

/**
 * @returns {Array} board-compatible events
 */
function spTheory({ isLong, abUp, trend, bcR, cdBc, cdAb, sp, emaCross, cfg, aBroken }) {
  const parts = [];
  parts.push(
    `AB=CD built ${abUp ? 'UPWARD (A low → B high → C higher low → D higher high)' : 'DOWNWARD (A high → B low → C lower high → D lower low)'}; BC/AB = ${(bcR * 100).toFixed(0)} %, CD/BC = ${(cdBc || 0).toFixed(2)} (TV-style).`
  );
  parts.push(
    `EMA cross must form AFTER D (crosses between C and D are ignored). ${emaCross ? 'Cross found after D.' : 'Waiting for cross after D.'}`
  );
  parts.push(
    `After D, price must reverse and break A → then entry at the mid of the nearest breaker block in the path. ${aBroken ? 'A is broken.' : 'Waiting for A break.'} ${sp ? 'Entry breaker located.' : 'No entry breaker yet.'}`
  );
  parts.push(
    `After D the price moved ${abUp ? 'down' : 'up'} and never took D out again.`
  );
  if (emaCross) {
    parts.push(
      `First EMA${cfg.emaCrossFastPeriod} × EMA${cfg.emaCrossSlowPeriod} ${emaCross.type === 'GOLDEN' ? 'golden' : 'death'} cross after D @ ${r8(emaCross.price)}.`
    );
  }
  if (sp) {
    const side = isLong ? 'BUY/demand' : 'SELL/supply';
    parts.push(
      `Entry = mid of ${side} breaker (${r8(sp.bot || sp.mid)}–${r8(sp.top || sp.mid)}); SL outside the block; TP1 = A. Direction: ${isLong ? 'LONG (up ABCD)' : 'SHORT (down ABCD)'}.`
    );
  } else {
    parts.push(`Waiting for A break + nearest ${isLong ? 'buy' : 'sell'} breaker block for entry. TP will be A.`);
  }
  return parts.join(' ');
}

export const emptySpDiag = () => ({
  windows: 0, swingSets: 0, shapeOk: 0, dReversal: 0, crossAfterC: 0, emaCrossAtC: 0, trendOk: 0, spBreaker: 0, listed: 0,
});
export function mergeSpDiag(a, b) {
  const out = { ...emptySpDiag(), ...(a || {}) };
  for (const k of Object.keys(emptySpDiag())) out[k] = (out[k] || 0) + ((b && b[k]) || 0);
  return out;
}

/**
 * @returns {Array} board-compatible events
 */
export function findSpAbcdEvents(candles, opts = {}) {
  const cfg = normalizeSpAbcdConfig({ ...opts, enabled: true });
  const d = opts.diag || null;
  const list = (Array.isArray(candles) ? candles : []).filter(
    (c) => finite(c?.high) && finite(c?.low) && finite(c?.close)
  );
  if (list.length < 60) return [];
  if (d) d.windows += 1;

  const atr = calcATR(list, 14) || list[list.length - 1].close * 0.01;
  const emaSeries = opts.emaSlowSeries || calcEMASeries(list, cfg.emaPeriod) || [];
  const emaFastSeries = cfg.requireEmaCross ? opts.emaFastSeries || calcEMASeries(list, cfg.emaCrossFastPeriod) || [] : [];
  const emaCrossSlowSeries = cfg.requireEmaCross ? opts.emaCrossSlowSeries || calcEMASeries(list, cfg.emaCrossSlowPeriod) || [] : [];
  const swings = findSwings(list, cfg.swingLeft, cfg.swingRight) || [];
  if (swings.length < 4) return [];

  let breakers = opts.breakers || [];
  if (!opts.breakers) {
    try {
      breakers = detectBreakers(list, { ...(opts.breakerCfg || {}), keepAll: true }) || [];
    } catch (_) {
      breakers = [];
    }
  }

  const out = [];
  const lastI = list.length - 1;
  const price = +list[lastI].close;

  for (let i = 0; i < swings.length - 3; i++) {
    const A = swings[i];
    const B = swings[i + 1];
    const C = swings[i + 2];
    const D = swings[i + 3];
    if (!A || !B || !C || !D) continue;
    if (A.type === B.type || B.type === C.type || C.type === D.type) continue;
    const span = D.i - A.i;
    if (span < cfg.minPatternBars || span > cfg.maxPatternBars) continue;
    if (lastI - D.i > cfg.maxDAgeBars) continue;
    if (d) d.swingSets += 1;

    const ab = B.price - A.price;
    const bc = C.price - B.price;
    const cd = D.price - C.price;
    if (!ab || !bc || !cd) continue;
    if (Math.sign(bc) === Math.sign(ab)) continue;
    if (Math.sign(cd) !== Math.sign(ab)) continue;

    const abLen = Math.abs(ab);
    const bcLen = Math.abs(bc);
    const cdLen = Math.abs(cd);
    if (abLen < atr * cfg.minLegATR) continue;
    if (bcLen < atr * cfg.minLegATR * 0.3) continue;
    if (cdLen < atr * cfg.minLegATR * 0.4) continue;

    const bcR = ratioAbs(bc, ab);
    if (bcR < cfg.bcMin || bcR > cfg.bcMax) continue;
    // Match TradingView: CD is measured as extension of BC (cd / bc), not of AB
    const cdBc = ratioAbs(cd, bc);
    if (cdBc < (cfg.cdBcMin ?? 1.13) || cdBc > (cfg.cdBcMax ?? 1.618)) continue;
    const cdAb = ratioAbs(cd, ab); // still computed for scoring / display
    if (d) d.shapeOk += 1;

    const abUp = ab > 0; // up-built (D is a HIGH) → price must fall away from D; down-built (D is a LOW) → must rise

    // D rule: after D is marked price must have moved AWAY from D and never taken D out again
    const after = list.slice(D.i + 1);
    const dIsHigh = D.type === 'H';
    if (!after.length) continue;
    const dBrokenAgain = after.some((c) => (dIsHigh ? +c.high > D.price : +c.low < D.price));
    if (dBrokenAgain) continue; // price kept going the old way after D → wrong
    let away = 0;
    for (const c of after) away = Math.max(away, dIsHigh ? D.price - +c.low : +c.high - D.price);
    if (away < atr * cfg.dReversalMinATR) continue;
    if (d) d.dReversal += 1;

    // Direction from pattern build: down-built (D low) → LONG after A break; up-built (D high) → SHORT
    const isLong = !abUp;
    const direction = isLong ? 'LONG' : 'SHORT';
    const trend = isLong ? 'DOWN' : 'UP';

    let emaCross = null;
    if (cfg.requireEmaCross) {
      // User rule: EMA cross must form AFTER D (ignore any cross between C and D)
      emaCross = findEmaCrossAfter(emaFastSeries, emaCrossSlowSeries, list, D.i);
      if (!emaCross) continue;
      if (d) d.crossAfterC += 1; // funnel key kept for UI
      if (d) d.emaCrossAtC += 1;
      if (d) d.trendOk += 1;
    } else {
      const emaAt = emaSeries[D.i] ?? emaSeries[emaSeries.length - 1];
      const tr = trendFromEma(A, B, C, D, emaAt);
      if (tr.reject || !tr.trend) continue;
      if (d) d.trendOk += 1;
    }

    // SP breaker is optional for listing (user: do not require C to pass through a breaker)
    const spAtC = findSpBreaker(breakers, A, B, C, list, { allowFallback: cfg.allowFallbackZone });
    if (cfg.requireSpBreaker && !spAtC) continue;
    if (spAtC && d) d.spBreaker += 1;

    // Entry zone = nearest breaker AFTER A is broken in the reversal direction
    const entryInfo = findEntryBreaker(breakers, A, D, list, isLong, atr, cfg);
    const aBroken = !!(entryInfo && entryInfo.aBroken);
    const entryBr = entryInfo && entryInfo.breaker;

    // User: Up ABCD → buy breaker → buy entry; Down ABCD → sell breaker → sell entry
    // TP always back to A. Entry = mid of breaker. SL = outside breaker.
    let entry, sl, plan, status;
    if (entryBr) {
      entry = entryBr.mid;
      const height = Math.max(1e-12, entryBr.top - entryBr.bot);
      const slBuf = atr * cfg.slBufferATR + height * cfg.slBufferPctOfHeight;
      // LONG (buy block): SL below block; SHORT (sell block): SL above block
      sl = isLong ? entryBr.bot - slBuf : entryBr.top + slBuf;
      const risk = Math.abs(entry - sl) || atr;
      // TP1 = A (user rule). Extra TPs beyond A by R multiples if room.
      const tp1 = +A.price;
      const beyond = Math.abs(tp1 - entry);
      const tp2 = isLong ? tp1 + beyond * 0.5 : tp1 - beyond * 0.5;
      const tp3 = isLong ? tp1 + beyond * 1.0 : tp1 - beyond * 1.0;
      plan = {
        entry: r8(entry),
        sl: r8(sl),
        tp1: r8(tp1),
        tp2: r8(tp2),
        tp3: r8(tp3),
        tpNote: 'TP1 = A',
      };
      const rr = (tp) => +(Math.abs(tp - entry) / risk).toFixed(2);
      Object.assign(plan, { rr1: rr(tp1), rr2: rr(tp2), rr3: rr(tp3) });
      status = classifyStatus(price, entry, cfg);
    } else if (aBroken) {
      entry = null;
      sl = null;
      plan = null;
      status = 'WATCHING';
    } else {
      entry = null;
      sl = null;
      plan = null;
      status = 'WAITING';
    }

    let score = 52;
    const cdBcTarget = 1.27;
    score += Math.max(0, 22 - Math.abs(cdBc - cdBcTarget) * 40);
    if (spAtC && spAtC.fromEngine) score += 6;
    if (entryBr) score += 12;
    score += 8;
    if (emaCross) score += 6;
    if (aBroken) score += 4;
    score = Math.round(Math.min(98, Math.max(0, score)));
    if (score < cfg.minScore) continue;

    const symbol = opts.symbol || '';
    const tf = opts.tf || '';
    const id = ['SPABCD', symbol, tf, direction, A.time || A.i, C.time || C.i, D.time || D.i].join('|');
    const pt = (q, label) => ({ label, i: q.i, price: r8(q.price), time: q.time });
    const crossOut = emaCross ? { time: emaCross.time, price: r8(emaCross.price), type: emaCross.type, i: emaCross.i, frac: emaCross.frac, fastPeriod: cfg.emaCrossFastPeriod, slowPeriod: cfg.emaCrossSlowPeriod } : null;

    const entryBrOut = entryBr
      ? { top: r8(entryBr.top), bot: r8(entryBr.bot), mid: r8(entryBr.mid), quality: entryBr.quality, side: entryBr.side, obBar: entryBr.obBar }
      : null;
    const spAtCOut = spAtC
      ? { top: r8(spAtC.top), bot: r8(spAtC.bot), quality: spAtC.quality, obBar: spAtC.obBar, bornBar: spAtC.bornBar, side: spAtC.side, fromEngine: !!spAtC.fromEngine }
      : null;

    const ev = {
      id,
      symbol,
      tf,
      strategy: 'ABCD_SP',
      family: 'SP_ABCD',
      label: 'AB=CD + EMA cross (entry on breaker after A)',
      kind: 'STRATEGY',
      direction,
      entryMode: entryBr ? 'breaker_mid' : 'wait_a_break',
      status,
      aBroken,
      invalidBelow: isLong && sl != null ? r8(sl) : null,
      invalidAbove: !isLong && sl != null ? r8(sl) : null,
      score,
      entry: entry != null ? r8(entry) : null,
      przLow: entryBr ? r8(entryBr.bot) : null,
      przHigh: entryBr ? r8(entryBr.top) : null,
      X: { price: r8(A.price), time: A.time, i: A.i },
      A: { price: r8(A.price), time: A.time, i: A.i },
      B: { price: r8(B.price), time: B.time, i: B.i },
      C: { price: r8(C.price), time: C.time, i: C.i },
      D: { price: r8(D.price), time: D.time, i: D.i },
      points: [pt(A, 'A'), pt(B, 'B'), pt(C, 'C'), pt(D, 'D')],
      time: D.time,
      index: D.i,
      plan: plan || null,
      sl: sl != null ? r8(sl) : null,
      tp1: plan ? plan.tp1 : null,
      tp2: plan ? plan.tp2 : null,
      tp3: plan ? plan.tp3 : null,
      ratios: { bcAb: r8(bcR), cdBc: r8(cdBc), cdAb: r8(cdAb) },
      trend,
      ema200: finite(emaSeries[lastI]) ? r8(emaSeries[lastI]) : null,
      emaFast: cfg.requireEmaCross && finite(emaFastSeries[lastI]) ? r8(emaFastSeries[lastI]) : null,
      emaSlow: cfg.requireEmaCross && finite(emaCrossSlowSeries[lastI]) ? r8(emaCrossSlowSeries[lastI]) : null,
      emaFastPeriod: cfg.emaCrossFastPeriod,
      emaSlowPeriod: cfg.emaCrossSlowPeriod,
      emaCross: crossOut,
      // entry breaker (after A break) — this is the trade zone
      entryBreaker: entryBrOut,
      // optional C-touch breaker (drawn if present, not required)
      spBreaker: spAtCOut,
      theory: spTheory({ isLong, abUp, trend, bcR, cdBc, cdAb, sp: entryBr || spAtC, emaCross, cfg, aBroken }),
      metadata: {
        strategy: 'sp_abcd',
        strategyName: 'AB=CD + EMA cross',
        pattern: 'SP_ABCD',
        trend,
        aBroken,
        hasEntryBreaker: !!entryBr,
        emaCross: crossOut,
      },
    };
    const life = plan
      ? scanLifecycle(list, D.i + 1, ev, cfg.readyProximityPercent)
      : { stage: status, bucket: status === 'WATCHING' ? 'watching' : 'waiting' };
    out.push({
      ...ev,
      ...life,
      price: r8(price),
      marketPrice: r8(price),
      marketTime: list[lastI].time,
    });
    if (d) d.listed += 1;
  }

  const byKey = new Map();
  for (const e of out) {
    const k = `${e.symbol}|${e.tf}|${e.direction}|${e.C?.time || e.C?.i}`;
    const prev = byKey.get(k);
    if (!prev || e.score > prev.score) byKey.set(k, e);
  }
  return [...byKey.values()].sort((a, b) => b.score - a.score);
}

export function runSpAbcdStrategy({ symbol, tf, candles, config = {}, diag, hooks = {} }) {
  return findSpAbcdEvents(candles, {
    ...normalizeSpAbcdConfig({ ...config, enabled: true }),
    symbol,
    tf,
    breakerCfg: config.breakerCfg,
    diag,
    ...hooks, // tests: breakers / emaFastSeries / emaSlowSeries
  });
}
