-- Step 4: Persist combo discount amount on orders for transparent receipts & reporting
-- IMPORTANT: Review before applying to the live Supabase database.

BEGIN;

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS discount_amount numeric NOT NULL DEFAULT 0
  CHECK (discount_amount >= 0);

COMMIT;
