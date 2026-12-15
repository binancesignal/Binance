/**
 * WEEX auto-trader — places futures orders for users who connected WEEX keys
 * and armed auto-trade on exchange=weex. Mirrors Binance flow at a practical level:
 * READY signals → size from balance → MARKET/LIMIT with TP/SL triggers.
 */
import { randomUUID } from 'node:crypto';
import {
  getAnyExecutionBySignal,
  getOpenExecutions,
  getExecutionsToday,
  createExecution,
  updateExecution,
} from '../database/executions.js';
import { getActiveSignals } from '../database/signals.js';
import {
  canAutoTrade,
  getExchangeKeys,
  getUserById,
  getUserTradingSettings,
  listUsersForAutoTrading,
} from '../database/users.js';
import { SIGNAL_STATUS } from '../config/signalConfig.js';
import {
  getAutoTradingConfig,
  leverageFromMax,
  marginFromBalance,
  limitPriceFromEntry,
  classifyEntryProximity,
} from './autoConfig.js';
import { calculateQuantity, validateSignalForExecution } from './autoTrader.js';
import * as weexPriv from '../weex/private.js';
import { getAccountOverview } from '../exchange/account.js';
import { sendTelegramToChat, notifyAdminTradePlaced } from '../telegram/telegram.js';

const OPEN_STATUSES = [
  'PENDING', 'PLACING', 'PLACED', 'WAITING_FILL', 'VERIFY_UNKNOWN',
  'PROTECTING', 'FILLED', 'PROTECTED', 'UNPROTECTED', 'PARTIALLY_FILLED',
];

function log(userId, msg, extra = {}) {
  console.log(`[auto-trade][weex] u=${userId} ${msg}`, Object.keys(extra).length ? extra : '');
}

async function placeForSignal(user, keys, signal, settings, overview) {
  const cfg = getAutoTradingConfig(settings);
  const validation = validateSignalForExecution(signal, cfg);
  if (!validation.ok) {
    log(user.id, 'skip signal', { signalId: signal.signal_id, reason: validation.reason });
    return { skipped: true, reason: validation.reason };
  }

  const existing = await getAnyExecutionBySignal(signal.signal_id, user.id, 'weex');
  if (existing && OPEN_STATUSES.includes(existing.status)) {
    return { skipped: true, reason: 'already open' };
  }

  const equity = overview?.balance?.equity || overview?.balance?.available || 0;
  if (!(equity > 0)) return { skipped: true, reason: 'no balance' };

  const lev = leverageFromMax(cfg, signal) || cfg.defaultLeverage || 5;
  const margin = marginFromBalance(equity, cfg);
  const qty = calculateQuantity({
    entry: signal.entry,
    margin,
    leverage: lev,
    symbol: signal.symbol,
  });
  if (!(qty > 0)) return { skipped: true, reason: 'qty too small' };

  const isLong = String(signal.direction).toUpperCase() === 'LONG';
  const side = isLong ? 'BUY' : 'SELL';
  const positionSide = isLong ? 'LONG' : 'SHORT';
  const proximity = classifyEntryProximity(signal, overview);
  const useLimit = proximity !== 'at_market' && signal.entry;
  const clientOrderId = `wx_${String(signal.signal_id).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 20)}_${Date.now().toString(36)}`.slice(0, 36);

  const execId = randomUUID();
  await createExecution({
    id: execId,
    signal_id: signal.signal_id,
    symbol: signal.symbol,
    side: signal.direction,
    status: 'PLACING',
    score: signal.score,
    signal_entry: signal.entry,
    quantity: qty,
    margin,
    leverage: lev,
    tp1: signal.tp1,
    tp2: signal.tp2,
    tp3: signal.tp3,
    sl: signal.sl,
    dry_run: !!cfg.dryRun,
    exchange: 'weex',
    mode: keys.mode,
    user_id: user.id,
    metadata: { clientOrderId, proximity },
  });

  if (cfg.dryRun) {
    await updateExecution(execId, { status: 'PLACED', metadata: { dryRun: true, clientOrderId } });
    return { ok: true, dryRun: true, execId };
  }

  try {
    try {
      await weexPriv.setLeverage(signal.symbol, lev, keys.apiKey, keys.apiSecret, keys.passphrase, keys.mode);
    } catch (e) {
      log(user.id, 'leverage set failed (continue)', { err: e.message });
    }

    const orderParams = {
      symbol: signal.symbol,
      side,
      positionSide,
      type: useLimit ? 'LIMIT' : 'MARKET',
      quantity: qty,
      clientOrderId,
      tpTriggerPrice: signal.tp1 || signal.tp2 || undefined,
      slTriggerPrice: signal.sl || undefined,
    };
    if (useLimit) {
      orderParams.price = limitPriceFromEntry(signal.entry, isLong, cfg) || signal.entry;
      orderParams.timeInForce = 'GTC';
    }

    const result = await weexPriv.placeOrder(
      orderParams,
      keys.apiKey,
      keys.apiSecret,
      keys.passphrase,
      keys.mode
    );

    const orderId = result?.orderId || result?.order_id || null;
    await updateExecution(execId, {
      status: useLimit ? 'WAITING_FILL' : 'FILLED',
      entry_order_id: orderId ? String(orderId) : clientOrderId,
      bybit_order_id: orderId ? String(orderId) : null,
      actual_entry: useLimit ? orderParams.price : signal.entry,
      metadata: { clientOrderId, result },
    });

    try {
      await notifyAdminTradePlaced({
        user,
        exchange: 'weex',
        signal,
        qty,
        leverage: lev,
        mode: keys.mode,
      });
    } catch (_) {}

    if (user.telegram_chat_id) {
      try {
        await sendTelegramToChat(
          user.telegram_chat_id,
          `WEEX auto-trade ${signal.direction} ${signal.symbol}\nQty ${qty} · Lev ${lev}x · ${keys.mode}`
        );
      } catch (_) {}
    }

    return { ok: true, execId, orderId };
  } catch (e) {
    await updateExecution(execId, {
      status: 'FAILED',
      error: e.message || String(e),
    });
    log(user.id, 'place failed', { err: e.message, signalId: signal.signal_id });
    return { error: e.message };
  }
}

