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

// up-built AB=CD: A low 100 (bar 50) → B high 120 (65) → C higher low 108 (80) → D higher high 128 (95) → price FALLS away
const WAY = [[0, 104], [50, 100], [65, 120], [80, 108], [95, 128], [112, 124], [120, 118]];
const C_BAR = 80;
const N = 121;
const CROSS_AFTER_C = 84.5; // first EMA cross after the C candle

function setup({ crossAt = CROSS_AFTER_C, slow = 108.2, sign = 1, tail } = {}) {
  const way = tail ? [...WAY.slice(0, -2), ...tail] : WAY;
  const cs = path(way, N);
  cs[C_BAR] = { ...cs[C_BAR], low: 107.8, high: 108.6 }; // the C candle range contains 108.2
  const emaSlow = Array.from({ length: N }, () => slow);
  const emaFast = Array.from({ length: N }, (_, j) => slow + sign * (j - crossAt) * 0.3);
  const breakers = [{ top: 108.2, bot: 107.4, bornBar: 78, obBar: 70, quality: 70, isBull: true, side: 'BULL' }];
  return { cs, hooks: { emaCrossSlowSeries: emaSlow, emaFastSeries: emaFast, emaSlowSeries: Array(N).fill(200), breakers } };
}
const run = (cs, cfg, hooks, diag) =>
  findSpAbcdEvents(cs, { ...normalizeSpAbcdConfig({ ...cfg, enabled: true }), symbol: 'TESTUSDT', tf: '1h', diag, ...hooks });

test('defaults: EMA20 × EMA50 cross after C, D rule, real breaker blocks only', () => {
  assert.equal(SP_ABCD_DEFAULTS.requireEmaCross, true);
  assert.equal(SP_ABCD_DEFAULTS.emaCrossFastPeriod, 20);
  assert.equal(SP_ABCD_DEFAULTS.emaCrossSlowPeriod, 50);
  assert.ok(SP_ABCD_DEFAULTS.dReversalMinATR > 0);
  assert.equal(SP_ABCD_DEFAULTS.allowFallbackZone, false);
});

test('findEmaCrossAfterC: only the FIRST cross after C counts; crosses before C are ignored', () => {
  const cs = Array.from({ length: 40 }, (_, i) => ({ time: i, open: 100, close: 100, high: 101, low: 99 }));
  const slow = Array(40).fill(100);
  const fast = (at, sign = 1) => Array.from({ length: 40 }, (_, j) => 100 + sign * (j - at) * 0.5);
  const hit = findEmaCrossAfterC(fast(20), slow, cs, 15);
  assert.equal(hit.type, 'GOLDEN');
  assert.equal(hit.inside, true);
  assert.ok(hit.i > 15);
  assert.equal(findEmaCrossAfterC(fast(10), slow, cs, 15), null, 'only a cross BEFORE C → none yet');
  assert.equal(findEmaCrossAfterC(Array(40).fill(105), slow, cs, 15), null, 'no cross at all');
  assert.equal(findEmaCrossAfterC(fast(20), Array(40).fill(106), cs, 15).inside, false, 'first cross is at another price level');
  // first cross outside C's range is NOT rescued by a later one inside it
  const slow2 = Array.from({ length: 40 }, (_, j) => (j < 25 ? 120 : 100));
  const f2 = Array.from({ length: 40 }, (_, j) => (j < 22 ? 110 : j < 25 ? 130 : 90)); // crosses 120 first, then 100
  const first = findEmaCrossAfterC(f2, slow2, cs, 15);
  assert.equal(first.inside, false);
  assert.equal(findEmaCrossAfterC(fast(20, -1), slow, cs, 15).type, 'DEATH');
});

test('valid setup: up-built AB=CD, price fell after D, first EMA cross after C inside C range → LONG', () => {
  const { cs, hooks } = setup();
  const diag = emptySpDiag();
  const evs = run(cs, {}, hooks, diag);
  assert.equal(evs.length, 1);
  const e = evs[0];
  assert.equal(e.direction, 'LONG');
  assert.equal(e.strategy, 'ABCD_SP');
  assert.ok(e.emaCross && e.emaCross.type === 'GOLDEN');
  assert.ok(e.emaCross.i > C_BAR, 'cross is after the C candle');
  assert.ok(e.emaCross.price >= 107.8 && e.emaCross.price <= 108.6, 'cross price inside the C candle range');
  assert.equal(e.emaCross.fastPeriod, 20);
  assert.equal(e.emaCross.slowPeriod, 50);
  assert.deepEqual(e.points.map((p) => p.label), ['A', 'B', 'C', 'D']);
  assert.ok(e.theory.includes('EMA20 × EMA50'));
  assert.deepEqual([diag.shapeOk, diag.dReversal, diag.crossAfterC, diag.emaCrossAtC, diag.spBreaker, diag.listed], [1, 1, 1, 1, 1, 1]);
});

test('EMA rule rejects: no cross after C yet · cross only before C · first cross outside C range (like B level)', () => {
  const none = setup({ crossAt: 500 }); // fast never crosses inside the window
  const d1 = emptySpDiag();
  assert.equal(run(none.cs, {}, none.hooks, d1).length, 0);
  assert.equal(d1.crossAfterC, 0);
  const before = setup({ crossAt: 70 }); // the only cross happened before C
  assert.equal(run(before.cs, {}, before.hooks).length, 0);
  const atB = setup({ slow: 119.6 }); // first cross after C happens at B's price level
  const d3 = emptySpDiag();
  assert.equal(run(atB.cs, {}, atB.hooks, d3).length, 0);
  assert.equal(d3.crossAfterC, 1);
  assert.equal(d3.emaCrossAtC, 0);
});

