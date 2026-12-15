-- ============================================================================
-- Signal Desk / Nexora Scanner — FULL SUPABASE SETUP (idempotent)
-- Run this ONCE in Supabase → SQL Editor (paste entire file → Run)
-- Safe to re-run. Does not drop data. Creates all tables/columns in correct order.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- 1) CORE TABLES
CREATE TABLE IF NOT EXISTS signals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  signal_id TEXT UNIQUE NOT NULL,
  symbol TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('LONG', 'SHORT')),
  status TEXT NOT NULL CHECK (status IN (
    'WATCHING', 'READY', 'ONGOING', 'COMPLETED_PROFIT', 'STOPPED', 'INVALIDATED'
  )),
  score NUMERIC,
  entry NUMERIC,
  entry_hit_price NUMERIC,
  sl NUMERIC,
  tp1 NUMERIC,
  tp2 NUMERIC,
  tp3 NUMERIC,
  rr NUMERIC,
  current_price NUMERIC,
  current_pnl_percent NUMERIC,
  atr_5m NUMERIC,
  distance_to_entry NUMERIC,
  distance_percent NUMERIC,
  atr_distance NUMERIC,
  proximity_score NUMERIC,
  ready_threshold NUMERIC,
  ob_low NUMERIC,
  ob_high NUMERIC,
  ob_time TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ready_at TIMESTAMPTZ,
  entry_hit_at TIMESTAMPTZ,
  tp1_hit_at TIMESTAMPTZ,
  tp2_hit_at TIMESTAMPTZ,
  tp3_hit_at TIMESTAMPTZ,
  stopped_at TIMESTAMPTZ,
  invalidated_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  last_checked_at TIMESTAMPTZ,
  last_updated_at TIMESTAMPTZ DEFAULT NOW(),
  last_price NUMERIC,
  max_profit_percent NUMERIC,
  max_loss_percent NUMERIC,
  tp1_hit BOOLEAN DEFAULT FALSE,
  tp2_hit BOOLEAN DEFAULT FALSE,
  tp3_hit BOOLEAN DEFAULT FALSE,
  ready_notified BOOLEAN DEFAULT FALSE,
  entry_notified BOOLEAN DEFAULT FALSE,
  tp1_notified BOOLEAN DEFAULT FALSE,
  tp2_notified BOOLEAN DEFAULT FALSE,
  tp3_notified BOOLEAN DEFAULT FALSE,
  sl_notified BOOLEAN DEFAULT FALSE,
  invalidated_notified BOOLEAN DEFAULT FALSE,
  metadata JSONB DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_signals_signal_id ON signals (signal_id);
CREATE INDEX IF NOT EXISTS idx_signals_symbol ON signals (symbol);
CREATE INDEX IF NOT EXISTS idx_signals_status ON signals (status);
CREATE INDEX IF NOT EXISTS idx_signals_created_at ON signals (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_signals_active ON signals (status)
  WHERE status IN ('WATCHING', 'READY', 'ONGOING');
CREATE INDEX IF NOT EXISTS idx_signals_last_updated ON signals (last_updated_at DESC);

CREATE TABLE IF NOT EXISTS signal_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  signal_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  price NUMERIC,
  old_status TEXT,
  new_status TEXT,
  message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  metadata JSONB DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_events_signal_id ON signal_events (signal_id);
CREATE INDEX IF NOT EXISTS idx_events_created ON signal_events (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_type ON signal_events (event_type);

CREATE TABLE IF NOT EXISTS scan_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'RUNNING',
  symbols_scanned INTEGER DEFAULT 0,
  signals_created INTEGER DEFAULT 0,
  signals_updated INTEGER DEFAULT 0,
  ready_count INTEGER DEFAULT 0,
  ongoing_count INTEGER DEFAULT 0,
  watching_count INTEGER DEFAULT 0,
  error_count INTEGER DEFAULT 0,
  error_message TEXT,
  metadata JSONB DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_scan_runs_started ON scan_runs (started_at DESC);
CREATE INDEX IF NOT EXISTS idx_scan_runs_status ON scan_runs (status);

ALTER TABLE signals ENABLE ROW LEVEL SECURITY;
ALTER TABLE signal_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE scan_runs ENABLE ROW LEVEL SECURITY;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'signals' AND policyname = 'Allow public read signals') THEN
    CREATE POLICY "Allow public read signals" ON signals FOR SELECT TO anon, authenticated USING (true);
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'signal_events' AND policyname = 'Allow public read events') THEN
    CREATE POLICY "Allow public read events" ON signal_events FOR SELECT TO anon, authenticated USING (true);
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'scan_runs' AND policyname = 'Allow public read scan_runs') THEN
    CREATE POLICY "Allow public read scan_runs" ON scan_runs FOR SELECT TO anon, authenticated USING (true);
  END IF;
