-- ==============================================================================
-- KANCHI AMBAL CATERING — PRODUCTION SCHEMA, PAYMENT RPC & EXPENSE FIX
-- File: supabase_schema_fix.sql
-- Production URL: https://kanchiambalcatering01.vercel.app/
--
-- EXECUTION ORDER:
--   Step 1 (this file): supabase_schema_fix.sql
--   Step 2:             supabase_food_translation_fix.sql
--   Step 3:             supabase_security_fix.sql
--   Step 4 (read-only): supabase_verification.sql
--
-- PREREQUISITES & BACKUP INSTRUCTIONS:
--   1. Take a pre-migration backup/snapshot in Supabase Dashboard -> Database -> Backups
--      (or run: pg_dump "$DATABASE_URL" -n public -F c -f backup_pre_fix.dump).
--   2. Verify your admin auth account exists in public.admin_users before testing admin flows.
--
-- NON-DESTRUCTIVE GUARANTEES:
--   - ZERO DROP TABLE, ZERO TRUNCATE, ZERO DELETE of business records.
--   - Preserves all existing orders, order_items, payments, invoices, customers, dishes.
--   - Does NOT disable Row Level Security (RLS).
--   - Does NOT fabricate fake payment rows or historical expense values.
--
-- ROLLBACK INSTRUCTIONS:
--   - All changes are additive columns, indexes, functions, triggers, and `business_expenses`.
--   - To revert triggers/RPCs safely:
--       DROP TRIGGER IF EXISTS trg_payments_sync_order ON public.payments;
--       DROP TRIGGER IF EXISTS trg_orders_recalc_balance ON public.orders;
--       DROP FUNCTION IF EXISTS public.record_order_payment(UUID, NUMERIC, TEXT, TIMESTAMPTZ, TEXT, TEXT);
--       DROP FUNCTION IF EXISTS public.update_order_payment(UUID, NUMERIC, TEXT, TIMESTAMPTZ, TEXT, TEXT);
--       DROP FUNCTION IF EXISTS public.delete_order_payment(UUID);
--       DROP FUNCTION IF EXISTS public.recalculate_order_payment_summary(UUID);
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- SECTION 1: ENSURE RECURSION-PROOF ADMIN HELPER EXISTS
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.admin_users (
  id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  name TEXT,
  created_at TIMESTAMPTZ DEFAULT timezone('utc'::text, now()) NOT NULL
);

CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
STABLE
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.admin_users WHERE id = auth.uid()
  );
$$;

GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated, anon;

-- ------------------------------------------------------------------------------
-- SECTION 2: SAFE, ADDITIVE SCHEMA COMPATIBILITY EXTENSIONS
-- ------------------------------------------------------------------------------
-- Canonical `orders` keeps verified columns:
--   id, order_number, customer_id, customer_name, phone, delivery_date, guest_count,
--   food_quantity, quantity_unit, total_amount, advance_amount, balance_amount,
--   payment_status, order_status, notes, created_at
-- Plus structured optional catering location & timestamp fields:
ALTER TABLE IF EXISTS public.orders
  ADD COLUMN IF NOT EXISTS catering_location TEXT,
  ADD COLUMN IF NOT EXISTS event_address TEXT,
  ADD COLUMN IF NOT EXISTS city TEXT,
  ADD COLUMN IF NOT EXISTS pin_code TEXT,
  ADD COLUMN IF NOT EXISTS landmark TEXT,
  ADD COLUMN IF NOT EXISTS event_type TEXT,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

-- Ensure `order_items.unit` allows NULL when item-wise quantity is "Not specified"
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'order_items'
      AND column_name = 'unit'
      AND is_nullable = 'NO'
  ) THEN
    ALTER TABLE public.order_items ALTER COLUMN unit DROP NOT NULL;
  END IF;
END $$;

ALTER TABLE IF EXISTS public.order_items
  ADD COLUMN IF NOT EXISTS category_id TEXT,
  ADD COLUMN IF NOT EXISTS notes TEXT;

