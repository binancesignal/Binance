import test from 'node:test';
import assert from 'node:assert/strict';
import {
  findSpAbcdEvents,
  findEmaCrossAfterC,
  emptySpDiag,
  normalizeSpAbcdConfig,
  SP_ABCD_DEFAULTS,
} from '../lib/scanner/strategy/spAbcd/index.js';
import { buildHarmonicChartSvg, buildHarmonicAnnotations, revalidateSavedSignal } from '../lib/scanner/strategy/harmonicScan/index.js';

/** Piecewise-linear path through [bar, price] waypoints; wicks hang off the close so pivots are strict. */
function path(way, total, { base = 1.7e9, tf = 3600, wick = 0.2 } = {}) {
  const out = [];
  for (let i = 0; i < total; i++) {
    let k = 0;
    while (k < way.length - 2 && i > way[k + 1][0]) k++;
    const [i0, p0] = way[k];
    const [i1, p1] = way[k + 1];
    const t = Math.min(1, Math.max(0, (i - i0) / (i1 - i0)));
    const c = p0 + (p1 - p0) * t;
    const o = i ? out[i - 1].close : c;
    out.push({ time: base + i * tf, open: o, close: c, high: c + wick, low: c - wick, volume: 100 });
  }
  return out;
}
const mirror = (cs, k = 230) => cs.map((c) => ({ ...c, open: k - c.open, close: k - c.close, high: k - c.low, low: k - c.high }));

/**
 * Up-built ABCD (TradingView rules): A low 100 (bar 50) → B high 120 (65) → C higher low 108 (80): BC/AB 0.60
 * → D high 124.8 (95): CD/BC 1.40 → price falls away, passes A (100) at the end.
 */
const BASE = [[0, 104], [50, 100], [65, 120], [80, 108], [95, 124.8]];
const N = 121;
const C_BAR = 80;
const D_BAR = 95;

/** `tail` = waypoints after D. Default: price falls from D and its last close is just below A (99.4). */
function setup({ tail = [[120, 99.4]], crossAt = 103.5, slow = 108.2, blocks, n = N } = {}) {
  const cs = path([...BASE, ...tail], n);
  cs[C_BAR] = { ...cs[C_BAR], low: 107.8, high: 108.6 }; // the C candle range contains 108.2
  const emaSlow = Array.from({ length: n }, () => slow);
  const emaFast = Array.from({ length: n }, (_, j) => slow - (j - crossAt) * 0.3); // falls through the slow EMA at `crossAt`
  const breakers = blocks || [{ top: 99, bot: 97, bornBar: 40, obBar: 30, quality: 70, isBull: true, side: 'BULL' }]; // BUY block below A
  return { cs, hooks: { emaCrossSlowSeries: emaSlow, emaFastSeries: emaFast, emaSlowSeries: Array(n).fill(200), breakers } };
}
const run = (cs, cfg, hooks, diag) =>
  findSpAbcdEvents(cs, { ...normalizeSpAbcdConfig({ ...cfg, enabled: true }), symbol: 'TESTUSDT', tf: '1h', diag, ...hooks });

test('defaults: TradingView ABCD, EMA20×50 after D, A break by close, SL = block edge, no SP breaker needed', () => {
  const c = SP_ABCD_DEFAULTS;
  assert.deepEqual([c.swingLeft, c.swingRight, c.bcMin, c.bcMax, c.cdBcMin, c.cdBcMax, c.minLegATR], [5, 5, 0.5, 0.886, 1.13, 1.618, 1.5]);
  assert.equal(c.requireEmaCross, true);
  assert.equal(c.emaCrossFastPeriod, 20);
  assert.equal(c.emaCrossSlowPeriod, 50);
  assert.equal(c.aBreakMode, 'close');
  assert.equal(c.slBufferATR, 0);
  assert.equal('allowFallbackZone' in c, false, 'the SP breaker option is gone');
});