END $$;

-- 2) APP STATE
CREATE TABLE IF NOT EXISTS app_state (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE app_state ENABLE ROW LEVEL SECURITY;

-- 3) TRADE EXECUTIONS
CREATE TABLE IF NOT EXISTS trade_executions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  signal_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('LONG', 'SHORT')),
  status TEXT NOT NULL DEFAULT 'PENDING',
  score NUMERIC,
  signal_entry NUMERIC,
  actual_entry NUMERIC,
  quantity NUMERIC,
  margin NUMERIC,
  notional NUMERIC,
  leverage NUMERIC,
  tp1 NUMERIC,
  tp2 NUMERIC,
  tp3 NUMERIC,
  sl NUMERIC,
  atr_pct NUMERIC,
  dry_run BOOLEAN DEFAULT FALSE,
  entry_order_id TEXT,
  bybit_order_id TEXT,
  tp1_order_id TEXT,
  tp2_order_id TEXT,
  tp3_order_id TEXT,
  sl_order_id TEXT,
  realized_pnl NUMERIC,
  unrealized_pnl NUMERIC,
  error TEXT,
  metadata JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  filled_at TIMESTAMPTZ,
  protected_at TIMESTAMPTZ,
  closed_at TIMESTAMPTZ
);

DROP INDEX IF EXISTS uq_trade_exec_signal_side;
CREATE UNIQUE INDEX IF NOT EXISTS uq_trade_exec_signal_side
  ON trade_executions (signal_id, side)
  WHERE status NOT IN ('FAILED', 'CANCELLED', 'REJECTED');

CREATE INDEX IF NOT EXISTS idx_trade_exec_status ON trade_executions (status);
CREATE INDEX IF NOT EXISTS idx_trade_exec_symbol ON trade_executions (symbol);
CREATE INDEX IF NOT EXISTS idx_trade_exec_created ON trade_executions (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_trade_exec_signal ON trade_executions (signal_id);

-- 4) SINGLE RUNNING SCAN LOCK
UPDATE scan_runs
   SET status = 'FAILED',
       error_message = COALESCE(error_message, 'Closed by migration 005'),
       completed_at = COALESCE(completed_at, NOW())
 WHERE status = 'RUNNING';

CREATE UNIQUE INDEX IF NOT EXISTS uniq_scan_runs_single_running
  ON scan_runs ((1))
  WHERE status = 'RUNNING';

-- 5) MULTI-USER
CREATE TABLE IF NOT EXISTS plans (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  price_cents INTEGER NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'usd',
  auto_trade BOOLEAN NOT NULL DEFAULT false,
  max_positions INTEGER NOT NULL DEFAULT 3,
  max_pairs INTEGER NOT NULL DEFAULT 50,
  features JSONB DEFAULT '[]'::jsonb,
  trial_days INTEGER DEFAULT 0,
  stripe_price_id TEXT,
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);

INSERT INTO plans (id, name, price_cents, auto_trade, max_positions, max_pairs, features, trial_days)
VALUES
  ('trial',  'Trial',  0,    false, 1,  5,   '["signals_view"]', 7),
  ('signal', 'Signal', 1900, false, 0,  50,  '["signals_view","telegram"]', 0),
  ('auto',   'Auto',   4900, true,  5,  100, '["signals_view","telegram","auto_trade"]', 0),
  ('pro',    'Pro',    9900, true,  15, 200, '["signals_view","telegram","auto_trade","priority"]', 0)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  plan TEXT NOT NULL DEFAULT 'trial' REFERENCES plans(id),
  trial_started_at TIMESTAMPTZ,
  trial_ends_at TIMESTAMPTZ,
  subscription_status TEXT NOT NULL DEFAULT 'trialing'
    CHECK (subscription_status IN ('trialing','active','past_due','canceled','expired')),
  stripe_customer_id TEXT,
  is_suspended BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
CREATE INDEX IF NOT EXISTS idx_users_plan ON users(plan);

