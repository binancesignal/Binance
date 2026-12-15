/**
 * SP Breaker + AB=CD — standalone strategy (not part of Harmonic).
 * Reuses only: coin universe / chunk scan plumbing + chart annotation shape.
 */
import { calcATR, findSwings, calcEMASeries } from '../../indicators.js';
import { detectBreakers } from '../harmonicScan/breakerBlock.js';
import { scanLifecycle, abcdPatterns } from '../harmonicScan/extraStrategies.js';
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
 * ENTRY BLOCK: after price passed A, the NEAREST breaker block beyond A on the trade side:
 *   LONG  (up-built ABCD, price fell through A) → a BUY (bullish) breaker block at / below A
 *   SHORT (down-built ABCD, price rose through A) → a SELL (bearish) breaker block at / above A
 * The block must already exist when A was broken. Entry = middle of the block, SL = its far edge.
 */
function findEntryBlock(breakers, aLevel, isLong, breakIdx) {
  const out = [];
  for (const br of breakers || []) {
    if (!!br.isBull !== isLong) continue; // LONG ↔ bullish block, SHORT ↔ bearish block
    const top = +br.top;
    const bot = +br.bot;
    if (!finite(top) || !finite(bot)) continue;
    const hi = Math.max(top, bot);
    const lo = Math.min(top, bot);
    const born = br.bornBar ?? br.breakBar;
    if (born != null && born > breakIdx) continue; // formed after A was broken → not "found" yet
    const mid = (hi + lo) / 2;
    if (isLong ? mid > aLevel : mid < aLevel) continue; // must lie beyond A (below A for LONG, above A for SHORT)
    out.push({
      top: hi,
      bot: lo,
      mid,
      quality: +(br.quality || 50),
      obBar: br.obBar ?? br.sourceBar ?? br.bar ?? null,
      bornBar: born ?? null,
      side: br.side || (br.isBull ? 'BULL' : 'BEAR'),
      dist: Math.abs(mid - aLevel),
    });
  }
  if (!out.length) return null;
  out.sort((x, y) => x.dist - y.dist || y.quality - x.quality); // nearest first
  return out[0];
}

/**
 * The FIRST fast × slow EMA cross that forms AFTER the C candle, and whether its price lies inside the C candle's range.
 *  - crosses at or before C are ignored (the EMA lines are only judged once C exists)
 *  - only the first cross after C counts; a later one inside C's range does not rescue a first one outside it
 * @returns {null | {i, frac, price, type:'GOLDEN'|'DEATH', time, inside:boolean}}  null = no cross after C yet
 */