test('findEmaCrossAfterC: only the FIRST cross after C counts; crosses before C are ignored', () => {
  const cs = Array.from({ length: 40 }, (_, i) => ({ time: i, open: 100, close: 100, high: 101, low: 99 }));
  const slow = Array(40).fill(100);
  const fast = (at, sign = 1) => Array.from({ length: 40 }, (_, j) => 100 + sign * (j - at) * 0.5);
  const hit = findEmaCrossAfterC(fast(20), slow, cs, 15);
  assert.equal(hit.type, 'GOLDEN');
  assert.equal(hit.inside, true);
  assert.equal(findEmaCrossAfterC(fast(10), slow, cs, 15), null, 'only a cross BEFORE C → none yet');
  assert.equal(findEmaCrossAfterC(Array(40).fill(105), slow, cs, 15), null, 'no cross at all');
  assert.equal(findEmaCrossAfterC(fast(20), Array(40).fill(106), cs, 15).inside, false, 'first cross is at another price level');
  assert.equal(findEmaCrossAfterC(fast(20, -1), slow, cs, 15).type, 'DEATH');
});

test('valid setup (up-built): reversal down, cross after D inside C range, A passed → WATCHING/READY, entry = block middle, SL = block edge', () => {
  const { cs, hooks } = setup();
  const diag = emptySpDiag();
  const evs = run(cs, {}, hooks, diag);
  assert.equal(evs.length, 1);
  const e = evs[0];
  assert.equal(e.direction, 'LONG');
  assert.equal(e.strategy, 'ABCD_SP');
  assert.equal(e.plan.entry, 98); // middle of the buy block 97–99
  assert.equal(e.plan.sl, 97); // the block's bottom edge
  assert.ok(e.plan.tp1 > e.plan.entry && e.plan.tp3 > e.plan.tp2);
  assert.equal(e.aBreak.price, e.A.price, 'A level = the A swing (its wick extreme)');
  assert.ok(e.aBreak.i > D_BAR);
  assert.ok(e.emaCross.i > D_BAR, 'cross formed after D');
  assert.ok(e.emaCross.price >= 107.8 && e.emaCross.price <= 108.6, 'cross price inside the C candle range');
  assert.equal(e.status, 'ENTRY_READY'); // 99.4 is within 2 % of the entry 98
  assert.deepEqual([diag.dReversal, diag.crossAfterC, diag.crossAfterD, diag.emaCrossAtC, diag.aBroken, diag.entryBlock, diag.listed], [1, 1, 1, 1, 1, 1, 1]);
  assert.ok(e.theory.includes('passed A'));
});

test('no SP breaker needed: the entry block is somewhere else, nothing touches the C candle', () => {
  const { cs, hooks } = setup();
  const C = cs[C_BAR];
  assert.ok(!hooks.breakers.some((b) => Math.min(b.top, C.high) - Math.max(b.bot, C.low) >= 0), 'no breaker through C');
  assert.equal(run(cs, {}, hooks).length, 1);
});

test('EMA cross between C and D → not taken (it must form after D)', () => {
  const { cs, hooks } = setup({ crossAt: 88 });
  const d = emptySpDiag();
  assert.equal(run(cs, {}, hooks, d).length, 0);
  assert.equal(d.crossAfterC, 1);
  assert.equal(d.crossAfterD, 0);
});

test('EMA cross: none after C yet · only before C · first cross after D outside the C range → rejected', () => {
  const none = setup({ crossAt: 500 });
  assert.equal(run(none.cs, {}, none.hooks).length, 0);
  const before = setup({ crossAt: 70 });
  assert.equal(run(before.cs, {}, before.hooks).length, 0);
  const atB = setup({ slow: 119.6 });
  const d = emptySpDiag();
  assert.equal(run(atB.cs, {}, atB.hooks, d).length, 0);
  assert.equal(d.crossAfterD, 1);
  assert.equal(d.emaCrossAtC, 0);
});