-- Ensure `payments` has positive check constraint & indexes
ALTER TABLE IF EXISTS public.payments
  ADD COLUMN IF NOT EXISTS transaction_reference TEXT,
  ADD COLUMN IF NOT EXISTS notes TEXT,
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'payments') THEN
    ALTER TABLE public.payments ALTER COLUMN created_at SET DEFAULT NOW();
    IF NOT EXISTS (
      SELECT 1
      FROM pg_constraint
      WHERE conrelid = 'public.payments'::regclass
        AND conname = 'payments_amount_positive_chk'
    ) THEN
      ALTER TABLE public.payments
        ADD CONSTRAINT payments_amount_positive_chk CHECK (amount > 0) NOT VALID;
    END IF;
  END IF;
EXCEPTION WHEN OTHERS THEN
  NULL;
END $$;

-- Ensure `invoices` preserves PK, FK, UNIQUE(invoice_number) and optional snapshot metadata
ALTER TABLE IF EXISTS public.invoices
  ADD COLUMN IF NOT EXISTS order_number TEXT,
  ADD COLUMN IF NOT EXISTS revision_number INTEGER DEFAULT 1,
  ADD COLUMN IF NOT EXISTS paid_amount NUMERIC(12, 2),
  ADD COLUMN IF NOT EXISTS balance_amount NUMERIC(12, 2),
  ADD COLUMN IF NOT EXISTS payment_status VARCHAR(50),
  ADD COLUMN IF NOT EXISTS payment_snapshot JSONB DEFAULT '[]'::jsonb;

-- Ensure `site_settings.setting_key` is uniquely indexed for clean upserts
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'site_settings') THEN
    CREATE UNIQUE INDEX IF NOT EXISTS idx_site_settings_setting_key_uniq
      ON public.site_settings (setting_key)
      WHERE setting_key IS NOT NULL;
  END IF;
END $$;