CREATE TABLE IF NOT EXISTS subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_id TEXT REFERENCES plans(id),
  status TEXT NOT NULL DEFAULT 'trialing',
  stripe_subscription_id TEXT,
  stripe_price_id TEXT,
  current_period_end TIMESTAMPTZ,
  cancel_at_period_end BOOLEAN DEFAULT false,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_subs_user ON subscriptions(user_id);

CREATE TABLE IF NOT EXISTS user_exchange_keys (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  exchange TEXT NOT NULL DEFAULT 'bybit',
  encrypted_key TEXT NOT NULL,
  encrypted_secret TEXT NOT NULL,
  key_hint TEXT,
  updated_at TIMESTAMPTZ DEFAULT now(),
  PRIMARY KEY (user_id, exchange)
);

CREATE TABLE IF NOT EXISTS user_trading_settings (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  settings JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS admin_audit_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id UUID,
  action TEXT NOT NULL,
  meta JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_audit_created ON admin_audit_log(created_at DESC);

ALTER TABLE users ADD COLUMN IF NOT EXISTS telegram_chat_id TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS telegram_linked_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS telegram_link_code TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS telegram_link_code_expires TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_users_tg_chat ON users(telegram_chat_id);
CREATE INDEX IF NOT EXISTS idx_users_tg_code ON users(telegram_link_code);

-- 6) MULTI-EXCHANGE
ALTER TABLE signals ADD COLUMN IF NOT EXISTS exchange TEXT NOT NULL DEFAULT 'bybit';
ALTER TABLE signals DROP CONSTRAINT IF EXISTS signals_exchange_check;
ALTER TABLE signals ADD CONSTRAINT signals_exchange_check CHECK (exchange IN ('bybit','binance'));
CREATE INDEX IF NOT EXISTS idx_signals_exchange_status ON signals (exchange, status);

ALTER TABLE user_exchange_keys ADD COLUMN IF NOT EXISTS mode TEXT NOT NULL DEFAULT 'mock';
ALTER TABLE user_exchange_keys DROP CONSTRAINT IF EXISTS user_exchange_keys_mode_check;
ALTER TABLE user_exchange_keys ADD CONSTRAINT user_exchange_keys_mode_check CHECK (mode IN ('mock','live'));
ALTER TABLE user_exchange_keys ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ;
ALTER TABLE user_exchange_keys ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT now();
UPDATE user_exchange_keys SET mode = 'mock' WHERE mode IS NULL;

-- 7) USER EXCHANGE EXECUTIONS
ALTER TABLE trade_executions
  ADD COLUMN IF NOT EXISTS exchange TEXT NOT NULL DEFAULT 'bybit',
  ADD COLUMN IF NOT EXISTS mode TEXT,
  ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE trade_executions DROP CONSTRAINT IF EXISTS trade_executions_exchange_check;
ALTER TABLE trade_executions
  ADD CONSTRAINT trade_executions_exchange_check CHECK (exchange IN ('bybit', 'binance'));

ALTER TABLE trade_executions DROP CONSTRAINT IF EXISTS trade_executions_mode_check;
ALTER TABLE trade_executions
  ADD CONSTRAINT trade_executions_mode_check CHECK (mode IS NULL OR mode IN ('mock', 'live'));

DROP INDEX IF EXISTS uq_trade_exec_signal_side;
CREATE UNIQUE INDEX IF NOT EXISTS uq_trade_exec_user_exchange_signal_side
  ON trade_executions (
    (COALESCE(user_id, '00000000-0000-0000-0000-000000000000'::uuid)),
    exchange,
    signal_id,
    side
  )
  WHERE status NOT IN ('FAILED', 'CANCELLED');

CREATE INDEX IF NOT EXISTS idx_trade_exec_user_exchange_created
  ON trade_executions (user_id, exchange, created_at DESC);

-- 8) PAYMENTS / REFERRALS
ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_code TEXT UNIQUE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_by UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS wallet_balance NUMERIC NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS plan_expires_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_users_referral_code ON users(referral_code);
CREATE INDEX IF NOT EXISTS idx_users_referred_by ON users(referred_by);
CREATE INDEX IF NOT EXISTS idx_users_plan_expires ON users(plan_expires_at);

