'use client';
import React, { useEffect, useState, useCallback } from 'react';

const TZ = 'Asia/Colombo';
const fmtT = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: true });
const fmtD = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: '2-digit', month: 'short' });
const fmtS = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true });
const when = (ts) => (ts ? `${fmtD.format(ts)} ${fmtT.format(ts)}` : '—');
const mmss = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
const fmtPrice = (p) => (p == null ? '—' : p >= 1 ? p.toFixed(p >= 100 ? 2 : 4) : p.toPrecision(4));

export default function Breaker530Scanner() {
  const [st, setSt] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [skew, setSkew] = useState(0); // server clock minus device clock
  const [flash, setFlash] = useState(false);
  const [page, setPage] = useState('signals');
  const [draftTfs, setDraftTfs] = useState(null);
  const [msg, setMsg] = useState('');

  const load = useCallback(async () => {
    try {
      const r = await fetch('/api/breaker530', { cache: 'no-store' });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || 'Failed to load');
      setSkew(d.serverNow - Date.now());
      setSt((prev) => {
        if (prev && d.lastRunAt && d.lastRunAt !== prev.lastRunAt) { setFlash(true); setTimeout(() => setFlash(false), 4000); }
        return d;
      });
      setErr('');
    } catch (e) { setErr(e.message || 'Failed to load'); }
  }, []);

  useEffect(() => {
    load();
    const a = setInterval(() => { if (document.visibilityState === 'visible') load(); }, 5000); // prices + state
    const b = setInterval(() => setNow(Date.now()), 1000);
    return () => { clearInterval(a); clearInterval(b); };
  }, [load]);

  async function act(action, extra = {}) {
    setBusy(true); setMsg('');
    try {
      const r = await fetch('/api/breaker530', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, ...extra }) });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || 'Failed');
      setSt(d); setErr('');
      if (action === 'settings') { setMsg('Saved ✅'); setDraftTfs(null); }
    } catch (e) { setErr(e.message); setMsg(''); } finally { setBusy(false); }
  }

  const srvNow = now + skew;
  const on = !!st?.enabled;
  const nextIn = st?.nextRunAt ? st.nextRunAt - srvNow : null;
  const tfs = draftTfs || st?.timeframes || ['1h'];
  const toggleTf = (t) => {
    const cur = draftTfs || st?.timeframes || ['1h'];
    setDraftTfs(cur.includes(t) ? cur.filter((x) => x !== t) : [...cur, t]);
  };
  const tabBtn = (id, label) => (
    <button type="button" className={page === id ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm'} onClick={() => setPage(id)}>{label}</button>
  );
  const card = { margin: '0 10px 12px', padding: 14 };
  const sub = { fontSize: 12, opacity: 0.75, lineHeight: 1.5 };

  return (
    <>
      <div className="card" style={card}>
        <div className="card-title" style={{ marginBottom: 6 }}>5:30 AM Breaker Scanner · {(st?.timeframes || ['1h']).join(', ')} · BUY</div>
        <div style={sub}>
          Binance USDT-M, all coins. Today’s 5:30 AM (00:00 UTC) candle on each selected timeframe: green, opens below EMA 20 &amp; 50 and closes above both,
          closes below EMA 200, and EMA 200 sits inside a red breaker block. Today only.
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 12, flexWrap: 'wrap' }}>
          <button type="button" className={on ? 'btn btn-secondary btn-sm' : 'btn btn-primary btn-sm'} disabled={busy} onClick={() => act(on ? 'stop' : 'start')}>
            {busy ? '…' : on ? 'Turn OFF' : 'Turn ON & scan now'}
          </button>
          <span style={{ fontWeight: 700, color: on ? '#10b981' : '#9ca3af' }}>{on ? '● ON' : '○ OFF'}</span>
          {st?.running && <span style={{ fontSize: 12, color: '#f59e0b' }}>Scanning…</span>}
        </div>
        {err && <div style={{ marginTop: 8, color: '#ef4444', fontSize: 12 }}>⚠️ {err}</div>}
      </div>

      <div style={{ margin: '0 10px 12px', display: 'flex', gap: 8 }}>{tabBtn('signals', 'Signals')}{tabBtn('settings', 'Settings')}</div>

      {page === 'settings' && (
        <div className="card" style={card}>
          <div className="card-title" style={{ marginBottom: 6 }}>Timeframes (1 to {st?.maxTfs || 4})</div>
          <div style={sub}>Each timeframe is scanned separately on its own 5:30 AM candle. More timeframes = longer scans (about 1 min each).</div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', margin: '10px 0' }}>
            {(st?.tfOptions || ['1h']).map((t) => (
              <button key={t} type="button" onClick={() => toggleTf(t)} className={tfs.includes(t) ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm'}>{t}</button>
            ))}
          </div>
          <button type="button" className="btn btn-primary btn-sm" disabled={busy || !draftTfs} onClick={() => act('settings', { timeframes: tfs })}>Save timeframes</button>
          {msg && <span style={{ marginLeft: 10, fontSize: 12 }}>{msg}</span>}

          <div className="card-title" style={{ margin: '18px 0 6px' }}>Auto-sell on EMA 200 touch (WEEX)</div>
          <div style={sub}>
            You buy manually in the morning. When a tracked coin’s price touches its EMA 200, the bot sells your open WEEX long on that coin
            at market (the full position size). Nothing is sold if there is no open long. Only signals that had not touched EMA 200
            yet when the scanner first saw them are used. Needs WEEX auto-trade armed in the Exchanges tab
            {st?.me && !st.me.weexAutoTradeOn ? ' (currently OFF)' : ''}.
          </div>
          <div style={{ marginTop: 10, display: 'flex', alignItems: 'center', gap: 10 }}>
            <button type="button" className={st?.me?.autoSell ? 'btn btn-secondary btn-sm' : 'btn btn-primary btn-sm'} disabled={busy}
              onClick={() => act('settings', { autoSell: !st?.me?.autoSell })}>
              {st?.me?.autoSell ? 'Turn auto-sell OFF' : 'Turn auto-sell ON'}
            </button>
            <b style={{ color: st?.me?.autoSell ? '#10b981' : '#9ca3af' }}>{st?.me?.autoSell ? '● ON' : '○ OFF'}</b>
          </div>
          <div style={{ ...sub, marginTop: 8 }}>Checked every cron run (about {st?.intervalMin || 7} min), so a sell can happen a few minutes after the touch, not instantly.</div>

          <div className="card-title" style={{ margin: '18px 0 6px' }}>Auto-sell log</div>
          {(st?.me?.log || []).length ? (
            <div style={{ fontSize: 12, lineHeight: 1.7 }}>
              {st.me.log.map((l, i) => (
                <div key={i}>
                  {fmtS.format(l.at)} · <b>{l.sym}</b> {l.tf} · <span style={{ color: l.status === 'sold' ? '#10b981' : l.status === 'error' ? '#ef4444' : undefined }}>{l.status}</span>
                  {l.qty ? ` · qty ${l.qty}` : ''}{l.mode ? ` (${l.mode})` : ''}{l.error ? ` · ${l.error}` : ''}
                </div>
              ))}
            </div>
          ) : <div style={sub}>Nothing yet.</div>}
        </div>
      )}

      {page === 'signals' && (<>
      <div className="card" style={{ ...card, outline: flash ? '2px solid #10b981' : 'none' }}>
        <div className="card-title" style={{ marginBottom: 6 }}>Cron (cron-job.org, every {st?.intervalMin || 7} min)</div>
        <div style={{ ...sub, display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '2px 12px' }}>
          <span>Next cron</span>
          <b>{!on ? 'OFF' : st?.nextRunAt ? `${fmtS.format(st.nextRunAt)} (${nextIn > 0 ? `in ${mmss(nextIn)}` : 'due now'})` : 'waiting for first run'}</b>
          <span>Last update</span>
          <b>{st?.lastRunAt ? `${fmtS.format(st.lastRunAt)} · ${mmss(srvNow - st.lastRunAt)} ago` : '—'}{flash ? ' ✅ updated' : ''}</b>
          <span>Last run</span>
          <b>{st?.lastRunAt ? `${st.scanned}/${st.total} coins${st.failed ? `, ${st.failed} failed` : ''}, ${Math.round((st.durationMs || 0) / 1000)}s, via ${st.lastSource}` : '—'}</b>
          <span>New this run</span>
          <b>{st?.newCount ?? 0}</b>
        </div>
        {st?.lastError && <div style={{ marginTop: 6, color: '#ef4444', fontSize: 12 }}>Last error: {st.lastError}</div>}
      </div>

      <div className="card" style={{ ...card, padding: 0, overflow: 'hidden' }}>
        <div style={{ padding: '12px 14px' }} className="card-title">Today’s signals ({st?.signals?.length || 0})</div>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13, whiteSpace: 'nowrap' }}>
            <thead>
              <tr style={{ textAlign: 'left', opacity: 0.7 }}>
                {['COIN', 'TF', 'SIGNAL', 'CANDLE', 'ENTRY OPEN', 'PRICE', 'EMA 200', 'STATUS', 'CHART'].map((h) => <th key={h} style={{ padding: '6px 10px', fontWeight: 600 }}>{h}</th>)}
              </tr>
            </thead>
            <tbody>
              {(st?.signals || []).map((s) => {
                const isNew = st.lastRunAt && s.firstSeen >= (st.runStartedAt || 0) - 1000;
                return (
                  <tr key={s.sym + s.tf} style={{ borderTop: '1px solid rgba(128,128,128,.2)' }}>
                    <td style={{ padding: '6px 10px', fontWeight: 600 }}>{s.sym}{isNew && <span style={{ marginLeft: 6, fontSize: 10, background: '#10b981', color: '#fff', borderRadius: 4, padding: '1px 5px' }}>NEW</span>}</td>
                    <td style={{ padding: '6px 10px' }}>{s.tf}</td>
                    <td style={{ padding: '6px 10px', color: '#10b981', fontWeight: 700 }}>BUY</td>
                    <td style={{ padding: '6px 10px' }}>{when(s.signalCandle)}</td>
                    <td style={{ padding: '6px 10px' }}>{when(s.entryTs)}</td>
                    <td style={{ padding: '6px 10px', fontVariantNumeric: 'tabular-nums' }}>{fmtPrice(s.price)}</td>
                    <td style={{ padding: '6px 10px', fontVariantNumeric: 'tabular-nums' }}>
                      {fmtPrice(s.ema200)}{s.price != null && s.ema200 ? <span style={{ opacity: 0.65 }}> ({(((s.ema200 - s.price) / s.price) * 100).toFixed(2)}% away)</span> : null}
                    </td>
                    <td style={{ padding: '6px 10px', fontWeight: 600, color: s.touched || (s.price != null && s.price >= s.ema200) ? '#10b981' : '#f59e0b' }}>
                      {s.sell ? (s.sell.status === 'sold' ? 'TOUCHED · SOLD' : `TOUCHED · ${s.sell.status}`) : s.touched || (s.price != null && s.price >= s.ema200) ? (s.preTouched ? 'TOUCHED (before)' : 'TOUCHED') : 'Waiting for EMA 200'}
                    </td>
                    <td style={{ padding: '6px 10px' }}>
                      <a target="_blank" rel="noopener noreferrer" href={`https://www.tradingview.com/chart/?symbol=BINANCE%3A${s.sym}.P&interval=${({ '15m': '15', '30m': '30', '1h': '60', '2h': '120', '4h': '240', '6h': '360', '8h': '480', '12h': '720' })[s.tf] || '60'}`}>OPEN CHART</a>
                    </td>
                  </tr>
                );
              })}
              {!st?.signals?.length && (
                <tr><td colSpan={9} style={{ padding: 14, opacity: 0.7 }}>{st?.lastRunAt ? 'No signals yet today.' : on ? 'Scanning…' : 'Turn ON to scan.'}</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
      </>)}
    </>
  );
}
