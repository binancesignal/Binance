# WEEX (weex.com) Integration

## What was added
- Market data client: `lib/weex/client.js` (klines, tickers, exchangeInfo)
- Private client: `lib/weex/private.js` (balance, positions, orders, place/cancel)
- Account overview + balance display for WEEX
- Connect keys with **API Key + Secret + Passphrase**
- Auto-trade runner: `lib/trading/weexAutoTrader.js` (runs with Binance auto-trade trigger)
- SQL: `sql/014_weex_exchange.sql`

## Supabase
Run once:
```sql
-- paste sql/014_weex_exchange.sql
```

## Connect WEEX in the app
1. Create API key on WEEX (Futures permission, Read + Trade; no Withdraw)
2. Save Key, Secret, **Passphrase**
3. App → Exchange / Settings → connect **WEEX**
4. Mode: Mock = simulation (`api-sim.weex.com`), Live = real (`api-contract.weex.com`)
5. Balance / positions should appear after successful verify
6. Enable Auto-trade for WEEX (plan must allow auto-trade)

## Notes
- WEEX signing uses HMAC-SHA256 → Base64 with headers ACCESS-KEY / ACCESS-SIGN / ACCESS-TIMESTAMP / ACCESS-PASSPHRASE
- Passphrase is encrypted at rest (`encrypted_passphrase` column)
- Scanner can include `weex` in `scan_exchanges` app_state if you want WEEX-stamped signals
- Auto-trade places MARKET or LIMIT with optional tpTriggerPrice / slTriggerPrice

## Env
No extra env vars. Uses existing encryption key for passphrase storage.
