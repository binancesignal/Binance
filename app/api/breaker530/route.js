import { NextResponse, after } from 'next/server';
import { getSession } from '../../../lib/auth/session.js';
import { getUserById, hasActiveAccess, getUserTradingSettings } from '../../../lib/database/users.js';
import { loadState, saveState, runScan, livePrices, INTERVAL_MIN, TF_OPTIONS, MAX_TFS } from '../../../lib/breaker530/scan.js';
import { loadUser, saveUser } from '../../../lib/breaker530/autoSell.js';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;
const NO_STORE = { 'Cache-Control': 'no-store, max-age=0' };

async function gate() {
  const session = await getSession().catch(() => null);
  if (!session) return { err: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) };
  const user = await getUserById(session.userId).catch(() => null);
  if (!user || (user.role !== 'admin' && !hasActiveAccess(user))) {
    return { err: NextResponse.json({ error: 'Access required' }, { status: 403 }) };
  }
  return { user };
}

async function view(userId) {
  const [st, us, ts] = await Promise.all([loadState(), loadUser(userId), getUserTradingSettings(userId).catch(() => ({}))]);
  const prices = await livePrices(st.signals.map((s) => s.sym));
  return {
    ok: true, ...st, intervalMin: INTERVAL_MIN, serverNow: Date.now(),
    tfOptions: Object.keys(TF_OPTIONS), maxTfs: MAX_TFS,
    signals: st.signals.map((s) => ({
      ...s, price: prices[s.sym],
      sell: us.done[`${s.sym}|${s.tf}|${s.signalCandle}`] || null,
    })),
    me: {
      autoSell: !!us.autoSell, autoSellSince: us.autoSellSince, log: us.log.slice(0, 15),
      weexAutoTradeOn: !!(ts.autoTradingEnabled && ts.autoTradeExchange === 'weex'),
    },
  };
}

export async function GET() {
  const g = await gate();
  if (g.err) return g.err;
  return NextResponse.json(await view(g.user.id), { headers: NO_STORE });
}

/** POST { action: 'start' | 'stop' | 'settings', timeframes?: string[], autoSell?: boolean } */
export async function POST(req) {
  const g = await gate();
  if (g.err) return g.err;
  const body = await req.json().catch(() => ({}));
  if (body.action === 'stop') {
    await saveState({ enabled: false });
  } else if (body.action === 'start') {
    const st = await loadState();
    await saveState({ enabled: true });
    if (!st.running) {
      after(async () => { try { await runScan('button'); } catch (e) { console.error('[breaker530]', e); } });
    }
  } else if (body.action === 'settings') {
    if (Array.isArray(body.timeframes)) {
      const tfs = [...new Set(body.timeframes.filter((t) => TF_OPTIONS[t]))];
      if (!tfs.length || tfs.length > MAX_TFS) {
        return NextResponse.json({ error: `Pick 1 to ${MAX_TFS} timeframes` }, { status: 400 });
      }
      await saveState({ timeframes: tfs });
    }
    if (typeof body.autoSell === 'boolean') {
      if (body.autoSell) {
        const ts = await getUserTradingSettings(g.user.id).catch(() => ({}));
        if (!(ts.autoTradingEnabled && ts.autoTradeExchange === 'weex')) {
          return NextResponse.json({ error: 'Turn on WEEX auto-trade in the Exchanges tab first.' }, { status: 400 });
        }
      }
      await saveUser(g.user.id, { autoSell: body.autoSell, autoSellSince: body.autoSell ? Date.now() : null });
    }
  } else {
    return NextResponse.json({ error: 'invalid action' }, { status: 400 });
  }
  return NextResponse.json(await view(g.user.id), { headers: NO_STORE });
}
