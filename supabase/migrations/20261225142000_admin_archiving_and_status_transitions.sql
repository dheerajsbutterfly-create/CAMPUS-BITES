-- Step 3 (and Step 5 cancelled status): Admin reliability, order archiving & status transition guards
-- IMPORTANT: Review before applying to the live Supabase database.

BEGIN;

-- 1. Support soft-archiving so paid orders are never permanently deleted.
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS archived_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_orders_archived_at
  ON public.orders (archived_at)
  WHERE archived_at IS NOT NULL;

-- 2. Allow 'cancelled' status (for customer-cancelled pending orders).
ALTER TABLE public.orders
  DROP CONSTRAINT IF EXISTS orders_status_check;

ALTER TABLE public.orders
  ADD CONSTRAINT orders_status_check
  CHECK (status = ANY (ARRAY['pending'::text, 'accepted'::text, 'rejected'::text, 'cancelled'::text, 'paid'::text]));

-- 3. Enforce valid status transitions at the database level:
--      pending  -> accepted | rejected | cancelled
--      accepted -> paid
--    No-op updates (same status) remain allowed (e.g., archiving or editing notes).
CREATE OR REPLACE FUNCTION public.enforce_order_status_transition()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NEW;
  END IF;

  IF OLD.status = 'pending' AND NEW.status IN ('accepted', 'rejected', 'cancelled') THEN
    RETURN NEW;
  END IF;

  IF OLD.status = 'accepted' AND NEW.status = 'paid' THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'Invalid order status transition from "%" to "%".', OLD.status, NEW.status
    USING ERRCODE = 'check_violation';
END;
$$;

DROP TRIGGER IF EXISTS trg_orders_enforce_status_transition ON public.orders;
CREATE TRIGGER trg_orders_enforce_status_transition
  BEFORE UPDATE OF status ON public.orders
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_order_status_transition();

-- 4. Never allow permanent deletion of paid orders (archive them instead).
CREATE OR REPLACE FUNCTION public.prevent_delete_paid_order()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
  IF OLD.status = 'paid' OR OLD.payment_status = 'Paid' THEN
    RAISE EXCEPTION 'Paid orders cannot be permanently deleted. Archive them instead.'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trg_orders_prevent_delete_paid ON public.orders;
CREATE TRIGGER trg_orders_prevent_delete_paid
  BEFORE DELETE ON public.orders
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_delete_paid_order();

COMMIT;