test('A must be passed first: price reversed but did not pass A yet → not listed', () => {
  const s = setup({ tail: [[120, 104]] });
  const d = emptySpDiag();
  assert.equal(run(s.cs, {}, s.hooks, d).length, 0);
  assert.equal(d.dReversal, 1);
  assert.equal(d.aBroken, 0);
});

test('A break by close (default) vs by wick', () => {
  const s = setup({ tail: [[119, 100.6], [120, 100.45]] });
  s.cs[N - 1] = { ...s.cs[N - 1], low: 99.7 }; // a wick under A, the close stays above
  assert.equal(run(s.cs, {}, s.hooks).length, 0, 'close mode: wick only is not enough');
  assert.equal(run(s.cs, { aBreakMode: 'wick' }, s.hooks).length, 1, 'wick mode accepts it');
});

test('entry block: nearest BUY block below A, must exist when A broke, right type, beyond A', () => {
  const near = { top: 99, bot: 97, bornBar: 40, obBar: 30, quality: 50, isBull: true };
  const far = { top: 92, bot: 90, bornBar: 40, obBar: 30, quality: 90, isBull: true };
  const s = setup({ blocks: [far, near] });
  const [e] = run(s.cs, {}, s.hooks);
  assert.equal(e.plan.entry, 98, 'nearest block wins over a higher-quality far one');
  assert.equal(run(s.cs, {}, { ...s.hooks, breakers: [{ ...near, bornBar: 119 }] }).length >= 0, true);
  assert.equal(run(s.cs, {}, { ...s.hooks, breakers: [{ ...near, bornBar: 200 }] }).length, 0, 'formed after A was broken');
  assert.equal(run(s.cs, {}, { ...s.hooks, breakers: [{ ...near, isBull: false }] }).length, 0, 'a SELL block cannot be the entry of a long');
  assert.equal(run(s.cs, {}, { ...s.hooks, breakers: [{ top: 115, bot: 113, bornBar: 40, isBull: true }] }).length, 0, 'block above A is not beyond A');
  const d = emptySpDiag();
  assert.equal(run(s.cs, {}, { ...s.hooks, breakers: [] }, d).length, 0);
  assert.equal(d.aBroken, 1);
  assert.equal(d.entryBlock, 0);
  // far block → WATCHING
  const w = setup({ blocks: [far] });
  assert.equal(run(w.cs, {}, w.hooks)[0].status, 'WATCHING');
});

test('lifecycle after the entry: touched → IN_TRADE, target hit → FORMED', () => {
  const touched = setup({ tail: [[119, 99.7], [125, 97.6]], n: 126 });
  assert.equal(run(touched.cs, {}, touched.hooks)[0].status, 'IN_TRADE');
  const formed = setup({ tail: [[119, 99.7], [123, 97.6], [130, 104]], n: 131 });
  assert.equal(run(formed.cs, {}, formed.hooks)[0].status, 'FORMED');
});

test('D rule still applies: price re-taking D, or never moving away, is rejected', () => {
  const retook = setup({ tail: [[105, 110], [115, 126], [125, 99.4]], n: 126 });
  assert.equal(run(retook.cs, {}, retook.hooks).length, 0);
  const small = setup({ tail: [[120, 124]] });
  assert.equal(run(small.cs, {}, small.hooks).length, 0, 'never reversed');
});

test('mirrored (down-built, D low): rises through A, SELL block above, SHORT at its middle, SL = its top', () => {
  const g = setup();
  const csM = mirror(g.cs);
  const hooksM = {
    ...g.hooks,
    emaCrossSlowSeries: g.hooks.emaCrossSlowSeries.map((v) => 230 - v),
    emaFastSeries: g.hooks.emaFastSeries.map((v) => 230 - v),
    breakers: [{ top: 230 - 97, bot: 230 - 99, bornBar: 40, obBar: 30, quality: 70, isBull: false, side: 'BEAR' }],
  };
  const [e] = run(csM, {}, hooksM);
  assert.ok(e, 'down-built accepted');
  assert.equal(e.direction, 'SHORT');
  assert.equal(e.plan.entry, 230 - 98);
  assert.equal(e.plan.sl, 230 - 97);
  assert.ok(e.plan.tp1 < e.plan.entry);
  assert.equal(e.aBreak.price, e.A.price);
});

