'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import HarmonicFeed from './HarmonicFeed.js';

const ALL_TFS = ['5m', '15m', '30m', '1h', '2h', '4h', '6h', '12h', '1d'];

const post = (body) =>
  fetch('/api/sp-abcd-scan', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    cache: 'no-store',
  }).then(async (r) => {
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
    return d;
  });

const addDiag = (a, b) => {
  const out = { ...(a || {}) };
  for (const k of Object.keys(b || {})) out[k] = (out[k] || 0) + (b[k] || 0);
  return out;
};

const Check = ({ checked, onChange, children }) => (
  <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, margin: '6px 0', cursor: 'pointer', fontSize: 13 }}>
    <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} style={{ marginTop: 3 }} />
    <span>{children}</span>
  </label>
);

/**
 * Admin card: SP Breaker + AB=CD — separate strategy (not Harmonic).
 * Shares the Harmonic coin-universe scan (same universe, volume ranking, chunks) and the Scanner board / chart.
 *
 * Rules: AB=CD (EMA200 trend OR — new — EMA50 × EMA200 cross inside the C candle) + SP breaker passing through
 * the C candle. Entry at the breaker edge, SL just past the opposite edge. Results = signal cards with chart.
 */
export function SpAbcdCard() {
  const [tfs, setTfs] = useState(['15m', '1h', '4h']);
  const [slBufferATR, setSlBufferATR] = useState(0.15);
  const [minScore, setMinScore] = useState(50);
  const [chunkSize, setChunkSize] = useState(8);
  const [requireEmaCross, setRequireEmaCross] = useState(true);
  const [emaCrossFastPeriod, setEmaCrossFastPeriod] = useState(20);
  const [emaCrossSlowPeriod, setEmaCrossSlowPeriod] = useState(50);
  const [dReversalMinATR, setDReversalMinATR] = useState(0.5);
  // ABCD rules = the TradingView indicator inputs ("5 5 0.5 0.886 1.13 1.618 1.5")
  const [swingLeft, setSwingLeft] = useState(5);
  const [swingRight, setSwingRight] = useState(5);
  const [bcMin, setBcMin] = useState(0.5);
  const [bcMax, setBcMax] = useState(0.886);
  const [cdBcMin, setCdBcMin] = useState(1.13);
  const [cdBcMax, setCdBcMax] = useState(1.618);
  const [minLegATR, setMinLegATR] = useState(1.5);
  const [aBreakMode, setABreakMode] = useState('close');
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(null);
  const [recent, setRecent] = useState([]);
  const [diag, setDiag] = useState(null);
  const [msg, setMsg] = useState('');
  const stopRef = useRef(false);

  useEffect(() => {
    post({ action: 'get_config' })
      .then((d) => {
        const c = d.config || {};
        if (Array.isArray(c.timeframes) && c.timeframes.length) setTfs(c.timeframes);
        if (c.slBufferATR != null) setSlBufferATR(+c.slBufferATR);
        if (c.minScore != null) setMinScore(+c.minScore);
        if (c.requireEmaCross != null) setRequireEmaCross(!!c.requireEmaCross);
        if (c.emaCrossFastPeriod != null) setEmaCrossFastPeriod(+c.emaCrossFastPeriod);
        if (c.emaCrossSlowPeriod != null) setEmaCrossSlowPeriod(+c.emaCrossSlowPeriod);
        if (c.dReversalMinATR != null) setDReversalMinATR(+c.dReversalMinATR);
        if (c.swingLeft != null) setSwingLeft(+c.swingLeft);
        if (c.swingRight != null) setSwingRight(+c.swingRight);
        if (c.bcMin != null) setBcMin(+c.bcMin);
        if (c.bcMax != null) setBcMax(+c.bcMax);
        if (c.cdBcMin != null) setCdBcMin(+c.cdBcMin);
        if (c.cdBcMax != null) setCdBcMax(+c.cdBcMax);
        if (c.minLegATR != null) setMinLegATR(+c.minLegATR);
        if (c.aBreakMode) setABreakMode(c.aBreakMode);
      })
      .catch(() => {});
  }, []);

  const cfgBody = () => ({
    timeframes: tfs,
    slBufferATR,
    minScore,
    requireEmaCross,
    emaCrossFastPeriod,
    emaCrossSlowPeriod,
    dReversalMinATR,
    swingLeft,
    swingRight,
    bcMin,
    bcMax,
    cdBcMin,
    cdBcMax,
    minLegATR,
    aBreakMode,
    enabled: true,
  });

  const saveCfg = async () => {
    try {
      await post({ action: 'save_config', config: cfgBody() });
      setMsg('SP breaker + AB=CD settings saved');
    } catch (e) {
      setMsg(e.message);
    }
  };

  const toggleTf = (tf) => setTfs((prev) => (prev.includes(tf) ? prev.filter((x) => x !== tf) : [...prev, tf]));

  const scanAll = useCallback(async () => {
    stopRef.current = false;
    setBusy(true);
    setMsg('');
    setRecent([]);
    setDiag(null);
    let foundTotal = 0;
    let diagTotal = null;
    try {
      await post({ action: 'save_config', config: cfgBody() });
      const uni = await post({ action: 'universe', mode: 'all', ranking: 'volume' });
      const symbols = uni.symbols || [];
      if (!symbols.length) throw new Error(uni.error || 'No symbols in universe');
      const chunk = Math.max(2, Math.min(20, chunkSize));
      for (let i = 0; i < symbols.length; i += chunk) {
        if (stopRef.current) break;
        const slice = symbols.slice(i, i + chunk);
        setProgress({ done: i, total: symbols.length, found: foundTotal, current: slice[0] });
        const d = await post({
          action: 'analyze',
          symbols: slice,
          tfs,
          config: cfgBody(),
          autoSave: true,
          klineLimit: 450,
        });
        foundTotal += d.count || 0;
        diagTotal = addDiag(diagTotal, d.diag);
        setDiag(diagTotal);
        setRecent((prev) => [...prev, ...slice].slice(-16));
        setProgress({ done: Math.min(symbols.length, i + chunk), total: symbols.length, found: foundTotal, current: symbols[i + chunk] || null });
        await new Promise((r) => setTimeout(r, 400));
      }
      setMsg(
        stopRef.current
          ? `Stopped · ${foundTotal} setups so far`
          : `Done · ${foundTotal} setups on ${symbols.length} coins — they are on the Scanner board (cards below)`
      );
    } catch (e) {
      setMsg(e.message || 'Scan failed');
    }
    setBusy(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tfs, slBufferATR, minScore, chunkSize, requireEmaCross, emaCrossFastPeriod, emaCrossSlowPeriod, dReversalMinATR, swingLeft, swingRight, bcMin, bcMax, cdBcMin, cdBcMax, minLegATR, aBreakMode]);

  const pct = progress?.total ? Math.round((progress.done / progress.total) * 100) : 0;
  const stages = diag
    ? [
        ['ABCD found (TradingView rules)', diag.swingSets],
        ['D held (moved away, not re-broken)', diag.dReversal],
        ...(requireEmaCross
          ? [[`EMA${emaCrossFastPeriod}×${emaCrossSlowPeriod} cross after C`, diag.crossAfterC], ['…after D (not between C–D)', diag.crossAfterD], ['…inside C range', diag.emaCrossAtC]]
          : [['EMA200 trend OK', diag.trendOk]]),
        ['A passed', diag.aBroken],
        ['entry breaker block found', diag.entryBlock],
        ['listed', diag.listed],
      ]
    : [];

  return (
    <div className="card" style={{ marginBottom: 16 }}>
      <div className="card-title" style={{ marginBottom: 4 }}>
        SP Breaker + AB=CD
      </div>
      <p className="card-subtitle" style={{ marginBottom: 12, fontSize: 13 }}>
        Separate strategy (not Harmonic). Scans the same coin universe in chunks. Finds an ABCD (TradingView indicator rules). After D the market must reverse and <b>pass A</b> — then it is <b>WATCHING</b>.
        The <b>nearest breaker block beyond A</b> (sell block above for a down-built ABCD, buy block below for an up-built one) is the entry:
        <b>entry = the middle of the block, SL = its far edge</b>. No SP breaker through C is needed. Results are signal cards with chart: Entry ready · Watching · Formed · In trade · TP / SL.
      </p>

      <div style={{ fontWeight: 600, marginBottom: 6 }}>Timeframes</div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 12 }}>
        {ALL_TFS.map((tf) => (
          <button
            key={tf}
            type="button"
            className={tfs.includes(tf) ? 'btn btn-sm' : 'btn btn-secondary btn-sm'}
            onClick={() => toggleTf(tf)}
            style={tfs.includes(tf) ? { background: '#7c3aed', borderColor: '#7c3aed', color: '#fff' } : undefined}
          >
            {tf}
          </button>
        ))}
      </div>

      <div style={{ fontWeight: 600, margin: '4px 0 4px' }}>ABCD rules — same as the TradingView indicator “ABCD Pattern + Projected D Zone”</div>
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', margin: '0 0 6px' }}>
        {[['Swing left', swingLeft, setSwingLeft, 1, 20, 1], ['Swing right', swingRight, setSwingRight, 1, 20, 1], ['BC/AB min', bcMin, setBcMin, 0.1, 0.99, 0.01], ['BC/AB max', bcMax, setBcMax, 0.1, 0.99, 0.001], ['CD/BC min', cdBcMin, setCdBcMin, 0.5, 4, 0.01], ['CD/BC max', cdBcMax, setCdBcMax, 0.5, 4, 0.001], ['Min AB leg (×ATR)', minLegATR, setMinLegATR, 0, 20, 0.1]].map(([lab, val, set, mn, mx, st]) => (
          <label key={lab} style={{ fontSize: 12 }}>
            {lab}
            <input className="form-input" type="number" min={mn} max={mx} step={st} value={val} style={{ width: 92, display: 'block' }} onChange={(e) => set(+e.target.value)} />
          </label>
        ))}
      </div>
      <div className="form-hint" style={{ margin: '0 0 8px' }}>
        Defaults are the indicator's own (5 · 5 · 0.5 · 0.886 · 1.13 · 1.618 · 1.5). If TradingView does not draw an ABCD, this scan does not list it either.
      </div>
      <div className="form-hint" style={{ margin: '0 0 6px' }}>
        <b>D rule (always on):</b> an up-built AB=CD (D is a high) must have gone <b>down</b> after D, a down-built one (D is a low) must have gone <b>up</b> —
        and price must never take D out again after it was marked.
      </div>
      <Check checked={requireEmaCross} onChange={setRequireEmaCross}>
        <b>EMA cross rule:</b> the <b>first</b> EMA{emaCrossFastPeriod} × EMA{emaCrossSlowPeriod} cross after the C candle must form <b>after D</b> (a cross between C and D → not taken)
        and its price must be inside the <b>C candle's range</b> (low–high). Crosses before C are ignored; no cross after D yet, or a first cross somewhere else (e.g. at B's level) → not taken.
        While ON it replaces the “not touching EMA200” rule.
      </Check>
      {requireEmaCross && (
        <div style={{ margin: '0 0 6px 26px', display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-end' }}>
          <label style={{ fontSize: 12 }}>
            Fast EMA
            <input className="form-input" type="number" min={3} max={200} value={emaCrossFastPeriod} style={{ width: 80, display: 'block' }} onChange={(e) => setEmaCrossFastPeriod(+e.target.value)} />
          </label>
          <label style={{ fontSize: 12 }}>
            Slow EMA
            <input className="form-input" type="number" min={5} max={400} value={emaCrossSlowPeriod} style={{ width: 80, display: 'block' }} onChange={(e) => setEmaCrossSlowPeriod(+e.target.value)} />
          </label>
          <label style={{ fontSize: 12 }}>
            Min move away from D (ATR)
            <input className="form-input" type="number" step="0.1" min={0} max={10} value={dReversalMinATR} style={{ width: 120, display: 'block' }} onChange={(e) => setDReversalMinATR(+e.target.value)} />
          </label>
        </div>
      )}
      <label style={{ fontSize: 12.5, display: 'flex', gap: 8, alignItems: 'center', margin: '6px 0 4px' }}>
        <b>A counts as passed when</b>
        <select className="form-input" style={{ width: 150 }} value={aBreakMode} onChange={(e) => setABreakMode(e.target.value)}>
          <option value="close">a candle CLOSES beyond A</option>
          <option value="wick">a wick goes beyond A</option>
        </select>
      </label>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(140px,1fr))', gap: 10, margin: '10px 0 12px' }}>
        <label style={{ fontSize: 12 }}>
          SL buffer (ATR)
          <input className="form-input" type="number" step="0.05" min={0} max={2} value={slBufferATR} onChange={(e) => setSlBufferATR(+e.target.value)} />
        </label>
        <label style={{ fontSize: 12 }}>
          Min score
          <input className="form-input" type="number" min={0} max={100} value={minScore} onChange={(e) => setMinScore(+e.target.value)} />
        </label>
        <label style={{ fontSize: 12 }}>
          Chunk size (coins)
          <input className="form-input" type="number" min={2} max={20} value={chunkSize} onChange={(e) => setChunkSize(+e.target.value)} />
        </label>
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 10 }}>
        <button type="button" className="btn btn-primary" disabled={busy || !tfs.length} onClick={scanAll}>
          {busy ? 'Scanning…' : 'Save + scan all coins'}
        </button>
        <button type="button" className="btn btn-secondary" disabled={!busy} onClick={() => { stopRef.current = true; }}>
          Stop
        </button>
        <button type="button" className="btn btn-secondary" disabled={busy} onClick={saveCfg}>
          Save settings
        </button>
      </div>

      {progress && (
        <div style={{ marginBottom: 8 }}>
          <div style={{ fontSize: 13, fontWeight: 700 }}>
            Scanning {progress.done} / {progress.total} coins · {pct}%{progress.current ? ` · next: ${progress.current}` : ''}
          </div>
          <div style={{ height: 8, borderRadius: 6, background: 'rgba(128,128,128,.2)', overflow: 'hidden', margin: '4px 0' }}>
            <div style={{ width: `${pct}%`, height: '100%', background: '#7c3aed', transition: 'width .3s' }} />
          </div>
          <div style={{ fontSize: 12, opacity: 0.8 }}>Setups found so far: <b>{progress.found}</b></div>
          {recent.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4 }}>
              {[...recent].reverse().map((c, i) => (
                <span key={`${c}${i}`} className="chip chip-muted">{String(c).replace(/USDT$/, '')} ✓</span>
              ))}
            </div>
          )}
        </div>
      )}
      {msg && <div style={{ fontSize: 13, marginBottom: 10 }}>{msg}</div>}

      {stages.length > 0 && (
        <div style={{ marginBottom: 10 }}>
          <div style={{ fontSize: 12, opacity: 0.7 }}>Why many / few results ({diag?.windows || 0} coin / timeframe windows)</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 2 }}>
            {stages.map(([lab, n], i) => (
              <span key={lab} className="chip chip-muted">{i > 0 ? '→ ' : ''}{lab}: <b>{n ?? 0}</b></span>
            ))}
          </div>
        </div>
      )}

      <div style={{ fontWeight: 700, margin: '16px 0 0' }}>Results</div>
      <div className="form-hint" style={{ margin: '2px 0 8px' }}>
        Signal cards with chart (tap a card). Updates by itself while you scan; the same cards show on the Scanner tab.
      </div>
      <div style={{ margin: '0 -10px' }}>
        <HarmonicFeed onlyStrategies />
      </div>
    </div>
  );
}

export default SpAbcdCard;
