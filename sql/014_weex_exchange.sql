-- WEEX exchange support
-- Safe to re-run

-- Allow 'weex' on signals.exchange
ALTER TABLE signals DROP CONSTRAINT IF EXISTS signals_exchange_check;
ALTER TABLE signals ADD CONSTRAINT signals_exchange_check
  CHECK (exchange IN ('bybit', 'binance', 'weex'));

-- Allow 'weex' on trade_executions.exchange
ALTER TABLE trade_executions DROP CONSTRAINT IF EXISTS trade_executions_exchange_check;
ALTER TABLE trade_executions ADD CONSTRAINT trade_executions_exchange_check
  CHECK (exchange IN ('bybit', 'binance', 'weex'));

-- Passphrase for WEEX API keys (encrypted at rest by the app)
ALTER TABLE user_exchange_keys ADD COLUMN IF NOT EXISTS encrypted_passphrase TEXT;

-- Optional: default exchange remains binance/bybit; weex is opt-in per user
COMMENT ON COLUMN user_exchange_keys.encrypted_passphrase IS 'WEEX ACCESS-PASSPHRASE encrypted; null for binance/bybit';