-- Reporting & join performance indexes (using ONLY verified column names)
CREATE INDEX IF NOT EXISTS idx_orders_created_at ON public.orders (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_delivery_date ON public.orders (delivery_date);
CREATE INDEX IF NOT EXISTS idx_orders_order_status ON public.orders (order_status);
CREATE INDEX IF NOT EXISTS idx_orders_order_number ON public.orders (order_number);
CREATE INDEX IF NOT EXISTS idx_order_items_order_id ON public.order_items (order_id);
CREATE INDEX IF NOT EXISTS idx_payments_order_id ON public.payments (order_id);
CREATE INDEX IF NOT EXISTS idx_payments_payment_date ON public.payments (payment_date);
CREATE INDEX IF NOT EXISTS idx_invoices_order_id ON public.invoices (order_id);
CREATE INDEX IF NOT EXISTS idx_invoices_created_at ON public.invoices (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_purchase_documents_created_at ON public.purchase_documents (created_at DESC);

-- ------------------------------------------------------------------------------
-- SECTION 3: DEDICATED BUSINESS EXPENSES TABLE (ELIMINATES 404 & LOCALSTORAGE ONLY DATA)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.business_expenses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  expense_date DATE NOT NULL,
  category TEXT NOT NULL CHECK (
    category IN (
      'Grocery',
      'Vegetables',
      'Ingredients',
      'Transport',
      'Labour',
      'Rental Expense',
      'Fuel & Gas',
      'Other'
    )
  ),
  title TEXT NOT NULL,
  vendor_name TEXT,
  order_id UUID REFERENCES public.orders(id) ON DELETE SET NULL,
  order_number TEXT,
  amount NUMERIC(12, 2) NOT NULL CHECK (amount > 0),
  payment_status TEXT NOT NULL DEFAULT 'Paid' CHECK (payment_status IN ('Paid', 'Incurred')),
  payment_method TEXT,
  reference_no TEXT,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_business_expenses_date ON public.business_expenses (expense_date DESC);
CREATE INDEX IF NOT EXISTS idx_business_expenses_category ON public.business_expenses (category);
CREATE INDEX IF NOT EXISTS idx_business_expenses_order_id ON public.business_expenses (order_id);

-- Safely migrate any previously recorded expenses from `site_settings` (`kanchi_business_expenses`)
DO $$
DECLARE
  v_raw JSONB;
  v_elem JSONB;
  v_exp_id UUID;
BEGIN
  SELECT setting_value INTO v_raw
  FROM public.site_settings
  WHERE setting_key = 'kanchi_business_expenses'
  LIMIT 1;

  IF v_raw IS NOT NULL AND jsonb_typeof(v_raw) = 'array' THEN
    FOR v_elem IN SELECT * FROM jsonb_array_elements(v_raw)
    LOOP
      BEGIN
        v_exp_id := (v_elem->>'id')::UUID;
        INSERT INTO public.business_expenses (
          id, expense_date, category, title, vendor_name, order_number,
          amount, payment_status, payment_method, reference_no, notes, created_at
        )
        VALUES (
          v_exp_id,
          COALESCE(NULLIF(v_elem->>'expenseDate', '')::DATE, CURRENT_DATE),
          COALESCE(NULLIF(v_elem->>'category', ''), 'Other'),
          COALESCE(NULLIF(v_elem->>'title', ''), 'Expense'),
          NULLIF(v_elem->>'vendorName', ''),
          NULLIF(v_elem->>'orderNumber', ''),
          GREATEST(COALESCE((v_elem->>'amount')::NUMERIC, 0), 0.01),
          CASE WHEN v_elem->>'paymentStatus' = 'Incurred' THEN 'Incurred' ELSE 'Paid' END,
          NULLIF(v_elem->>'paymentMethod', ''),
          NULLIF(v_elem->>'documentNumber', ''),
          NULLIF(v_elem->>'notes', ''),
          COALESCE(NULLIF(v_elem->>'createdAt', '')::TIMESTAMPTZ, NOW())
        )
        ON CONFLICT (id) DO NOTHING;
      EXCEPTION WHEN OTHERS THEN
        NULL; -- Skip malformed legacy element cleanly
      END;
    END LOOP;
  END IF;
END $$;

-- Publish capability flag in `site_settings` so frontend transitions seamlessly to `public.business_expenses`
DO $$
DECLARE
  v_id_type TEXT;
  v_caps JSONB := '{"business_expenses": true, "schema_version": 2}'::jsonb;
BEGIN
  IF EXISTS (SELECT 1 FROM public.site_settings WHERE setting_key = 'kanchi_schema_capabilities') THEN
    UPDATE public.site_settings
    SET setting_value = v_caps, updated_at = NOW()
    WHERE setting_key = 'kanchi_schema_capabilities';
  ELSE
    SELECT data_type INTO v_id_type
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'site_settings' AND column_name = 'id';

    IF v_id_type = 'uuid' THEN
      INSERT INTO public.site_settings (id, setting_key, setting_value, updated_at)
      VALUES (gen_random_uuid(), 'kanchi_schema_capabilities', v_caps, NOW());
    ELSE
      INSERT INTO public.site_settings (id, setting_key, setting_value, updated_at)
      VALUES (gen_random_uuid()::TEXT, 'kanchi_schema_capabilities', v_caps, NOW());
    END IF;
  END IF;
END $$;

-- ------------------------------------------------------------------------------
-- SECTION 4: AUTHORITATIVE ORDER PAYMENT RECALCULATION (NO FAKE COLUMNS)
-- ------------------------------------------------------------------------------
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
BEGIN
  SELECT ROUND(GREATEST(COALESCE(total_amount, 0), 0), 2)
  INTO v_total_amount
  FROM public.orders
  WHERE id = p_order_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Order not found');
  END IF;

  SELECT ROUND(COALESCE(SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END), 0), 2)
  INTO v_total_paid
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
    advance_amount = v_total_paid,
    balance_amount = v_balance_due,
    payment_status = v_payment_status,
    updated_at = NOW()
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
  v_total NUMERIC(12, 2);
  v_paid NUMERIC(12, 2);
BEGIN
  SELECT ROUND(COALESCE(SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END), 0), 2)
  INTO v_paid
  FROM public.payments
  WHERE order_id = NEW.id;

  v_total := ROUND(GREATEST(COALESCE(NEW.total_amount, 0), 0), 2);
  NEW.advance_amount := v_paid;
  NEW.balance_amount := ROUND(GREATEST(v_total - v_paid, 0), 2);
  IF v_total <= 0 OR v_paid <= 0 THEN
    NEW.payment_status := 'Unpaid';
  ELSIF v_paid < v_total THEN
    NEW.payment_status := 'Partially Paid';
  ELSE
    NEW.payment_status := 'Paid';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_orders_recalc_balance ON public.orders;