CREATE TABLE IF NOT EXISTS payment_settings (
  id TEXT PRIMARY KEY DEFAULT 'default',
  plan_price_usdt NUMERIC NOT NULL DEFAULT 49,
  plan_duration_days INTEGER NOT NULL DEFAULT 30,
  plan_name TEXT NOT NULL DEFAULT 'Pro',
  deposit_address_usdt TEXT,
  deposit_network TEXT NOT NULL DEFAULT 'TRC20',
  deposit_auto_confirm_minutes INTEGER NOT NULL DEFAULT 0,
  withdraw_min_usdt NUMERIC NOT NULL DEFAULT 10,
  withdraw_fee_usdt NUMERIC NOT NULL DEFAULT 1,
  withdraw_coins TEXT[] NOT NULL DEFAULT ARRAY['USDT','BTC','ETH','BNB'],
  referral_levels INTEGER NOT NULL DEFAULT 4,
  referral_rates NUMERIC[] NOT NULL DEFAULT ARRAY[10,5,3,2],
  updated_at TIMESTAMPTZ DEFAULT now()
);

INSERT INTO payment_settings (id) VALUES ('default')
ON CONFLICT (id) DO NOTHING;

ALTER TABLE payment_settings ADD COLUMN IF NOT EXISTS auto_deposit_enabled BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE payment_settings ADD COLUMN IF NOT EXISTS auto_withdraw_enabled BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE payment_settings ADD COLUMN IF NOT EXISTS auto_withdraw_max_usdt NUMERIC NOT NULL DEFAULT 50;
ALTER TABLE payment_settings ADD COLUMN IF NOT EXISTS deposit_auto_confirm_minutes INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS deposits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount_usdt NUMERIC NOT NULL,
  unique_amount NUMERIC,
  network TEXT NOT NULL DEFAULT 'TRC20',
  address TEXT,
  tx_hash TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','submitted','confirmed','rejected','expired')),
  note TEXT,
  confirmed_by UUID,
  confirmed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_deposits_user ON deposits(user_id);
CREATE INDEX IF NOT EXISTS idx_deposits_status ON deposits(status);
CREATE INDEX IF NOT EXISTS idx_deposits_created ON deposits(created_at DESC);

CREATE TABLE IF NOT EXISTS withdrawals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount_usdt NUMERIC NOT NULL,
  coin TEXT NOT NULL DEFAULT 'USDT',
  coin_amount NUMERIC,
  coin_price_usdt NUMERIC,
  address TEXT NOT NULL,
  network TEXT DEFAULT 'TRC20',
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','processing','completed','rejected','cancelled')),
  admin_note TEXT,
  processed_by UUID,
  processed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_withdrawals_user ON withdrawals(user_id);
CREATE INDEX IF NOT EXISTS idx_withdrawals_status ON withdrawals(status);