export async function processWeexUserAutoTrades() {
  const rows = await listUsersForAutoTrading('weex').catch(() => []);
  if (!rows?.length) return { users: 0, placed: 0 };

  let placed = 0;
  const results = [];

  for (const row of rows) {
    try {
      const user = row.user || row;
      const settings = row.settings || (await getUserTradingSettings(user.id)) || {};
      if (!user?.id || !(await canAutoTrade(user))) continue;

      const keys = await getExchangeKeys(user.id, 'weex');
      if (!keys?.apiKey || !keys?.passphrase) continue;

      let overview;
      try {
        overview = await getAccountOverview('weex', keys.mode, keys.apiKey, keys.apiSecret, keys.passphrase);
      } catch (e) {
        log(user.id, 'balance failed', { err: e.message });
        continue;
      }

      const open = await getOpenExecutions(user.id, 'weex').catch(() => []);
      const maxPos = settings?.maxPositions || 3;
      if (open.length >= maxPos) {
        results.push({ userId: user.id, skipped: 'max positions' });
        continue;
      }

      const signals = await getActiveSignals();
      const ready = (signals || []).filter(
        (s) =>
          (s.exchange === 'weex' || !s.exchange || s.exchange === 'binance') &&
          (s.status === SIGNAL_STATUS?.READY || s.status === 'READY')
      );

      // Prefer weex-stamped signals; if scanner not yet tagging weex, allow binance-tagged READY as shared feed
      const feed = ready.filter((s) => s.exchange === 'weex');
      const pool = feed.length ? feed : ready.filter((s) => s.exchange === 'binance' || !s.exchange);

      pool.sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0));
      const slots = Math.max(0, maxPos - open.length);
      for (const signal of pool.slice(0, slots)) {
        const r = await placeForSignal(user, keys, signal, settings, overview);
        results.push({ userId: user.id, signalId: signal.signal_id, ...r });
        if (r?.ok) placed += 1;
      }
    } catch (e) {
      results.push({ error: e.message });
    }
  }

  return { users: rows.length, placed, results };
}