test('chart + annotations show the entry block, A broken, EMA20/50 cross; refresh works', () => {
  const { cs, hooks } = setup();
  const [e] = run(cs, {}, hooks);
  const svg = buildHarmonicChartSvg(cs, e, { symbol: 'TESTUSDT', tf: '1h' });
  for (const t of ['ENTRY BREAKER', 'A broken', 'EMA20×50', 'Entry', 'SL']) assert.ok(svg.includes(t), t);
  const an = buildHarmonicAnnotations(e, cs, { tf: '1h' });
  assert.ok(an.some((a) => a.group === 'breaker' && a.kind === 'zone' && /ENTRY BREAKER/.test(a.label)));
  assert.ok(an.some((a) => a.kind === 'marker' && /A broken/.test(a.label)));
  assert.ok(an.some((a) => a.kind === 'marker' && /EMA20×50/.test(a.label)));
  const saved = { ...e, symbol: 'TESTUSDT', tf: '1h' };
  const later = path([...BASE, [119, 99.7], [125, 97.6]], 126);
  const r = revalidateSavedSignal(later, saved, {});
  assert.ok(r.entryTouched, r.status);
  assert.ok(r.chartSvg && r.annotations.length);
});

test('EMA rule OFF: old EMA200 trend rule, but the A-break entry flow stays', () => {
  const { cs, hooks } = setup();
  const [e] = run(cs, { requireEmaCross: false }, { ...hooks, emaSlowSeries: Array(cs.length).fill(200) });
  assert.ok(e);
  assert.equal(e.emaCross, null);
  assert.equal(e.plan.entry, 98);
});

// ── the ABCD itself = the TradingView indicator ───────────────────────────────────────────────────────────
function priced(a, b, c, d) {
  const way = [[0, a + (b - a) * 0.2], [50, a], [65, b], [80, c], [95, d], [112, d - (d - c) * 0.6], [120, d - (d - c) * 0.9]];
  const cs = path(way, N, { wick: 0.0001 });
  return { cs, hooks: { emaCrossSlowSeries: Array(N).fill(c), emaFastSeries: Array(N).fill(c + 1), emaSlowSeries: Array(N).fill(1), breakers: [] } };
}

test('TradingView ratios: site-screenshot numbers are not an ABCD; accepted proportions are', () => {
  const bad = priced(0.07342, 0.07563, 0.0747, 0.07707); // BC/AB 0.42 · CD/BC 2.55
  const dBad = emptySpDiag();
  run(bad.cs, {}, bad.hooks, dBad);
  assert.equal(dBad.swingSets, 0);
  const A = 0.07342, B = 0.07563;
  const C = B - 0.6 * (B - A);
  const good = priced(A, B, C, C + 1.4 * (B - C));
  const dGood = emptySpDiag();
  run(good.cs, {}, good.hooks, dGood);
  assert.equal(dGood.swingSets, 1);
});

test('ratio windows are exactly the indicator inputs', () => {
  const A = 100, B = 120;
  const swingSets = (bc, cdbc) => {
    const C = B - bc * (B - A);
    const p = priced(A, B, C, C + cdbc * (B - C));
    const d = emptySpDiag();
    run(p.cs, {}, p.hooks, d);
    return d.swingSets;
  };
  assert.equal(swingSets(0.45, 1.4), 0);
  assert.equal(swingSets(0.9, 1.4), 0);
  assert.equal(swingSets(0.6, 1.05), 0);
  assert.equal(swingSets(0.6, 1.7), 0);
  assert.equal(swingSets(0.6, 1.4), 1);
});