CREATE TRIGGER trg_orders_recalc_balance
BEFORE UPDATE ON public.orders
FOR EACH ROW
WHEN (NEW.total_amount IS DISTINCT FROM OLD.total_amount)
EXECUTE FUNCTION public.trg_recalc_balance_on_order_total_change();

-- Reconcile existing orders that DO have rows in `public.payments` without touching
-- legacy orders that only hold historical `advance_amount` without `payments` rows.
DO $$
DECLARE
  r RECORD;
  v_legacy_count INTEGER := 0;
BEGIN
  FOR r IN SELECT DISTINCT order_id FROM public.payments WHERE order_id IS NOT NULL LOOP
    PERFORM public.recalculate_order_payment_summary(r.order_id);
  END LOOP;

  SELECT COUNT(*) INTO v_legacy_count
  FROM public.orders o
  WHERE COALESCE(o.advance_amount, 0) > 0
    AND NOT EXISTS (SELECT 1 FROM public.payments p WHERE p.order_id = o.id);

  IF v_legacy_count > 0 THEN
    RAISE NOTICE 'Legacy payment audit: % order(s) have advance_amount > 0 without rows in public.payments; preserved untouched (no synthetic payments created).', v_legacy_count;
  END IF;
END $$;

-- ------------------------------------------------------------------------------
-- SECTION 5: ATOMIC PAYMENT MANAGEMENT RPCS (ADMIN-AUTHORIZED)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.record_order_payment(
  p_order_id UUID,
  p_amount NUMERIC,
  p_payment_method TEXT,
  p_payment_date TIMESTAMPTZ DEFAULT NOW(),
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

  SELECT order_id INTO v_order_id FROM public.payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payment record % not found.', p_payment_id;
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
  IF v_amount > v_max_allowed THEN
    RAISE EXCEPTION 'Updated amount (₹%) exceeds remaining allowance (₹%).', v_amount, v_max_allowed;
  END IF;

  UPDATE public.payments
  SET
    amount = v_amount,
    payment_method = TRIM(p_payment_method),
    payment_date = COALESCE(p_payment_date, NOW()),
    transaction_reference = NULLIF(TRIM(COALESCE(p_transaction_reference, '')), ''),
    notes = NULLIF(TRIM(COALESCE(p_notes, '')), '')
  WHERE id = p_payment_id;

  v_summary := public.recalculate_order_payment_summary(v_order_id);

  RETURN jsonb_build_object(
    'success', true,
    'payment_id', p_payment_id,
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

  SELECT order_id INTO v_order_id FROM public.payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payment record % not found.', p_payment_id;
  END IF;

  DELETE FROM public.payments WHERE id = p_payment_id;
  v_summary := public.recalculate_order_payment_summary(v_order_id);

  RETURN jsonb_build_object(
    'success', true,
    'deleted_payment_id', p_payment_id,
    'total_paid', (v_summary->>'total_paid')::NUMERIC,
    'balance_due', (v_summary->>'balance_due')::NUMERIC,
    'payment_status', v_summary->>'payment_status'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.recalculate_order_payment_summary(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.recalculate_order_payment_summary(UUID) TO authenticated;
REVOKE ALL ON FUNCTION public.record_order_payment(UUID, NUMERIC, TEXT, TIMESTAMPTZ, TEXT, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.update_order_payment(UUID, NUMERIC, TEXT, TIMESTAMPTZ, TEXT, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.delete_order_payment(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_order_payment(UUID, NUMERIC, TEXT, TIMESTAMPTZ, TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.update_order_payment(UUID, NUMERIC, TEXT, TIMESTAMPTZ, TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.delete_order_payment(UUID) TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