test('D rule: up-built AB=CD must have gone DOWN after D and never re-taken D', () => {
  // price keeps rising after D and makes a new high → wrong (the second screenshot)
  const up = setup({ tail: [[112, 131], [120, 134]] });
  const d = emptySpDiag();
  assert.equal(run(up.cs, {}, up.hooks, d).length, 0);
  assert.equal(d.dReversal, 0);
  // the move away from D must reach the admin minimum (in ATR): a shallow pull-back is not a confirmed reversal
  const shallow = setup({ tail: [[112, 127], [120, 126.5]] });
  assert.equal(run(shallow.cs, {}, shallow.hooks).length, 1, 'default minimum is small');
  assert.equal(run(shallow.cs, { dReversalMinATR: 10 }, shallow.hooks).length, 0, 'moved less than 10 ATR');
  // fell, then went back up and took D out → rejected
  const retook = setup({ tail: [[105, 118], [115, 129]] });
  assert.equal(run(retook.cs, {}, retook.hooks).length, 0);
});

test('mirrored: down-built AB=CD (D is a low) must have gone UP after D; going down again is rejected', () => {
  const good = setup();
  const csM = mirror(good.cs);
  const hooksM = {
    ...good.hooks,
    emaCrossSlowSeries: good.hooks.emaCrossSlowSeries.map((v) => 230 - v),
    emaFastSeries: good.hooks.emaFastSeries.map((v) => 230 - v),
    breakers: [{ top: 230 - 107.4, bot: 230 - 108.2, bornBar: 78, obBar: 70, quality: 70, isBull: false, side: 'BEAR' }],
  };
  const [e] = run(csM, {}, hooksM);
  assert.ok(e, 'down-built accepted');
  assert.equal(e.direction, 'SHORT');
  assert.ok(e.emaCross.price >= 230 - 108.6 && e.emaCross.price <= 230 - 107.8);
  const bad = setup({ tail: [[112, 131], [120, 134]] }); // mirrored: price keeps FALLING after the low D
  const csB = mirror(bad.cs);
  const hooksB = { ...hooksM };
  assert.equal(run(csB, {}, hooksB).length, 0);
});

test('SP breaker rules still hold: through the C candle, source on AB/BC, not born after C, real breakers only', () => {
  const g = setup();
  assert.equal(run(g.cs, {}, { ...g.hooks, breakers: [{ top: 114, bot: 113, bornBar: 78, obBar: 70, isBull: true }] }).length, 0, 'does not pass through C');
  assert.equal(run(g.cs, {}, { ...g.hooks, breakers: [{ top: 108.2, bot: 107.4, bornBar: 90, obBar: 70, isBull: true }] }).length, 0, 'born after C');
  assert.equal(run(g.cs, {}, { ...g.hooks, breakers: [{ top: 108.2, bot: 107.4, bornBar: 70, obBar: 40, isBull: true }] }).length, 0, 'source before A');
  assert.equal(run(g.cs, {}, { ...g.hooks, breakers: [] }).length, 0, 'no breaker → nothing by default');
  assert.ok(run(g.cs, { allowFallbackZone: true }, { ...g.hooks, breakers: [] }).length >= 1, 'loose zone only when enabled');
});

test('chart + annotations show EMA20/EMA50 and the cross; refresh keeps working', () => {
  const { cs, hooks } = setup();
  const [e] = run(cs, {}, hooks);
  const svg = buildHarmonicChartSvg(cs, e, { symbol: 'TESTUSDT', tf: '1h' });
  for (const t of ['SP BREAKER', 'EMA20×50', 'Entry', 'SL']) assert.ok(svg.includes(t), t);
  const an = buildHarmonicAnnotations(e, cs, { tf: '1h' });
  assert.ok(an.some((a) => a.kind === 'poly'));
  assert.ok(an.some((a) => a.group === 'breaker' && a.kind === 'zone'));
  assert.ok(an.some((a) => a.kind === 'marker' && /EMA20×50/.test(a.label)));
  const saved = { ...e, symbol: 'TESTUSDT', tf: '1h' };
  const later = path([...WAY.slice(0, -2), [112, 124], [118, 108.0], [125, 112]], 126);
  const r = revalidateSavedSignal(later, saved, {});
  assert.ok(r.entryTouched, r.status);
  assert.ok(r.chartSvg && r.annotations.length);
});

test('EMA rule OFF keeps the old EMA200 trend rule (D rule still applies)', () => {
  const { cs, hooks } = setup();
  const off = run(cs, { requireEmaCross: false }, { ...hooks, emaSlowSeries: Array(cs.length).fill(200) });
  assert.equal(off.length, 1);
  assert.equal(off[0].emaCross, null);
  const wrongD = setup({ tail: [[112, 131], [120, 134]] });
  assert.equal(run(wrongD.cs, { requireEmaCross: false }, { ...wrongD.hooks, emaSlowSeries: Array(wrongD.cs.length).fill(200) }).length, 0);
});
