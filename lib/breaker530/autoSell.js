import { getState, setState } from '../database/appState.js';
import { getExchangeKeys, listUsersForAutoTrading } from '../database/users.js';
import * as weexPriv from '../weex/private.js';

export const userKey = (id) => `breaker530_user:${id}`;
export const defaultUser = () => ({ autoSell: false, autoSellSince: null, done: {}, log: [] });
export async function loadUser(id) {
  return { ...defaultUser(), ...((await getState(userKey(id), null)) || {}) };
}
export async function saveUser(id, patch) {
  const next = { ...(await loadUser(id)), ...patch };
  await setState(userKey(id), next);
  return next;
}
const sigKey = (s) => `${s.sym}|${s.tf}|${s.signalCandle}`;
const n = (v) => (Number.isFinite(+v) ? +v : 0);

/**
 * When a tracked coin's price touches EMA 200, SELL the user's existing WEEX LONG on that coin at market.
 * - only for users with WEEX auto-trade armed (Exchanges tab) AND "Auto-sell" ON in the scanner Settings
 * - only signals that were NOT already touched when first seen
 * - sells exactly the open long size; nothing is sold when there is no open long
 * - each signal is acted on once
 */
export async function runAutoSell(signals) {
  const touched = (signals || []).filter((s) => s.touched && !s.preTouched);
  if (!touched.length) return;
  const rows = await listUsersForAutoTrading('weex').catch(() => []);
  for (const row of rows) {
    const user = row.user || row;
    if (!user?.id) continue;
    const us = await loadUser(user.id);
    if (!us.autoSell) continue;
    const todo = touched.filter((s) => !us.done[sigKey(s)] && (!us.autoSellSince || s.detectedAt >= us.autoSellSince));
    if (!todo.length) continue;
    const keys = await getExchangeKeys(user.id, 'weex').catch(() => null);
    const done = { ...us.done };
    const log = [...us.log];
    const note = (s, status, extra = {}) => {
      done[sigKey(s)] = { at: Date.now(), status, ...extra };
      log.unshift({ at: Date.now(), sym: s.sym, tf: s.tf, status, ...extra });
    };
    if (!keys?.apiKey || !keys?.passphrase) {
      for (const s of todo) note(s, 'no WEEX keys');
    } else {
      let positions = [];
      try { positions = await weexPriv.getAllPositions(keys.apiKey, keys.apiSecret, keys.passphrase, keys.mode); }
      catch (e) { for (const s of todo) note(s, 'error', { error: 'positions: ' + String(e.message).slice(0, 120) }); positions = null; }
      if (positions) {
        for (const s of todo) {
          const pos = positions.find((p) => {
            const side = String(p.side || p.positionSide || '').toUpperCase();
            const long = side === 'LONG' || side === 'BUY' || n(p.positionAmt) > 0;
            return String(p.symbol || '').toUpperCase().replace(/^CMT_/, '') === s.sym && long && Math.abs(n(p.size ?? p.positionAmt ?? p.quantity)) > 0;
          });
          if (!pos) { note(s, 'no open long'); continue; }
          const qty = Math.abs(n(pos.size ?? pos.positionAmt ?? pos.quantity));
          try {
            const r = await weexPriv.placeOrder(
              { symbol: s.sym, side: 'SELL', positionSide: 'LONG', type: 'MARKET', quantity: qty, clientOrderId: `b530_${Date.now()}` },
              keys.apiKey, keys.apiSecret, keys.passphrase, keys.mode
            );
            note(s, 'sold', { qty, mode: keys.mode, orderId: r?.orderId || r?.data?.orderId || null });
          } catch (e) { note(s, 'error', { error: String(e.message || e).slice(0, 160), qty }); }
        }
      }
    }
    await saveUser(user.id, { done, log: log.slice(0, 40) });
  }
}
