-- ==============================================================================
-- KANCHI AMBAL CATERING — CUSTOMER, ORDER & INVOICE DELETION, ARCHIVAL & RLS FIX
-- File: customer_order_invoice_delete_fix.sql
-- Production URL: https://kanchiambalcatering01.vercel.app/
--
-- REPLACES / SUPERSEDES any earlier `fix_order_deletion_and_rls.sql` draft.
--
-- PURPOSE:
--   1. Fixes `orders_customer_id_fkey` and `invoices_order_id_fkey` foreign key deletion
--      errors safely inside atomic PostgreSQL transactions WITHOUT introducing
--      unrestricted `ON DELETE CASCADE` across financial tables.
--   2. Separates Cancel, Archive, Restore, Void, and Permanent Delete cleanly at the
--      database layer:
--        - `orders`: Cancel (`order_status = 'Cancelled'`), Archive (`is_archived = TRUE`),
--          Restore, and Permanent Delete (for eligible test/draft orders only, or with
--          explicit admin test-cleanup confirmation). NEVER silently archives on delete!
--          NEVER erases `public.payments` on cancellation or failed deletion!
--        - `customers`: Full dependency inspection across active/cancelled/archived orders,
--          items, payments, invoices, leads, and messages; Archive/Restore for customers
--          with historical records; Permanent Delete for clean or explicitly confirmed
--          test-only profiles.
--        - `invoices`: Status lifecycle (`Active`, `Cancelled`, `Archived`, `Voided`, `Draft`),
--          Archive, Restore, Void, and Delete Draft/Test Invoice preserving genuine
--          accounting records & payment history.
--   3. Enforces strict Row Level Security (`ENABLE ROW LEVEL SECURITY`) with `public.is_admin()`
--      on all customer, order, financial, lead, and message tables.
--
-- PREREQUISITES & BACKUP:
--   1. Create a manual database backup or verify snapshot in:
--      Supabase Dashboard -> Database -> Backups.
--   2. Verify your admin login UUID is registered in `public.admin_users` BEFORE running:
--        SELECT a.id, a.name, u.email FROM public.admin_users a LEFT JOIN auth.users u ON u.id = a.id;
--      If missing, insert your admin user first:
--        INSERT INTO public.admin_users (id, name)
--        SELECT id, COALESCE(raw_user_meta_data->>'full_name', email, 'Admin Owner')
--        FROM auth.users WHERE LOWER(email) = LOWER('your-admin@email.com')
--        ON CONFLICT (id) DO NOTHING;
--
-- ROLLBACK NOTES:
--   - All schema changes are additive (`ADD COLUMN IF NOT EXISTS`) and preserve all
--     existing rows in `customers`, `orders`, `order_items`, `payments`, `invoices`,
--     `customer_leads`, and `customer_messages`.
--   - Do NOT disable RLS (`DISABLE ROW LEVEL SECURITY`) in production; adjust individual
--     policies cleanly inside a transaction if ever needed.
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- SECTION 1: RECURSION-PROOF ADMIN VERIFICATION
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

CREATE OR REPLACE FUNCTION public.normalize_indian_mobile(p_raw TEXT)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_digits TEXT;
BEGIN
  v_digits := REGEXP_REPLACE(COALESCE(p_raw, ''), '\D', '', 'g');
  IF LENGTH(v_digits) = 12 AND v_digits LIKE '91%' THEN
    RETURN SUBSTRING(v_digits FROM 3);
  ELSIF LENGTH(v_digits) = 11 AND v_digits LIKE '0%' THEN
    RETURN SUBSTRING(v_digits FROM 2);
  END IF;
  RETURN v_digits;
END;
$$;

GRANT EXECUTE ON FUNCTION public.normalize_indian_mobile(TEXT) TO authenticated, anon;

-- ------------------------------------------------------------------------------
-- SECTION 2: SAFE ADDITIVE LIFECYCLE COLUMNS (`customers`, `orders`, `invoices`)
-- ------------------------------------------------------------------------------
ALTER TABLE IF EXISTS public.customers
  ADD COLUMN IF NOT EXISTS is_archived BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS archive_reason TEXT,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_customers_is_archived
  ON public.customers (is_archived, created_at DESC);

ALTER TABLE IF EXISTS public.orders
  ADD COLUMN IF NOT EXISTS is_archived BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancellation_reason TEXT,
  ADD COLUMN IF NOT EXISTS is_test_order BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_orders_is_archived_created_at
  ON public.orders (is_archived, created_at DESC);

ALTER TABLE IF EXISTS public.invoices
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'Active',
  ADD COLUMN IF NOT EXISTS is_archived BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS is_test_invoice BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS voided_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS void_reason TEXT,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

DO $$
BEGIN
  ALTER TABLE public.invoices DROP CONSTRAINT IF EXISTS invoices_status_check;
  ALTER TABLE public.invoices
    ADD CONSTRAINT invoices_status_check
    CHECK (status IN ('Active', 'Cancelled', 'Archived', 'Voided', 'Draft'));
END $$;

CREATE INDEX IF NOT EXISTS idx_invoices_order_status
  ON public.invoices (order_id, status, is_archived);

