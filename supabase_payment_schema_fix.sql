-- ==============================================================================
-- KANCHI AMBAL CATERING — PAYMENT SCHEMA COMPATIBILITY & SYNC MIGRATION
-- ==============================================================================
-- File: supabase_payment_schema_fix.sql
-- Target Project: https://szdvgehgqzijgctswone.supabase.co
--
-- PURPOSE:
-- 1. Aligns `public.payments` cleanly with the confirmed live schema:
--    id, order_id, amount, payment_method, payment_date, notes,
--    created_at (TIMESTAMPTZ DEFAULT NOW(), preserving historical NULLs),
--    transaction_reference (TEXT, nullable).
--    NOTE: Does NOT add or require `updated_at` on `public.payments`, and never
--    overwrites historical payment timestamps.
-- 2. Aligns `public.orders` and `public.invoices` summary & revision columns safely.
-- 3. Replaces payment RPCs and triggers using exact column names
--    (`transaction_reference` / `p_transaction_reference`) and NULL-safe ordering
--    (`payment_date ASC, created_at ASC NULLS LAST`).
-- 4. Preserves all existing orders, genuine payments, invoices, Supabase Auth, and RLS.
-- 5. Reloads PostgREST schema cache (`NOTIFY pgrst, 'reload schema'`).
-- ==============================================================================

-- ==============================================================================
-- SECTION 1: NON-DESTRUCTIVE PAYMENTS SCHEMA ALIGNMENT
-- ==============================================================================
ALTER TABLE public.payments
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS transaction_reference TEXT,
  ADD COLUMN IF NOT EXISTS notes TEXT;

ALTER TABLE public.payments
  ALTER COLUMN created_at SET DEFAULT NOW();

-- If an earlier draft added `transaction_ref`, backfill into `transaction_reference` safely
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'payments' AND column_name = 'transaction_ref'
  ) THEN
    UPDATE public.payments
    SET transaction_reference = COALESCE(transaction_reference, transaction_ref)
    WHERE transaction_reference IS NULL AND transaction_ref IS NOT NULL;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.payments'::regclass
      AND conname = 'payments_amount_positive_chk'
  ) THEN
    ALTER TABLE public.payments
      ADD CONSTRAINT payments_amount_positive_chk CHECK (amount > 0);
  END IF;
EXCEPTION WHEN OTHERS THEN
  NULL;
END $$;

CREATE INDEX IF NOT EXISTS idx_payments_order_id ON public.payments(order_id);
CREATE INDEX IF NOT EXISTS idx_payments_payment_date ON public.payments(payment_date);

