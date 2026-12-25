-- Step 2: Idempotency key to prevent duplicate orders on Retry / flaky mobile networks
-- IMPORTANT: Review before applying to the live Supabase database.

BEGIN;

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS idempotency_key uuid;

CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_idempotency_key
  ON public.orders (idempotency_key)
  WHERE idempotency_key IS NOT NULL;

COMMIT;
