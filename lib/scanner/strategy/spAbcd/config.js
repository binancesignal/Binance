/**
 * SP Breaker + AB=CD strategy (admin-toggle next to Harmonic).
 *
 * SP Breaker = order-block / breaker whose source starts in AB or BC wave,
 * and candle C (wick or body) touches then leaves it. Breakers born after C are ignored.
 *
 * Trend (EMA200):
 *   Pattern body below EMA200 → DOWN trend
 *   Pattern body above EMA200 → UP trend
 *   If pattern is on the "wrong" side and touches EMA200 → reject
 *
 * Counter-trend AB=CD in a DOWN market (HH+HL style legs up, then D drops into C zone
 * and turns up again): entry above SP breaker top; SL slightly below breaker bottom.
 * Mirror for UP trend.
 */

export const SP_ABCD_DEFAULTS = {
  enabled: false,
  timeframes: ['15m', '1h', '4h'],
  lookback: 400,
  // ABCD detection = the TradingView indicator "ABCD Pattern + Projected D Zone" with ITS defaults:
  // pivots left/right 5 · BC/AB 0.50–0.886 · CD/BC 1.13–1.618 · AB leg ≥ 1.5 × ATR
  swingLeft: 5,
  swingRight: 5,
  minLegATR: 1.5,
  maxPatternBars: 400,
  minPatternBars: 0,
  bcMin: 0.5,
  bcMax: 0.886,
  cdBcMin: 1.13,
  cdBcMax: 1.618,
  /** CD/BC the score likes best (inside the 1.13–1.618 window) */
  cdBcTarget: 1.3,
  emaPeriod: 200,
  /**
   * EMA cross rule: the FIRST fast × slow EMA cross that forms AFTER the C candle must have its price inside the
   * C candle's range (low–high). Crosses before C are ignored; no cross after C yet → not taken; first cross outside
   * C's range → not taken. While ON it replaces the "pattern must not touch EMA200" trend rule.
   */
  requireEmaCross: true,
  emaCrossFastPeriod: 20,
  emaCrossSlowPeriod: 50,
  /** extra price room around the C candle high/low, in ATR (0 = exact candle range) */
  emaCrossPadATR: 0,
  /**
   * D rule: after D is marked, price must have moved away from it (up after a down-built AB=CD, down after an
   * up-built one) by at least this many ATR, and must never take out D again.
   */
  dReversalMinATR: 0.5,
  /**
   * ENTRY: after D price must reverse and pass A (up-built → falls below A, down-built → rises above A).
   * Then the nearest breaker block beyond A (sell block above for down-built, buy block below for up-built) is the entry:
   * entry = middle of the block, SL = the block's far edge. 'close' = a candle must CLOSE beyond A, 'wick' = a wick is enough.
   */
  aBreakMode: 'close',
  /** SL buffer below/above SP breaker outer edge, in ATR multiples (admin). */
  slBufferATR: 0, // SL = the breaker block's edge exactly (add a buffer here if you want it)
  /** Extra buffer in price % of breaker height (admin). */
  slBufferPctOfHeight: 0,
  /** Near-entry % for ENTRY_READY (falls back to auto-trade proximity if set). */
  readyProximityPercent: 2,
  watchingProximityPercent: 4,
  minScore: 55,
  maxDAgeBars: 60,
  /** Max age of SP breaker source relative to C (bars). */
  maxBreakerAgeBars: 80,
};

export function normalizeSpAbcdConfig(raw = {}) {
  const d = SP_ABCD_DEFAULTS;
  const num = (v, fb, lo, hi) => {
    const n = +v;
    if (!Number.isFinite(n)) return fb;
    return Math.min(hi, Math.max(lo, n));
  };
  const tfs = Array.isArray(raw.timeframes)
    ? raw.timeframes.map(String)
    : Array.isArray(raw.tfs)
      ? raw.tfs.map(String)
      : d.timeframes;
  return {
    enabled: raw.enabled === true || raw.enableSpAbcd === true,
    timeframes: tfs.length ? tfs : d.timeframes,
    lookback: Math.round(num(raw.lookback, d.lookback, 100, 1000)),
    swingLeft: Math.round(num(raw.swingLeft, d.swingLeft, 1, 20)),
    swingRight: Math.round(num(raw.swingRight, d.swingRight, 1, 20)),
    minLegATR: num(raw.minLegATR, d.minLegATR, 0, 20),
    maxPatternBars: Math.round(num(raw.maxPatternBars, d.maxPatternBars, 20, 500)),
    minPatternBars: Math.round(num(raw.minPatternBars, d.minPatternBars, 0, 80)),
    bcMin: num(raw.bcMin, d.bcMin, 0.1, 0.99),
    bcMax: num(raw.bcMax, d.bcMax, 0.1, 0.99),
    cdBcMin: num(raw.cdBcMin, d.cdBcMin, 0.5, 4),
    cdBcMax: num(raw.cdBcMax, d.cdBcMax, 0.5, 4),
    cdBcTarget: num(raw.cdBcTarget, d.cdBcTarget, 0.5, 4),
    emaPeriod: Math.round(num(raw.emaPeriod, d.emaPeriod, 50, 400)),
    requireEmaCross: raw.requireEmaCross === undefined ? d.requireEmaCross : raw.requireEmaCross === true || raw.requireEmaCross === 'true',
    emaCrossFastPeriod: Math.round(num(raw.emaCrossFastPeriod, d.emaCrossFastPeriod, 3, 200)),
    emaCrossSlowPeriod: Math.round(num(raw.emaCrossSlowPeriod, d.emaCrossSlowPeriod, 5, 400)),
    emaCrossPadATR: num(raw.emaCrossPadATR, d.emaCrossPadATR, 0, 3),
    dReversalMinATR: num(raw.dReversalMinATR, d.dReversalMinATR, 0, 10),
    aBreakMode: raw.aBreakMode === 'wick' ? 'wick' : 'close',
    slBufferATR: num(raw.slBufferATR, d.slBufferATR, 0, 2),
    slBufferPctOfHeight: num(raw.slBufferPctOfHeight, d.slBufferPctOfHeight, 0, 1),
    readyProximityPercent: num(raw.readyProximityPercent, d.readyProximityPercent, 0.1, 20),
    watchingProximityPercent: num(
      raw.watchingProximityPercent,
      d.watchingProximityPercent,
      0.2,
      50
    ),
    minScore: Math.round(num(raw.minScore, d.minScore, 0, 100)),
    maxDAgeBars: Math.round(num(raw.maxDAgeBars, d.maxDAgeBars, 5, 200)),
    maxBreakerAgeBars: Math.round(num(raw.maxBreakerAgeBars, d.maxBreakerAgeBars, 10, 200)),
  };
}
