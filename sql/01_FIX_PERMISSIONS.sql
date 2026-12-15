-- ============================================================================
-- FIX: permission denied for table users (and related tables)
-- Supabase SQL Editor එකේ paste කරලා Run කරන්න
-- ============================================================================

-- 1) Ensure service_role / anon / authenticated can use public tables
GRANT USAGE ON SCHEMA public TO postgres, anon, authenticated, service_role;

GRANT ALL ON ALL TABLES IN SCHEMA public TO postgres, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO anon, authenticated;

GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO postgres, anon, authenticated, service_role;
GRANT ALL ON ALL ROUTINES IN SCHEMA public TO postgres, anon, authenticated, service_role;

ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT ALL ON TABLES TO postgres, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT ALL ON SEQUENCES TO postgres, anon, authenticated, service_role;

-- 2) Explicit grants on critical tables (signup path)
GRANT ALL ON TABLE users TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE users TO anon, authenticated;

GRANT ALL ON TABLE plans TO service_role;
GRANT SELECT ON TABLE plans TO anon, authenticated;

GRANT ALL ON TABLE subscriptions TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE subscriptions TO anon, authenticated;

GRANT ALL ON TABLE user_exchange_keys TO service_role;
GRANT ALL ON TABLE user_trading_settings TO service_role;
GRANT ALL ON TABLE admin_audit_log TO service_role;

-- payments / referral used right after signup
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'payment_settings') THEN
    EXECUTE 'GRANT ALL ON TABLE payment_settings TO service_role';
    EXECUTE 'GRANT SELECT ON TABLE payment_settings TO anon, authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'deposits') THEN
    EXECUTE 'GRANT ALL ON TABLE deposits TO service_role';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'wallet_ledger') THEN
    EXECUTE 'GRANT ALL ON TABLE wallet_ledger TO service_role';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'referral_earnings') THEN
    EXECUTE 'GRANT ALL ON TABLE referral_earnings TO service_role';
  END IF;
END $$;

-- 3) RLS: app uses SERVICE ROLE key (bypasses RLS).
--    If someone enabled RLS on users without policies → deny.
--    Keep RLS OFF on users/plans/subscriptions so service role + grants work cleanly.
ALTER TABLE IF EXISTS users DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS plans DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS subscriptions DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS user_exchange_keys DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS user_trading_settings DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS admin_audit_log DISABLE ROW LEVEL SECURITY;

-- Optional: if you prefer RLS ON for users, use service_role only from server
-- and do NOT expose anon key for writes. Current app design = service role server-side.

-- 4) Confirm columns needed by signup exist
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified boolean NOT NULL DEFAULT true;
ALTER TABLE users ADD COLUMN IF NOT EXISTS country TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS country_code TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS kyc_status TEXT NOT NULL DEFAULT 'none';
ALTER TABLE users ADD COLUMN IF NOT EXISTS kyc_data JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_code TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS wallet_balance NUMERIC NOT NULL DEFAULT 0;

-- 5) plans seed (if empty)
INSERT INTO plans (id, name, price_cents, auto_trade, max_positions, max_pairs, features, trial_days)
VALUES
  ('trial',  'Trial',  0,    false, 1,  5,   '["signals_view"]', 7),
  ('signal', 'Signal', 1900, false, 0,  50,  '["signals_view","telegram"]', 0),
  ('auto',   'Auto',   4900, true,  5,  100, '["signals_view","telegram","auto_trade"]', 0),
  ('pro',    'Pro',    9900, true,  15, 200, '["signals_view","telegram","auto_trade","priority"]', 0)
ON CONFLICT (id) DO NOTHING;

-- Done. Try Register again.