-- ==============================================================================
-- SECTION 2: ORDERS & INVOICES COMPATIBILITY COLUMNS
-- ==============================================================================
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS order_number VARCHAR(64),
  ADD COLUMN IF NOT EXISTS total_amount NUMERIC(12, 2) DEFAULT 0,
  ADD COLUMN IF NOT EXISTS paid_amount NUMERIC(12, 2) DEFAULT 0,
  ADD COLUMN IF NOT EXISTS advance_amount NUMERIC(12, 2) DEFAULT 0,
  ADD COLUMN IF NOT EXISTS balance_amount NUMERIC(12, 2) DEFAULT 0,
  ADD COLUMN IF NOT EXISTS balance_paid NUMERIC(12, 2) DEFAULT 0,
  ADD COLUMN IF NOT EXISTS payment_status VARCHAR(50) DEFAULT 'Unpaid',
  ADD COLUMN IF NOT EXISTS payments JSONB DEFAULT '[]'::jsonb;

ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS invoice_number VARCHAR(64),
  ADD COLUMN IF NOT EXISTS order_id UUID REFERENCES public.orders(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS order_number VARCHAR(64),
  ADD COLUMN IF NOT EXISTS invoice_date DATE DEFAULT CURRENT_DATE,
  ADD COLUMN IF NOT EXISTS total_amount NUMERIC(12, 2) DEFAULT 0,
  ADD COLUMN IF NOT EXISTS paid_amount NUMERIC(12, 2) DEFAULT 0,
  ADD COLUMN IF NOT EXISTS balance_amount NUMERIC(12, 2) DEFAULT 0,
  ADD COLUMN IF NOT EXISTS payment_status VARCHAR(50) DEFAULT 'Unpaid',
  ADD COLUMN IF NOT EXISTS revision_number INTEGER DEFAULT 1,
  ADD COLUMN IF NOT EXISTS payment_snapshot JSONB DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS generated_at TIMESTAMPTZ DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_invoices_order_id ON public.invoices(order_id);

-- ==============================================================================
-- SECTION 3: AUTHORITATIVE PAYMENT SUMMARY RECALCULATION
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.recalculate_order_payment_summary(p_order_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_total_amount NUMERIC(12, 2);
  v_total_paid NUMERIC(12, 2);
  v_balance_due NUMERIC(12, 2);
  v_payment_status TEXT;
  v_payments_json JSONB;
BEGIN
  SELECT ROUND(GREATEST(COALESCE(total_amount, 0), 0), 2)
  INTO v_total_amount
  FROM public.orders
  WHERE id = p_order_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Order not found');
  END IF;

  SELECT
    ROUND(COALESCE(SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END), 0), 2),
    COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'id', id,
          'orderId', order_id,
          'amount', ROUND(amount, 2),
          'date', to_char(payment_date AT TIME ZONE 'UTC', 'YYYY-MM-DD'),
          'method', payment_method,
          'transactionRef', transaction_reference,
          'note', notes,
          'createdAt', created_at
        )
        ORDER BY payment_date ASC, created_at ASC NULLS LAST, id ASC
      ) FILTER (WHERE amount > 0),
      '[]'::jsonb
    )
  INTO v_total_paid, v_payments_json
  FROM public.payments
  WHERE order_id = p_order_id;

  v_balance_due := ROUND(GREATEST(v_total_amount - v_total_paid, 0), 2);

  IF v_total_amount <= 0 OR v_total_paid <= 0 THEN
    v_payment_status := 'Unpaid';
  ELSIF v_total_paid < v_total_amount THEN
    v_payment_status := 'Partially Paid';
  ELSE
    v_payment_status := 'Paid';
  END IF;

  UPDATE public.orders
  SET
    paid_amount = v_total_paid,
    advance_amount = v_total_paid,
    balance_amount = v_balance_due,
    balance_paid = 0,
    payment_status = v_payment_status,
    payments = v_payments_json
  WHERE id = p_order_id;

  RETURN jsonb_build_object(
    'success', true,
    'order_id', p_order_id,
    'total_amount', v_total_amount,
    'total_paid', v_total_paid,
    'balance_due', v_balance_due,
    'payment_status', v_payment_status
  );
END;
$$;

-- ==============================================================================
-- SECTION 4: TRIGGERS ON PAYMENTS & ORDERS
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.trg_sync_order_on_payment_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM public.recalculate_order_payment_summary(OLD.order_id);
    RETURN OLD;
  ELSE
    PERFORM public.recalculate_order_payment_summary(NEW.order_id);
    IF TG_OP = 'UPDATE' AND OLD.order_id IS DISTINCT FROM NEW.order_id THEN
      PERFORM public.recalculate_order_payment_summary(OLD.order_id);
    END IF;
    RETURN NEW;
  END IF;
END;
$$;

DROP TRIGGER IF EXISTS trg_payments_sync_order ON public.payments;
CREATE TRIGGER trg_payments_sync_order
AFTER INSERT OR UPDATE OR DELETE ON public.payments
FOR EACH ROW
EXECUTE FUNCTION public.trg_sync_order_on_payment_change();