CREATE TABLE IF NOT EXISTS wallet_ledger (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  amount NUMERIC NOT NULL,
  balance_after NUMERIC,
  ref_type TEXT,
  ref_id TEXT,
  meta JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ledger_user ON wallet_ledger(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS referral_earnings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  earner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  from_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  level INTEGER NOT NULL,
  deposit_id UUID REFERENCES deposits(id) ON DELETE SET NULL,
  amount_usdt NUMERIC NOT NULL,
  rate_percent NUMERIC,
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ref_earn_earner ON referral_earnings(earner_id, created_at DESC);

-- 9) KYC
ALTER TABLE users ADD COLUMN IF NOT EXISTS country TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS country_code TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS kyc_status TEXT NOT NULL DEFAULT 'none';
DO $$ BEGIN
  ALTER TABLE users ADD CONSTRAINT users_kyc_status_check
    CHECK (kyc_status IN ('none', 'draft', 'pending', 'approved', 'rejected'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
ALTER TABLE users ADD COLUMN IF NOT EXISTS kyc_submitted_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS kyc_reviewed_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS kyc_reviewed_by UUID;
ALTER TABLE users ADD COLUMN IF NOT EXISTS kyc_review_note TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS kyc_data JSONB NOT NULL DEFAULT '{}'::jsonb;
CREATE INDEX IF NOT EXISTS idx_users_kyc_status ON users(kyc_status);
CREATE INDEX IF NOT EXISTS idx_users_country_code ON users(country_code);

-- 10) EMAIL VERIFY
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified boolean NOT NULL DEFAULT true;

-- 11) SK SYSTEM PRO
CREATE TABLE IF NOT EXISTS sk_setups (
  id              TEXT PRIMARY KEY,
  symbol          TEXT NOT NULL,
  dir             TEXT NOT NULL CHECK (dir IN ('LONG','SHORT')),
  strategy        TEXT NOT NULL DEFAULT 'sk_system_pro',
  primary_tf      TEXT NOT NULL DEFAULT '4h',
  stage           TEXT NOT NULL,
  max_stage       TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','CLOSED')),
  outcome         TEXT,
  score           INTEGER NOT NULL DEFAULT 0,
  quality         TEXT,
  a               JSONB,
  b               JSONB,
  c               JSONB,
  d               JSONB,
  fib             JSONB,
  entry           JSONB,
  hits            JSONB,
  invalidation    JSONB,
  analysis        JSONB,
  current_price   NUMERIC,
  close_reason    TEXT,
  scan_run_id     TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_scanned_at TIMESTAMPTZ,
  closed_at       TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_sk_setups_status   ON sk_setups (status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_sk_setups_symbol   ON sk_setups (symbol, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sk_setups_stage    ON sk_setups (stage);
CREATE INDEX IF NOT EXISTS idx_sk_setups_created  ON sk_setups (created_at DESC);

CREATE TABLE IF NOT EXISTS sk_setup_events (
  id        BIGSERIAL PRIMARY KEY,
  setup_id  TEXT NOT NULL REFERENCES sk_setups(id) ON DELETE CASCADE,
  type      TEXT NOT NULL DEFAULT 'STAGE',
  stage     TEXT NOT NULL,
  price     NUMERIC,
  note      TEXT,
  at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (setup_id, type, stage)
);
CREATE INDEX IF NOT EXISTS idx_sk_events_setup ON sk_setup_events (setup_id, at);

CREATE TABLE IF NOT EXISTS sk_setup_snapshots (
  id          BIGSERIAL PRIMARY KEY,
  setup_id    TEXT NOT NULL REFERENCES sk_setups(id) ON DELETE CASCADE,
  stage       TEXT NOT NULL,
  score       INTEGER,
  analysis    JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (setup_id, stage)
);
CREATE INDEX IF NOT EXISTS idx_sk_snapshots_setup ON sk_setup_snapshots (setup_id, created_at);

CREATE TABLE IF NOT EXISTS sk_scan_runs (
  id             TEXT PRIMARY KEY,
  status         TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','paused','stopped','completed')),
  universe       TEXT NOT NULL,
  top_n          INTEGER,
  ranking        TEXT,
  total          INTEGER NOT NULL DEFAULT 0,
  next_offset    INTEGER NOT NULL DEFAULT 0,
  analyzed       INTEGER NOT NULL DEFAULT 0,
  ok_count       INTEGER NOT NULL DEFAULT 0,
  failed_count   INTEGER NOT NULL DEFAULT 0,
  setups_found   INTEGER NOT NULL DEFAULT 0,
  current_symbol TEXT,
  paused_reason  TEXT,
  symbols        JSONB NOT NULL DEFAULT '[]'::jsonb,
  failed_symbols JSONB NOT NULL DEFAULT '[]'::jsonb,
  config         JSONB,
  owner_id       TEXT,
  started_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at    TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_sk_runs_started ON sk_scan_runs (started_at DESC);
ALTER TABLE sk_scan_runs ADD COLUMN IF NOT EXISTS owner_id TEXT;
CREATE INDEX IF NOT EXISTS idx_sk_runs_owner ON sk_scan_runs (owner_id, started_at DESC);

ALTER TABLE sk_setups          ENABLE ROW LEVEL SECURITY;
ALTER TABLE sk_setup_events    ENABLE ROW LEVEL SECURITY;
ALTER TABLE sk_setup_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE sk_scan_runs       ENABLE ROW LEVEL SECURITY;

-- ============================================================================
-- DONE — Next steps:
-- 1. App eke signup karanna
-- 2. Supabase SQL Editor eke:
--    UPDATE users SET role = 'admin' WHERE email = 'you@email.com';
-- 3. Vercel env set karanna (DEPLOY.md balanna)
-- ============================================================================


-- ===== AUTO GRANTS (appends for fresh installs) =====

-- Grants so API roles can use tables
GRANT USAGE ON SCHEMA public TO postgres, anon, authenticated, service_role;
GRANT ALL ON ALL TABLES IN SCHEMA public TO postgres, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO anon, authenticated;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO postgres, anon, authenticated, service_role;
ALTER TABLE IF EXISTS users DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS plans DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS subscriptions DISABLE ROW LEVEL SECURITY;


-- WEEX support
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