export function findEmaCrossAfterC(emaFast, emaSlow, candles, cIdx, { pad = 0 } = {}) {
  const C = candles[cIdx];
  if (!C) return null;
  for (let j = cIdx + 1; j < candles.length; j++) {
    const f0 = emaFast[j - 1], s0 = emaSlow[j - 1], f1 = emaFast[j], s1 = emaSlow[j];
    if (![f0, s0, f1, s1].every((v) => Number.isFinite(+v))) continue;
    const d0 = f0 - s0;
    const d1 = f1 - s1;
    const crossed = (d0 < 0 && d1 >= 0) || (d0 > 0 && d1 <= 0);
    if (!crossed || d0 === d1) continue;
    const t = d0 / (d0 - d1); // 0..1 between bar j-1 and bar j
    const price = s0 + t * (s1 - s0);
    return {
      i: j,
      frac: t - 1, // the dot sits between candle j-1 and j
      price,
      type: d1 > d0 ? 'GOLDEN' : 'DEATH',
      time: candles[j].time,
      inside: price >= +C.low - pad && price <= +C.high + pad,
    };
  }
  return null;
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
function spTheory({ isLong, abUp, bcR, cdBc, block, emaCross, cfg, trend }) {
  const parts = [];
  parts.push(
    `ABCD built ${abUp ? 'UPWARD (A low → B high → C higher low → D higher high)' : 'DOWNWARD (A high → B low → C lower high → D lower low)'}; BC/AB = ${(bcR * 100).toFixed(0)} %, CD/BC = ${cdBc.toFixed(2)} (same rules as the TradingView ABCD indicator).`
  );
  parts.push(`After D the market reversed ${abUp ? 'down' : 'up'} and never took D out again.`);
  if (emaCross) {
    parts.push(
      `The first EMA${cfg.emaCrossFastPeriod} × EMA${cfg.emaCrossSlowPeriod} ${emaCross.type === 'GOLDEN' ? 'golden' : 'death'} cross formed AFTER D (not between C and D) and sits inside the C candle's range (price ${r8(emaCross.price)}).`
    );
  } else {
    parts.push(`Trend by EMA${cfg.emaPeriod}: ${trend}.`);
  }
  parts.push(
    `Then price passed A (${cfg.aBreakMode === 'wick' ? 'wick' : 'close'}) — the setup is WATCHING. The nearest ${isLong ? 'BUY breaker block below' : 'SELL breaker block above'} A is the entry: entry = middle of that block, stop = ${isLong ? 'its bottom' : 'its top'} edge.`
  );
  return parts.join(' ');
}

export const emptySpDiag = () => ({
  windows: 0, swingSets: 0, shapeOk: 0, dReversal: 0, crossAfterC: 0, crossAfterD: 0, emaCrossAtC: 0, trendOk: 0, aBroken: 0, entryBlock: 0, listed: 0,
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
  // ABCD = the TradingView indicator's own detection (zigzag pivots 5/5, BC/AB 0.5–0.886, CD/BC 1.13–1.618, AB ≥ 1.5 ATR)
  const pine = abcdPatterns(list, {
    swingLeft: cfg.swingLeft,
    swingRight: cfg.swingRight,
    bcMin: cfg.bcMin,
    bcMax: cfg.bcMax,
    cdMin: cfg.cdBcMin,
    cdMax: cfg.cdBcMax,
    minLegAtr: cfg.minLegATR,
  });
  if (!pine.length) return [];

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

  const seenPat = new Set();
  for (const pat of pine) {
    const toSw = (q) => ({ i: q.b, price: q.v, type: q.h ? 'H' : 'L', time: list[q.b].time });
    const A = toSw(pat.A);
    const B = toSw(pat.B);
    const C = toSw(pat.C);
    const D = toSw(pat.D);
    const key = `${A.i}|${B.i}|${C.i}|${D.i}`;
    if (seenPat.has(key)) continue;
    seenPat.add(key);
    const span = D.i - A.i;
    if (span < cfg.minPatternBars || span > cfg.maxPatternBars) continue;
    if (lastI - D.i > cfg.maxDAgeBars) continue;
    if (d) d.swingSets += 1;

    const ab = B.price - A.price;
    const bc = C.price - B.price;
    const cd = D.price - C.price;
    const bcR = pat.bcR; // BC / AB  (TradingView ratio)
    const cdBc = pat.cdR; // CD / BC  (TradingView ratio)
    const cdAb = ratioAbs(cd, ab);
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

    let trend;
    let emaCross = null;
    if (cfg.requireEmaCross) {
      // EMA cross rule: the FIRST cross after the C candle must be inside the C candle's price range
      emaCross = findEmaCrossAfterC(emaFastSeries, emaCrossSlowSeries, list, C.i, { pad: atr * cfg.emaCrossPadATR });
      if (!emaCross) continue; // no cross after C yet
      if (d) d.crossAfterC += 1;
      if (emaCross.i <= D.i) continue; // the cross came BETWEEN C and D → not taken (it must form after D)
      if (d) d.crossAfterD += 1;
      if (!emaCross.inside) continue; // first cross after C is somewhere else (e.g. at B's level)
      if (d) d.emaCrossAtC += 1;
      trend = abUp ? 'DOWN' : 'UP'; // up-built → LONG (counter-trend leg), down-built → SHORT
      if (d) d.trendOk += 1;
    } else {
      const emaAt = emaSeries[D.i] ?? emaSeries[emaSeries.length - 1];
      const tr = trendFromEma(A, B, C, D, emaAt);
      if (tr.reject || !tr.trend) continue;
      trend = tr.trend;
      // DOWN trend → need up-built AB=CD; UP trend → need down-built
      if (trend === 'DOWN' && !abUp) continue;
      if (trend === 'UP' && abUp) continue;
      if (d) d.trendOk += 1;
    }

    const direction = trend === 'DOWN' ? 'LONG' : 'SHORT';
    const isLong = direction === 'LONG';

    // After D the market must reverse and PASS A (after the EMA cross). Only then the setup exists (WATCHING).
    const aLevel = A.price;
    let breakIdx = -1;
    for (let j = Math.max(D.i + 1, cfg.requireEmaCross && emaCross ? emaCross.i : D.i + 1); j < list.length; j++) {
      const c = list[j];
      const passed = isLong
        ? cfg.aBreakMode === 'wick' ? +c.low < aLevel : +c.close < aLevel // up-built: A is a low, price falls through it
        : cfg.aBreakMode === 'wick' ? +c.high > aLevel : +c.close > aLevel; // down-built: A is a high, price rises through it
      if (passed) {
        breakIdx = j;
        break;
      }
    }
    if (breakIdx < 0) continue; // A not passed yet
    if (d) d.aBroken += 1;

    const sp = findEntryBlock(breakers, aLevel, isLong, breakIdx);
    if (!sp) continue; // no breaker block beyond A to use as the entry
    if (d) d.entryBlock += 1;

    const entry = sp.mid; // middle of the breaker block
    const height = Math.max(1e-12, sp.top - sp.bot);
    const slBuf = atr * cfg.slBufferATR + height * cfg.slBufferPctOfHeight;
    // SL = the block's far edge: SHORT → its top, LONG → its bottom
    const sl = isLong ? sp.bot - slBuf : sp.top + slBuf;
    const risk = Math.abs(entry - sl) || atr;
    const tp1 = isLong ? entry + risk * 1.2 : entry - risk * 1.2;
    const tp2 = isLong ? entry + risk * 2.0 : entry - risk * 2.0;
    const tp3 = isLong ? entry + risk * 3.0 : entry - risk * 3.0;
    const plan = { entry: r8(entry), sl: r8(sl), tp1: r8(tp1), tp2: r8(tp2), tp3: r8(tp3) };
    const rr = (tp) => +(Math.abs(tp - entry) / risk).toFixed(2);
    Object.assign(plan, { rr1: rr(tp1), rr2: rr(tp2), rr3: rr(tp3) });

    let score = 52;
    score += Math.max(0, 22 - Math.abs(cdBc - cfg.cdBcTarget) * 45);
    score += 12; // a real breaker block is the entry
    score += 8; // trend / EMA filter passed
    if (emaCross) score += 6; // EMA50 × EMA200 cross inside the C candle
    score = Math.round(Math.min(98, Math.max(0, score)));
    if (score < cfg.minScore) continue;

    const symbol = opts.symbol || '';
    const tf = opts.tf || '';
    const id = ['SPABCD', symbol, tf, direction, A.time || A.i, C.time || C.i, D.time || D.i].join('|');
    const pt = (q, label) => ({ label, i: q.i, price: r8(q.price), time: q.time });
    const crossOut = emaCross ? { time: emaCross.time, price: r8(emaCross.price), type: emaCross.type, i: emaCross.i, frac: emaCross.frac, fastPeriod: cfg.emaCrossFastPeriod, slowPeriod: cfg.emaCrossSlowPeriod } : null;

    const ev = {
      id,
      symbol,
      tf,
      strategy: 'ABCD_SP', // lets the board draw / refresh it (chart, annotations, revalidate)
      family: 'SP_ABCD',
      label: 'ABCD + breaker entry',
      kind: 'STRATEGY',
      direction,
      entryMode: 'touch', // price comes back DOWN/UP to the SP breaker edge
      invalidBelow: isLong ? r8(sl) : null,
      invalidAbove: isLong ? null : r8(sl),
      score,
      entry: r8(entry),
      przLow: r8(sp.bot),
      przHigh: r8(sp.top),
      X: { price: r8(A.price), time: A.time, i: A.i },
      A: { price: r8(A.price), time: A.time, i: A.i },
      B: { price: r8(B.price), time: B.time, i: B.i },
      C: { price: r8(C.price), time: C.time, i: C.i },
      D: { price: r8(D.price), time: D.time, i: D.i },
      points: [pt(A, 'A'), pt(B, 'B'), pt(C, 'C'), pt(D, 'D')],
      time: D.time,
      index: D.i,
      plan,
      sl: r8(sl),
      tp1: r8(tp1),
      tp2: r8(tp2),
      tp3: r8(tp3),
      ratios: { bcAb: r8(bcR), cdBc: r8(cdBc), cdAb: r8(cdAb) },
      trend,
      ema200: finite(emaSeries[lastI]) ? r8(emaSeries[lastI]) : null,
      emaFast: cfg.requireEmaCross && finite(emaFastSeries[lastI]) ? r8(emaFastSeries[lastI]) : null,
      emaSlow: cfg.requireEmaCross && finite(emaCrossSlowSeries[lastI]) ? r8(emaCrossSlowSeries[lastI]) : null,
      emaFastPeriod: cfg.emaCrossFastPeriod,
      emaSlowPeriod: cfg.emaCrossSlowPeriod,
      emaCross: crossOut,
      zoneLabel: 'ENTRY BREAKER',
      spBreaker: {
        top: r8(sp.top),
        bot: r8(sp.bot),
        mid: r8(sp.mid),
        quality: sp.quality,
        obBar: sp.obBar,
        bornBar: sp.bornBar,
        side: sp.side,
      },
      aBreak: { time: list[breakIdx].time, price: r8(aLevel), i: breakIdx },
      theory: spTheory({ isLong, abUp, trend, bcR, cdBc, block: sp, emaCross, cfg }),
      metadata: {
        strategy: 'sp_abcd',
        strategyName: 'SP breaker + AB=CD',
        pattern: 'SP_ABCD',
        trend,
        entryBlock: true,
        emaCross: crossOut,
      },
    };
    // watching / ready / in trade / formed — same lifecycle the board refresh uses
    const life = scanLifecycle(list, breakIdx, ev, cfg.readyProximityPercent);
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