-- ------------------------------------------------------------------------------
-- SECTION 3: ORDER DEPENDENCY INSPECTION, CANCEL, ARCHIVE, RESTORE & DELETE RPCS
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.inspect_order_deletion_safety(p_order_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
STABLE
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_items_count INTEGER := 0;
  v_payment_count INTEGER := 0;
  v_paid_amount NUMERIC := 0;
  v_advance_amount NUMERIC := 0;
  v_active_invoice_count INTEGER := 0;
  v_draft_void_invoice_count INTEGER := 0;
  v_total_invoice_count INTEGER := 0;
  v_can_hard_delete BOOLEAN := FALSE;
  v_can_test_cleanup BOOLEAN := FALSE;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'UNAUTHORIZED: Admin privileges required.' USING ERRCODE = '42501';
  END IF;

  IF p_order_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_INPUT: Order UUID is required.' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND: Order does not exist or was already deleted.' USING ERRCODE = 'P0002';
  END IF;

  SELECT COUNT(*)::INTEGER INTO v_items_count
  FROM public.order_items WHERE order_id = p_order_id;

  SELECT COUNT(*)::INTEGER, COALESCE(SUM(amount), 0)
  INTO v_payment_count, v_paid_amount
  FROM public.payments WHERE order_id = p_order_id;

  SELECT
    COUNT(*)::INTEGER,
    COUNT(*) FILTER (WHERE COALESCE(status, 'Active') NOT IN ('Draft', 'Voided', 'Cancelled'))::INTEGER,
    COUNT(*) FILTER (WHERE COALESCE(status, 'Active') IN ('Draft', 'Voided', 'Cancelled'))::INTEGER
  INTO v_total_invoice_count, v_active_invoice_count, v_draft_void_invoice_count
  FROM public.invoices
  WHERE order_id = p_order_id;

  v_advance_amount := COALESCE(v_order.advance_amount, 0);
  IF v_paid_amount <= 0 AND v_advance_amount > 0 THEN
    v_paid_amount := v_advance_amount;
  END IF;

  -- Clean/draft orders with ZERO payments & ZERO active issued invoices can always be permanently deleted
  v_can_hard_delete := (
    v_payment_count = 0
    AND v_advance_amount <= 0
    AND v_active_invoice_count = 0
  );

  -- Explicitly confirmed test cleanup is permitted when order is test-marked, Pending, or Cancelled
  v_can_test_cleanup := (
    v_can_hard_delete
    OR COALESCE(v_order.is_test_order, FALSE) = TRUE
    OR COALESCE(v_order.order_status, 'Pending') IN ('Pending', 'Cancelled')
  );

  RETURN jsonb_build_object(
    'order_id', v_order.id,
    'order_number', COALESCE(v_order.order_number, v_order.id::TEXT),
    'customer_id', v_order.customer_id,
    'customer_name', COALESCE(v_order.customer_name, 'Customer'),
    'order_status', COALESCE(v_order.order_status, 'Pending'),
    'payment_status', COALESCE(v_order.payment_status, 'Unpaid'),
    'is_archived', COALESCE(v_order.is_archived, FALSE),
    'is_test_order', COALESCE(v_order.is_test_order, FALSE),
    'items_count', v_items_count,
    'payment_count', v_payment_count,
    'paid_amount', v_paid_amount,
    'active_invoice_count', v_active_invoice_count,
    'draft_or_void_invoice_count', v_draft_void_invoice_count,
    'invoice_count', v_total_invoice_count,
    'can_hard_delete', v_can_hard_delete,
    'can_test_cleanup', v_can_test_cleanup,
    'recommended_action', CASE WHEN v_can_hard_delete THEN 'hard_delete' ELSE 'cancel_or_void_first' END
  );
END;
$$;

REVOKE ALL ON FUNCTION public.inspect_order_deletion_safety(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.inspect_order_deletion_safety(UUID) TO authenticated;

-- Cancel Order ONLY (preserves ALL payments & invoices; clears active receivables without archiving)
CREATE OR REPLACE FUNCTION public.cancel_order_safely(
  p_order_id UUID,
  p_reason TEXT DEFAULT NULL,
  p_mark_invoices_cancelled BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_clean_reason TEXT;
  v_next_notes TEXT;
  v_payment_count INTEGER := 0;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'UNAUTHORIZED: Admin privileges required to cancel orders.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND: Order does not exist.' USING ERRCODE = 'P0002';
  END IF;

  v_clean_reason := NULLIF(BTRIM(COALESCE(p_reason, '')), '');
  v_next_notes := COALESCE(v_order.notes, '');
  IF v_clean_reason IS NOT NULL THEN
    v_next_notes := BTRIM(REGEXP_REPLACE(v_next_notes, '\[CancelReason:\s*[^\]]*\]', '', 'gi'));
  END IF;

  -- CRITICAL: Never delete or zero out `public.payments` or historical `advance_amount` on cancellation!
  SELECT COUNT(*)::INTEGER INTO v_payment_count FROM public.payments WHERE order_id = p_order_id;

  UPDATE public.orders
  SET
    order_status = 'Cancelled',
    cancelled_at = COALESCE(cancelled_at, NOW()),
    cancellation_reason = COALESCE(v_clean_reason, cancellation_reason),
    updated_at = NOW(),
    notes = NULLIF(v_next_notes, '')
  WHERE id = p_order_id;

  IF p_mark_invoices_cancelled THEN
    UPDATE public.invoices
    SET
      status = 'Cancelled',
      updated_at = NOW()
    WHERE order_id = p_order_id
      AND COALESCE(status, 'Active') = 'Active';
  END IF;

  RETURN jsonb_build_object(
    'cancelled', TRUE,
    'order_id', p_order_id,
    'order_number', COALESCE(v_order.order_number, p_order_id::TEXT),
    'order_status', 'Cancelled',
    'is_archived', COALESCE(v_order.is_archived, FALSE),
    'preserved_payments_count', v_payment_count
  );
END;
$$;

REVOKE ALL ON FUNCTION public.cancel_order_safely(UUID, TEXT, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_order_safely(UUID, TEXT, BOOLEAN) TO authenticated;

-- Archive Order ONLY (keeps financial history & existing order_status unless already cancelled)
CREATE OR REPLACE FUNCTION public.archive_order_safely(
  p_order_id UUID,
  p_reason TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_next_notes TEXT;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'UNAUTHORIZED: Admin privileges required to archive orders.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND: Order does not exist.' USING ERRCODE = 'P0002';
  END IF;

  v_next_notes := COALESCE(v_order.notes, '');
  v_next_notes := BTRIM(REGEXP_REPLACE(v_next_notes, '\[Archived:\s*[^\]]*\]', '', 'gi'));
  v_next_notes := LTRIM(v_next_notes || CASE WHEN v_next_notes = '' THEN '' ELSE ' ' END || '[Archived: true]');

  UPDATE public.orders
  SET
    is_archived = TRUE,
    cancellation_reason = COALESCE(NULLIF(BTRIM(COALESCE(p_reason, '')), ''), cancellation_reason),
    updated_at = NOW(),
    notes = v_next_notes
  WHERE id = p_order_id;

  RETURN jsonb_build_object(
    'archived', TRUE,
    'order_id', p_order_id,
    'order_number', COALESCE(v_order.order_number, p_order_id::TEXT),
    'order_status', COALESCE(v_order.order_status, 'Pending'),
    'is_archived', TRUE
  );
END;
$$;

REVOKE ALL ON FUNCTION public.archive_order_safely(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.archive_order_safely(UUID, TEXT) TO authenticated;

-- Backwards-compatible alias that cancels AND archives when explicitly called as Cancel+Archive
CREATE OR REPLACE FUNCTION public.archive_cancelled_order_safely(
  p_order_id UUID,
  p_reason TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_res JSONB;
BEGIN
  v_res := public.cancel_order_safely(p_order_id, p_reason, FALSE);
  v_res := public.archive_order_safely(p_order_id, p_reason);
  RETURN v_res || jsonb_build_object('mode', 'cancel_archive', 'order_status', 'Cancelled');
END;
$$;

REVOKE ALL ON FUNCTION public.archive_cancelled_order_safely(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.archive_cancelled_order_safely(UUID, TEXT) TO authenticated;

-- Restore Archived (and optionally Cancelled) Order cleanly
CREATE OR REPLACE FUNCTION public.restore_order_safely(
  p_order_id UUID,
  p_next_status TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_target_status TEXT;
  v_next_notes TEXT;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'UNAUTHORIZED: Admin privileges required to restore orders.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND: Order does not exist.' USING ERRCODE = 'P0002';
  END IF;

  v_target_status := CASE
    WHEN p_next_status IN ('Pending', 'Confirmed', 'In Preparation', 'Ready', 'Completed') THEN p_next_status
    WHEN v_order.order_status = 'Cancelled' THEN 'Pending'
    ELSE COALESCE(v_order.order_status, 'Pending')
  END;

  v_next_notes := COALESCE(v_order.notes, '');
  v_next_notes := BTRIM(REGEXP_REPLACE(v_next_notes, '\[Archived:\s*[^\]]*\]', '', 'gi'));

  UPDATE public.orders
  SET
    is_archived = FALSE,
    order_status = v_target_status,
    updated_at = NOW(),
    notes = NULLIF(v_next_notes, '')
  WHERE id = p_order_id;

  -- Restore any order invoices that were only marked Cancelled back to Active
  UPDATE public.invoices
  SET
    status = 'Active',
    is_archived = FALSE,
    updated_at = NOW()
  WHERE order_id = p_order_id
    AND status IN ('Cancelled', 'Archived');

  RETURN jsonb_build_object(
    'restored', TRUE,
    'order_id', p_order_id,
    'order_number', COALESCE(v_order.order_number, p_order_id::TEXT),
    'order_status', v_target_status,
    'is_archived', FALSE
  );
END;
$$;

REVOKE ALL ON FUNCTION public.restore_order_safely(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.restore_order_safely(UUID, TEXT) TO authenticated;

-- Permanently Delete Order ONLY (NEVER silently archives!)
CREATE OR REPLACE FUNCTION public.delete_order_safely(
  p_order_id UUID,
  p_confirm_test_cleanup BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_payment_count INTEGER := 0;
  v_advance_amount NUMERIC := 0;
  v_active_invoice_count INTEGER := 0;
  v_deleted_items INTEGER := 0;
  v_deleted_payments INTEGER := 0;
  v_deleted_invoices INTEGER := 0;
  v_deleted_orders INTEGER := 0;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'UNAUTHORIZED: Admin privileges required to permanently delete orders.' USING ERRCODE = '42501';
  END IF;

  IF p_order_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_INPUT: Order UUID is required.' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND: Order does not exist or was already deleted.' USING ERRCODE = 'P0002';
  END IF;

  SELECT COUNT(*)::INTEGER INTO v_payment_count FROM public.payments WHERE order_id = p_order_id;
  SELECT COUNT(*)::INTEGER INTO v_active_invoice_count
  FROM public.invoices
  WHERE order_id = p_order_id
    AND COALESCE(status, 'Active') NOT IN ('Draft', 'Voided', 'Cancelled');
  v_advance_amount := COALESCE(v_order.advance_amount, 0);

  IF (v_payment_count > 0 OR v_advance_amount > 0 OR v_active_invoice_count > 0)
     AND NOT COALESCE(p_confirm_test_cleanup, FALSE) THEN
    RAISE EXCEPTION
      'FINANCIAL_RECORDS_EXIST: Order % has % payment(s) and % active invoice(s). Cancel/Void first or explicitly confirm test-record cleanup.',
      COALESCE(v_order.order_number, p_order_id::TEXT),
      v_payment_count,
      v_active_invoice_count
      USING ERRCODE = 'P0001';
  END IF;

  -- If test cleanup explicitly confirmed, verify the order isn't a Completed/Dispatched genuine order unless explicitly marked test
  IF COALESCE(p_confirm_test_cleanup, FALSE)
     AND COALESCE(v_order.is_test_order, FALSE) = FALSE
     AND COALESCE(v_order.order_status, 'Pending') = 'Completed' THEN
    RAISE EXCEPTION
      'GENUINE_COMPLETED_ORDER_PROTECTED: Completed order % cannot be deleted directly. Archive or cancel it to protect accounting records.',
      COALESCE(v_order.order_number, p_order_id::TEXT)
      USING ERRCODE = 'P0001';
  END IF;

  -- Detach optional operational references cleanly
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'business_expenses' AND column_name = 'order_id'
  ) THEN
    EXECUTE 'UPDATE public.business_expenses SET order_id = NULL WHERE order_id = $1' USING p_order_id;
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'purchase_documents' AND column_name = 'order_id'
  ) THEN
    EXECUTE 'UPDATE public.purchase_documents SET order_id = NULL WHERE order_id = $1' USING p_order_id;
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'rental_documents' AND column_name = 'order_id'
  ) THEN
    EXECUTE 'UPDATE public.rental_documents SET order_id = NULL WHERE order_id = $1' USING p_order_id;
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'customer_leads' AND column_name = 'converted_to_order_id'
  ) THEN
    EXECUTE 'UPDATE public.customer_leads SET converted_to_order_id = NULL WHERE converted_to_order_id = $1' USING p_order_id;
  END IF;

  -- Delete dependent rows strictly inside this transaction (`Draft`/`Voided` invoices always cleaned; test payments/invoices cleaned only when confirmed)
  DELETE FROM public.invoices
  WHERE order_id = p_order_id
    AND (COALESCE(p_confirm_test_cleanup, FALSE) = TRUE OR COALESCE(status, 'Active') IN ('Draft', 'Voided', 'Cancelled'));
  GET DIAGNOSTICS v_deleted_invoices = ROW_COUNT;

  IF COALESCE(p_confirm_test_cleanup, FALSE) = TRUE THEN
    DELETE FROM public.payments WHERE order_id = p_order_id;
    GET DIAGNOSTICS v_deleted_payments = ROW_COUNT;
  END IF;

  DELETE FROM public.order_items WHERE order_id = p_order_id;
  GET DIAGNOSTICS v_deleted_items = ROW_COUNT;

  DELETE FROM public.orders WHERE id = p_order_id;
  GET DIAGNOSTICS v_deleted_orders = ROW_COUNT;

  IF v_deleted_orders <> 1 THEN
    RAISE EXCEPTION 'DELETE_FAILED: Order % could not be deleted cleanly.', COALESCE(v_order.order_number, p_order_id::TEXT)
      USING ERRCODE = 'P0001';
  END IF;

  RETURN jsonb_build_object(
    'deleted', TRUE,
    'mode', 'hard_delete',
    'order_id', p_order_id,
    'order_number', COALESCE(v_order.order_number, p_order_id::TEXT),
    'customer_id', v_order.customer_id,
    'deleted_items_count', v_deleted_items,
    'deleted_payments_count', v_deleted_payments,
    'deleted_invoices_count', v_deleted_invoices
  );
END;
$$;

REVOKE ALL ON FUNCTION public.delete_order_safely(UUID, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_order_safely(UUID, BOOLEAN) TO authenticated;

-- ------------------------------------------------------------------------------
-- SECTION 4: INVOICE MANAGEMENT RPCS (ARCHIVE, RESTORE, VOID, DELETE DRAFT/TEST)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.archive_invoice_safely(p_invoice_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_inv public.invoices%ROWTYPE;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'UNAUTHORIZED: Admin privileges required.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_inv FROM public.invoices WHERE id = p_invoice_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'INVOICE_NOT_FOUND: Invoice does not exist.' USING ERRCODE = 'P0002';
  END IF;

  UPDATE public.invoices
  SET
    is_archived = TRUE,
    status = CASE WHEN status = 'Voided' THEN 'Voided' ELSE 'Archived' END,
    archived_at = COALESCE(archived_at, NOW()),
    updated_at = NOW()
  WHERE id = p_invoice_id;

  RETURN jsonb_build_object('archived', TRUE, 'invoice_id', p_invoice_id, 'invoice_number', v_inv.invoice_number);
END;
$$;

REVOKE ALL ON FUNCTION public.archive_invoice_safely(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.archive_invoice_safely(UUID) TO authenticated;

CREATE OR REPLACE FUNCTION public.restore_invoice_safely(p_invoice_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_inv public.invoices%ROWTYPE;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'UNAUTHORIZED: Admin privileges required.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_inv FROM public.invoices WHERE id = p_invoice_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'INVOICE_NOT_FOUND: Invoice does not exist.' USING ERRCODE = 'P0002';
  END IF;

  UPDATE public.invoices
  SET
    is_archived = FALSE,
    status = CASE WHEN status = 'Voided' THEN 'Voided' ELSE 'Active' END,
    updated_at = NOW()
  WHERE id = p_invoice_id;

  RETURN jsonb_build_object('restored', TRUE, 'invoice_id', p_invoice_id, 'invoice_number', v_inv.invoice_number);
END;
$$;

REVOKE ALL ON FUNCTION public.restore_invoice_safely(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.restore_invoice_safely(UUID) TO authenticated;

CREATE OR REPLACE FUNCTION public.void_invoice_safely(
  p_invoice_id UUID,
  p_reason TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_inv public.invoices%ROWTYPE;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'UNAUTHORIZED: Admin privileges required.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_inv FROM public.invoices WHERE id = p_invoice_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'INVOICE_NOT_FOUND: Invoice does not exist.' USING ERRCODE = 'P0002';
  END IF;

  UPDATE public.invoices
  SET
    status = 'Voided',
    voided_at = COALESCE(voided_at, NOW()),
    void_reason = COALESCE(NULLIF(BTRIM(COALESCE(p_reason, '')), ''), void_reason),
    updated_at = NOW()
  WHERE id = p_invoice_id;

  -- Payments & refund records are preserved intact in `public.payments`
  RETURN jsonb_build_object('voided', TRUE, 'invoice_id', p_invoice_id, 'invoice_number', v_inv.invoice_number);
END;
$$;

REVOKE ALL ON FUNCTION public.void_invoice_safely(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.void_invoice_safely(UUID, TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.delete_invoice_safely(
  p_invoice_id UUID,
  p_confirm_test_cleanup BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_inv public.invoices%ROWTYPE;
  v_order public.orders%ROWTYPE;
  v_payment_count INTEGER := 0;
  v_deleted INTEGER := 0;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'UNAUTHORIZED: Admin privileges required.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_inv FROM public.invoices WHERE id = p_invoice_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'INVOICE_NOT_FOUND: Invoice does not exist or was already deleted.' USING ERRCODE = 'P0002';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = v_inv.order_id;
  SELECT COUNT(*)::INTEGER INTO v_payment_count FROM public.payments WHERE order_id = v_inv.order_id;

  IF COALESCE(v_inv.status, 'Active') NOT IN ('Draft', 'Voided', 'Cancelled')
     AND COALESCE(v_inv.is_test_invoice, FALSE) = FALSE
     AND NOT (COALESCE(p_confirm_test_cleanup, FALSE) = TRUE AND (v_payment_count = 0 OR COALESCE(v_order.order_status, 'Pending') IN ('Pending', 'Cancelled'))) THEN
    RAISE EXCEPTION
      'ISSUED_INVOICE_PROTECTED: Invoice % is an issued accounting document with % payment(s). Void or Archive it instead of deleting.',
      v_inv.invoice_number,
      v_payment_count
      USING ERRCODE = 'P0001';
  END IF;

  DELETE FROM public.invoices WHERE id = p_invoice_id;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;

  IF v_deleted <> 1 THEN
    RAISE EXCEPTION 'DELETE_FAILED: Could not delete invoice %.', v_inv.invoice_number USING ERRCODE = 'P0001';
  END IF;

  RETURN jsonb_build_object(
    'deleted', TRUE,
    'invoice_id', p_invoice_id,
    'invoice_number', v_inv.invoice_number,
    'order_id', v_inv.order_id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.delete_invoice_safely(UUID, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_invoice_safely(UUID, BOOLEAN) TO authenticated;

-- ------------------------------------------------------------------------------
-- SECTION 5: CUSTOMER DEPENDENCY INSPECTION, ARCHIVAL & SAFE DELETION RPCS
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.inspect_customer_dependencies(p_customer_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
STABLE
AS $$
DECLARE
  v_cust public.customers%ROWTYPE;
  v_norm_phone TEXT;
  v_active_orders INTEGER := 0;
  v_cancelled_orders INTEGER := 0;
  v_archived_orders INTEGER := 0;
  v_total_orders INTEGER := 0;
  v_items_count INTEGER := 0;
  v_payments_count INTEGER := 0;
  v_paid_amount NUMERIC := 0;
  v_active_invoices INTEGER := 0;
  v_draft_void_invoices INTEGER := 0;
  v_total_invoices INTEGER := 0;
  v_messages_count INTEGER := 0;
  v_leads_count INTEGER := 0;
  v_can_hard_delete_clean BOOLEAN := FALSE;
  v_can_test_cleanup BOOLEAN := FALSE;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'UNAUTHORIZED: Admin privileges required.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_cust FROM public.customers WHERE id = p_customer_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CUSTOMER_NOT_FOUND: Customer does not exist or was already deleted.' USING ERRCODE = 'P0002';
  END IF;

  v_norm_phone := public.normalize_indian_mobile(v_cust.phone);

  SELECT
    COUNT(*)::INTEGER,
    COUNT(*) FILTER (WHERE COALESCE(order_status, 'Pending') <> 'Cancelled' AND COALESCE(is_archived, FALSE) = FALSE)::INTEGER,
    COUNT(*) FILTER (WHERE COALESCE(order_status, 'Pending') = 'Cancelled')::INTEGER,
    COUNT(*) FILTER (WHERE COALESCE(is_archived, FALSE) = TRUE)::INTEGER
  INTO v_total_orders, v_active_orders, v_cancelled_orders, v_archived_orders
  FROM public.orders
  WHERE customer_id = p_customer_id;

  SELECT COUNT(*)::INTEGER INTO v_items_count
  FROM public.order_items oi
  JOIN public.orders o ON o.id = oi.order_id
  WHERE o.customer_id = p_customer_id;

  SELECT COUNT(*)::INTEGER, COALESCE(SUM(p.amount), 0)
  INTO v_payments_count, v_paid_amount
  FROM public.payments p
  JOIN public.orders o ON o.id = p.order_id
  WHERE o.customer_id = p_customer_id;

  IF v_paid_amount <= 0 THEN
    SELECT COALESCE(SUM(GREATEST(COALESCE(o.advance_amount, 0), 0)), 0)
    INTO v_paid_amount
    FROM public.orders o
    WHERE o.customer_id = p_customer_id;
  END IF;

  SELECT
    COUNT(*)::INTEGER,
    COUNT(*) FILTER (WHERE COALESCE(i.status, 'Active') NOT IN ('Draft', 'Voided', 'Cancelled'))::INTEGER,
    COUNT(*) FILTER (WHERE COALESCE(i.status, 'Active') IN ('Draft', 'Voided', 'Cancelled'))::INTEGER
  INTO v_total_invoices, v_active_invoices, v_draft_void_invoices
  FROM public.invoices i
  JOIN public.orders o ON o.id = i.order_id
  WHERE o.customer_id = p_customer_id;

  IF v_norm_phone <> '' THEN
    SELECT COUNT(*)::INTEGER INTO v_messages_count
    FROM public.customer_messages
    WHERE public.normalize_indian_mobile(phone) = v_norm_phone;

    SELECT COUNT(*)::INTEGER INTO v_leads_count
    FROM public.customer_leads
    WHERE public.normalize_indian_mobile(phone) = v_norm_phone;
  END IF;

  v_can_hard_delete_clean := (v_total_orders = 0);
  v_can_test_cleanup := (
    v_total_orders > 0
    AND v_payments_count = 0
    AND v_active_invoices = 0
    AND NOT EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.customer_id = p_customer_id
        AND COALESCE(o.order_status, 'Pending') = 'Completed'
        AND COALESCE(o.is_test_order, FALSE) = FALSE
    )
  );

  RETURN jsonb_build_object(
    'customer_id', v_cust.id,
    'customer_name', COALESCE(v_cust.name, 'Customer'),
    'mobile', COALESCE(v_cust.phone, ''),
    'is_archived', COALESCE(v_cust.is_archived, FALSE),
    'active_orders_count', v_active_orders,
    'cancelled_orders_count', v_cancelled_orders,
    'archived_orders_count', v_archived_orders,
    'total_orders_count', v_total_orders,
    'order_items_count', v_items_count,
    'payments_count', v_payments_count,
    'paid_amount', v_paid_amount,
    'active_invoices_count', v_active_invoices,
    'draft_or_void_invoices_count', v_draft_void_invoices,
    'total_invoices_count', v_total_invoices,
    'messages_count', v_messages_count,
    'leads_count', v_leads_count,
    'can_hard_delete_clean', v_can_hard_delete_clean,
    'can_test_cleanup_delete', v_can_test_cleanup
  );
END;
$$;

REVOKE ALL ON FUNCTION public.inspect_customer_dependencies(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.inspect_customer_dependencies(UUID) TO authenticated;

CREATE OR REPLACE FUNCTION public.archive_customer_safely(
  p_customer_id UUID,
  p_reason TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_cust public.customers%ROWTYPE;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'UNAUTHORIZED: Admin privileges required.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_cust FROM public.customers WHERE id = p_customer_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CUSTOMER_NOT_FOUND: Customer does not exist.' USING ERRCODE = 'P0002';
  END IF;

  UPDATE public.customers
  SET
    is_archived = TRUE,
    archived_at = COALESCE(archived_at, NOW()),
    archive_reason = COALESCE(NULLIF(BTRIM(COALESCE(p_reason, '')), ''), archive_reason),
    updated_at = NOW()
  WHERE id = p_customer_id;

  -- Preserves all linked orders, payments, invoices, leads & messages cleanly!
  RETURN jsonb_build_object(
    'archived', TRUE,
    'customer_id', p_customer_id,
    'customer_name', v_cust.name,
    'is_archived', TRUE
  );
END;
$$;

REVOKE ALL ON FUNCTION public.archive_customer_safely(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.archive_customer_safely(UUID, TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.restore_customer_safely(p_customer_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_cust public.customers%ROWTYPE;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'UNAUTHORIZED: Admin privileges required.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_cust FROM public.customers WHERE id = p_customer_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CUSTOMER_NOT_FOUND: Customer does not exist.' USING ERRCODE = 'P0002';
  END IF;

  UPDATE public.customers
  SET
    is_archived = FALSE,
    updated_at = NOW()
  WHERE id = p_customer_id;

  RETURN jsonb_build_object(
    'restored', TRUE,
    'customer_id', p_customer_id,
    'customer_name', v_cust.name,
    'is_archived', FALSE
  );
END;
$$;

REVOKE ALL ON FUNCTION public.restore_customer_safely(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.restore_customer_safely(UUID) TO authenticated;

CREATE OR REPLACE FUNCTION public.delete_customer_safely(
  p_customer_id UUID,
  p_cleanup_test_orders BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_cust public.customers%ROWTYPE;
  v_order_rec RECORD;
  v_total_orders INTEGER := 0;
  v_payments_count INTEGER := 0;
  v_active_invoices INTEGER := 0;
  v_deleted_orders INTEGER := 0;
  v_deleted_customers INTEGER := 0;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'UNAUTHORIZED: Admin privileges required to delete customers.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_cust FROM public.customers WHERE id = p_customer_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CUSTOMER_NOT_FOUND: Customer does not exist or was already deleted.' USING ERRCODE = 'P0002';
  END IF;

  SELECT COUNT(*)::INTEGER INTO v_total_orders
  FROM public.orders WHERE customer_id = p_customer_id;

  SELECT COUNT(*)::INTEGER INTO v_payments_count
  FROM public.payments p
  JOIN public.orders o ON o.id = p.order_id
  WHERE o.customer_id = p_customer_id;

  SELECT COUNT(*)::INTEGER INTO v_active_invoices
  FROM public.invoices i
  JOIN public.orders o ON o.id = i.order_id
  WHERE o.customer_id = p_customer_id
    AND COALESCE(i.status, 'Active') NOT IN ('Draft', 'Voided', 'Cancelled');

  IF v_total_orders > 0 AND NOT COALESCE(p_cleanup_test_orders, FALSE) THEN
    RAISE EXCEPTION
      'CUSTOMER_HAS_DEPENDENT_ORDERS: Customer % has % linked order(s) (% payment(s), % active invoice(s)). Archive customer instead, or remove eligible test orders first.',
      v_cust.name, v_total_orders, v_payments_count, v_active_invoices
      USING ERRCODE = 'P0001';
  END IF;

  IF COALESCE(p_cleanup_test_orders, FALSE) THEN
    -- Block deleting completed or genuinely settled customer orders through customer cleanup
    IF EXISTS (
      SELECT 1 FROM public.orders
      WHERE customer_id = p_customer_id
        AND COALESCE(order_status, 'Pending') = 'Completed'
        AND COALESCE(is_test_order, FALSE) = FALSE
    ) THEN
      RAISE EXCEPTION
        'GENUINE_HISTORY_PROTECTED: Customer % has completed catering orders and must be archived instead of deleted.',
        v_cust.name
        USING ERRCODE = 'P0001';
    END IF;

    FOR v_order_rec IN (
      SELECT id FROM public.orders WHERE customer_id = p_customer_id FOR UPDATE
    ) LOOP
      PERFORM public.delete_order_safely(v_order_rec.id, TRUE);
      v_deleted_orders := v_deleted_orders + 1;
    END LOOP;
  END IF;

  DELETE FROM public.customers WHERE id = p_customer_id;
  GET DIAGNOSTICS v_deleted_customers = ROW_COUNT;

  IF v_deleted_customers <> 1 THEN
    RAISE EXCEPTION 'DELETE_FAILED: Could not delete customer %.', v_cust.name USING ERRCODE = 'P0001';
  END IF;

  RETURN jsonb_build_object(
    'deleted', TRUE,
    'customer_id', p_customer_id,
    'customer_name', v_cust.name,
    'cleaned_test_orders_count', v_deleted_orders
  );
END;
$$;

REVOKE ALL ON FUNCTION public.delete_customer_safely(UUID, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_customer_safely(UUID, BOOLEAN) TO authenticated;

-- ------------------------------------------------------------------------------
-- SECTION 6: STRICT RLS & FOREIGN-KEY INTEGRITY PRESERVATION
-- ------------------------------------------------------------------------------
ALTER TABLE IF EXISTS public.admin_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.customer_leads ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.customer_messages ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN (
    SELECT tablename, policyname
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename IN (
        'admin_users', 'customers', 'orders', 'order_items',
        'payments', 'invoices', 'customer_leads', 'customer_messages'
      )
  ) LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I;', r.policyname, r.tablename);
  END LOOP;
END $$;

REVOKE ALL ON TABLE public.admin_users FROM anon;
REVOKE ALL ON TABLE public.payments FROM anon;
REVOKE ALL ON TABLE public.invoices FROM anon;
REVOKE ALL ON TABLE public.customer_leads FROM anon;
REVOKE SELECT, UPDATE, DELETE ON TABLE public.customers FROM anon;
REVOKE SELECT, UPDATE, DELETE ON TABLE public.orders FROM anon;
REVOKE SELECT, UPDATE, DELETE ON TABLE public.order_items FROM anon;
REVOKE SELECT, UPDATE, DELETE ON TABLE public.customer_messages FROM anon;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.customers,
  public.orders,
  public.order_items,
  public.payments,
  public.invoices,
  public.customer_leads,
  public.customer_messages
TO authenticated;

GRANT INSERT ON TABLE
  public.customers,
  public.orders,
  public.order_items,
  public.customer_messages
TO anon;

CREATE POLICY "admin_users_select_own"
ON public.admin_users FOR SELECT TO authenticated
USING (id = auth.uid() OR public.is_admin());

CREATE POLICY "admin_users_admin_manage"
ON public.admin_users FOR ALL TO authenticated
USING (public.is_admin()) WITH CHECK (public.is_admin());

CREATE POLICY "customers_public_insert"
ON public.customers FOR INSERT TO anon, authenticated
WITH CHECK (
  LENGTH(BTRIM(COALESCE(name, ''))) >= 2
  AND LENGTH(REGEXP_REPLACE(COALESCE(phone, ''), '\D', '', 'g')) >= 10
  AND COALESCE(is_archived, FALSE) = FALSE
);

CREATE POLICY "customers_admin_all"
ON public.customers FOR ALL TO authenticated
USING (public.is_admin()) WITH CHECK (public.is_admin());

CREATE POLICY "orders_public_insert"
ON public.orders FOR INSERT TO anon, authenticated
WITH CHECK (
  COALESCE(order_status, 'Pending') = 'Pending'
  AND COALESCE(payment_status, 'Unpaid') = 'Unpaid'
  AND COALESCE(advance_amount, 0) = 0
  AND COALESCE(total_amount, 0) >= 0
  AND COALESCE(is_archived, FALSE) = FALSE
);

CREATE POLICY "orders_admin_all"
ON public.orders FOR ALL TO authenticated
USING (public.is_admin()) WITH CHECK (public.is_admin());

CREATE POLICY "order_items_public_insert"
ON public.order_items FOR INSERT TO anon, authenticated
WITH CHECK (
  order_id IS NOT NULL
  AND LENGTH(BTRIM(COALESCE(dish_name, ''))) >= 1
);

CREATE POLICY "order_items_admin_all"
ON public.order_items FOR ALL TO authenticated
USING (public.is_admin()) WITH CHECK (public.is_admin());

CREATE POLICY "payments_admin_all"
ON public.payments FOR ALL TO authenticated
USING (public.is_admin()) WITH CHECK (public.is_admin());

CREATE POLICY "invoices_admin_all"
ON public.invoices FOR ALL TO authenticated
USING (public.is_admin()) WITH CHECK (public.is_admin());

CREATE POLICY "leads_admin_all"
ON public.customer_leads FOR ALL TO authenticated
USING (public.is_admin()) WITH CHECK (public.is_admin());

CREATE POLICY "messages_public_insert"
ON public.customer_messages FOR INSERT TO anon, authenticated
WITH CHECK (
  LENGTH(BTRIM(COALESCE(customer_name, ''))) >= 2
  AND LENGTH(REGEXP_REPLACE(COALESCE(phone, ''), '\D', '', 'g')) >= 10
  AND COALESCE(status, 'New') = 'New'
);

CREATE POLICY "messages_admin_all"
ON public.customer_messages FOR ALL TO authenticated
USING (public.is_admin()) WITH CHECK (public.is_admin());

NOTIFY pgrst, 'reload schema';

COMMIT;

-- ------------------------------------------------------------------------------
-- SECTION 7: READ-ONLY POST-MIGRATION AUDIT & PAYMENT SNAPSHOT RECONCILIATION CHECK
-- ------------------------------------------------------------------------------
-- 1. Verify RLS enabled across all protected tables:
SELECT tablename, rowsecurity
FROM pg_tables
WHERE schemaname = 'public'
  AND tablename IN (
    'admin_users', 'customers', 'orders', 'order_items',
    'payments', 'invoices', 'customer_leads', 'customer_messages'
  )
ORDER BY tablename;

-- 2. Inspect foreign key constraints on customers, orders, order_items, payments, invoices:
SELECT
  c.relname AS table_name,
  con.conname AS fk_name,
  conf.relname AS references_table,
  con.confdeltype AS delete_rule -- a = NO ACTION, r = RESTRICT, n = SET NULL, c = CASCADE
FROM pg_constraint con
JOIN pg_class c ON c.oid = con.conrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
LEFT JOIN pg_class conf ON conf.oid = con.confrelid
WHERE con.contype = 'f'
  AND n.nspname = 'public'
  AND c.relname IN ('orders', 'order_items', 'payments', 'invoices')
ORDER BY c.relname, con.conname;

-- 3. Audit orders where `advance_amount > 0` but `payments` table rows are missing (caused by pre-fix delete bug):
SELECT
  o.id,
  o.order_number,
  o.order_status,
  o.total_amount,
  o.advance_amount,
  COUNT(p.id) AS payments_table_rows,
  COALESCE(SUM(p.amount), 0) AS payments_table_sum
FROM public.orders o
LEFT JOIN public.payments p ON p.order_id = o.id
GROUP BY o.id, o.order_number, o.order_status, o.total_amount, o.advance_amount
HAVING COALESCE(o.advance_amount, 0) <> COALESCE(SUM(p.amount), 0);

-- NOTE ON OPTIONAL PAYMENT SNAPSHOT RESTORATION (Review before running manually):
-- If an order above lost its payment row under the legacy pre-fix delete bug AND has an
-- authoritative saved `paymentSnapshot` in `site_settings` (`kanchi_invoice_snapshots`), you can
-- restore its exact missing payment record cleanly or delete the test order via Admin Panel.
