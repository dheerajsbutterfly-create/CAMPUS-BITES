-- Daily sales summary performance index for Asia/Kolkata date-range queries
-- IMPORTANT: Review before applying to the live Supabase database.
-- Reuses existing public.products.is_active and public.orders columns (no duplicate columns).

BEGIN;

CREATE INDEX IF NOT EXISTS idx_orders_paid_created_at
  ON public.orders (created_at DESC)
  WHERE status = 'paid';

COMMIT;