CREATE OR REPLACE FUNCTION public.trg_recalc_balance_on_order_total_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_total_paid NUMERIC(12, 2);
BEGIN
  SELECT ROUND(COALESCE(SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END), 0), 2)
  INTO v_total_paid
  FROM public.payments
  WHERE order_id = NEW.id;

  NEW.total_amount := ROUND(GREATEST(COALESCE(NEW.total_amount, 0), 0), 2);
  NEW.paid_amount := v_total_paid;
  NEW.advance_amount := v_total_paid;
  NEW.balance_amount := ROUND(GREATEST(NEW.total_amount - v_total_paid, 0), 2);
  NEW.balance_paid := 0;

  IF NEW.total_amount <= 0 OR v_total_paid <= 0 THEN
    NEW.payment_status := 'Unpaid';
  ELSIF v_total_paid < NEW.total_amount THEN
    NEW.payment_status := 'Partially Paid';
  ELSE
    NEW.payment_status := 'Paid';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_orders_recalc_balance ON public.orders;
CREATE TRIGGER trg_orders_recalc_balance
BEFORE UPDATE OF total_amount ON public.orders
FOR EACH ROW
EXECUTE FUNCTION public.trg_recalc_balance_on_order_total_change();

-- ==============================================================================
-- SECTION 5: ATOMIC ADMIN-AUTHORIZED PAYMENT RPCs (NO `payments.updated_at`)
-- ==============================================================================
DROP FUNCTION IF EXISTS public.record_order_payment(UUID, NUMERIC, TEXT, TIMESTAMPTZ, TEXT);
DROP FUNCTION IF EXISTS public.record_order_payment(UUID, NUMERIC, TEXT, TIMESTAMPTZ, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.update_order_payment(UUID, NUMERIC, TEXT, TIMESTAMPTZ, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.delete_order_payment(UUID);

CREATE OR REPLACE FUNCTION public.record_order_payment(
  p_order_id UUID,
  p_amount NUMERIC,
  p_payment_method TEXT,
  p_payment_date TIMESTAMPTZ,
  p_notes TEXT DEFAULT NULL,
  p_transaction_reference TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_payment_id UUID;
  v_total_amount NUMERIC(12, 2);
  v_existing_paid NUMERIC(12, 2);
  v_remaining NUMERIC(12, 2);
  v_amount NUMERIC(12, 2);
  v_summary JSONB;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Unauthorized: Only administrators may record payments.';
  END IF;

  v_amount := ROUND(COALESCE(p_amount, 0), 2);
  IF v_amount <= 0 THEN
    RAISE EXCEPTION 'Payment amount must be greater than ₹0.';
  END IF;

  IF p_payment_method IS NULL OR LENGTH(TRIM(p_payment_method)) = 0 THEN
    RAISE EXCEPTION 'Payment method is required.';
  END IF;

  SELECT ROUND(GREATEST(COALESCE(total_amount, 0), 0), 2)
  INTO v_total_amount
  FROM public.orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Order % not found.', p_order_id;
  END IF;

  IF v_total_amount <= 0 THEN
    RAISE EXCEPTION 'Order Total Amount must be set above ₹0 before recording payments.';
  END IF;

  SELECT ROUND(COALESCE(SUM(amount), 0), 2)
  INTO v_existing_paid
  FROM public.payments
  WHERE order_id = p_order_id;

  v_remaining := ROUND(GREATEST(v_total_amount - v_existing_paid, 0), 2);
  IF v_amount > v_remaining THEN
    RAISE EXCEPTION 'Payment amount (₹%) exceeds remaining balance due (₹%).', v_amount, v_remaining;
  END IF;

  INSERT INTO public.payments (
    order_id,
    amount,
    payment_method,
    payment_date,
    transaction_reference,
    notes
  )
  VALUES (
    p_order_id,
    v_amount,
    TRIM(p_payment_method),
    COALESCE(p_payment_date, NOW()),
    NULLIF(TRIM(COALESCE(p_transaction_reference, '')), ''),
    NULLIF(TRIM(COALESCE(p_notes, '')), '')
  )
  RETURNING id INTO v_payment_id;

  v_summary := public.recalculate_order_payment_summary(p_order_id);

  RETURN jsonb_build_object(
    'success', true,
    'payment_id', v_payment_id,
    'total_paid', (v_summary->>'total_paid')::NUMERIC,
    'balance_due', (v_summary->>'balance_due')::NUMERIC,
    'payment_status', v_summary->>'payment_status'
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.update_order_payment(
  p_payment_id UUID,
  p_amount NUMERIC,
  p_payment_method TEXT,
  p_payment_date TIMESTAMPTZ,
  p_notes TEXT DEFAULT NULL,
  p_transaction_reference TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order_id UUID;
  v_total_amount NUMERIC(12, 2);
  v_other_paid NUMERIC(12, 2);
  v_max_allowed NUMERIC(12, 2);
  v_amount NUMERIC(12, 2);
  v_summary JSONB;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Unauthorized: Only administrators may update payments.';
  END IF;

  SELECT order_id INTO v_order_id FROM public.payments WHERE id = p_payment_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payment record not found.';
  END IF;

  v_amount := ROUND(COALESCE(p_amount, 0), 2);
  IF v_amount <= 0 THEN
    RAISE EXCEPTION 'Payment amount must be greater than ₹0.';
  END IF;

  SELECT ROUND(GREATEST(COALESCE(total_amount, 0), 0), 2)
  INTO v_total_amount
  FROM public.orders
  WHERE id = v_order_id
  FOR UPDATE;

  SELECT ROUND(COALESCE(SUM(amount), 0), 2)
  INTO v_other_paid
  FROM public.payments
  WHERE order_id = v_order_id AND id <> p_payment_id;

  v_max_allowed := ROUND(GREATEST(v_total_amount - v_other_paid, 0), 2);
  IF v_total_amount > 0 AND v_amount > v_max_allowed THEN
    RAISE EXCEPTION 'Updated amount (₹%) exceeds allowed balance (₹%).', v_amount, v_max_allowed;
  END IF;

  UPDATE public.payments
  SET
    amount = v_amount,
    payment_method = TRIM(COALESCE(p_payment_method, payment_method)),
    payment_date = COALESCE(p_payment_date, payment_date),
    transaction_reference = NULLIF(TRIM(COALESCE(p_transaction_reference, '')), ''),
    notes = NULLIF(TRIM(COALESCE(p_notes, '')), '')
  WHERE id = p_payment_id;

  v_summary := public.recalculate_order_payment_summary(v_order_id);

  RETURN jsonb_build_object(
    'success', true,
    'payment_id', p_payment_id,
    'order_id', v_order_id,
    'total_paid', (v_summary->>'total_paid')::NUMERIC,
    'balance_due', (v_summary->>'balance_due')::NUMERIC,
    'payment_status', v_summary->>'payment_status'
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.delete_order_payment(p_payment_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order_id UUID;
  v_summary JSONB;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Unauthorized: Only administrators may delete payments.';
  END IF;

  DELETE FROM public.payments
  WHERE id = p_payment_id
  RETURNING order_id INTO v_order_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payment record not found.';
  END IF;

  v_summary := public.recalculate_order_payment_summary(v_order_id);

  RETURN jsonb_build_object(
    'success', true,
    'deleted_payment_id', p_payment_id,
    'order_id', v_order_id,
    'total_paid', (v_summary->>'total_paid')::NUMERIC,
    'balance_due', (v_summary->>'balance_due')::NUMERIC,
    'payment_status', v_summary->>'payment_status'
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.recalculate_order_payment_summary(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.record_order_payment(UUID, NUMERIC, TEXT, TIMESTAMPTZ, TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.update_order_payment(UUID, NUMERIC, TEXT, TIMESTAMPTZ, TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.delete_order_payment(UUID) TO authenticated;

-- ==============================================================================
-- SECTION 6: SAFE NON-DESTRUCTIVE REPAIR & SCHEMA CACHE RELOAD
-- ==============================================================================
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN SELECT id FROM public.orders LOOP
    PERFORM public.recalculate_order_payment_summary(r.id);
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';
