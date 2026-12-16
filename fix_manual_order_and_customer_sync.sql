-- ==============================================================================
-- KANCHI AMBAL CATERING — MANUAL ORDER CREATION, CUSTOMER LINKING & RECONCILIATION
-- File: fix_manual_order_and_customer_sync.sql
-- Production URL: https://kanchiambalcatering01.vercel.app/
--
-- HOW TO RUN IN SUPABASE SQL EDITOR:
--   1. Open Supabase Dashboard -> Database -> Backups (recommended pre-change snapshot).
--   2. Open SQL Editor -> New Query -> Paste this entire script -> Click "Run".
--   3. Verify your admin auth account is listed in `public.admin_users`:
--        SELECT * FROM public.admin_users;
--   4. Review the output notices & verification queries at the bottom.
--
-- NON-DESTRUCTIVE GUARANTEES:
--   - ZERO DROP TABLE, ZERO TRUNCATE, ZERO DELETE of genuine orders, customers,
--     invoices, payments, or order_items.
--   - Compatible with live UUID primary/foreign keys (`customers.id` = UUID,
--     `orders.customer_id` = UUID).
--   - Preserves existing `marketing_consent` and NEVER auto-grants marketing
--     consent when an order or repeat order is created (defaults to FALSE).
--   - Does NOT disable Row Level Security (RLS) or grant public read access to PII.
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- SECTION 1: ADMIN AUTHORIZATION HELPER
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
-- SECTION 2: INDIAN MOBILE NORMALIZATION HELPER
-- ------------------------------------------------------------------------------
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
-- SECTION 3: SAFE ADDITIVE SCHEMA EXTENSIONS (`customers`, `orders`, `order_items`)
-- ------------------------------------------------------------------------------
-- Live verified `public.customers` base columns:
--   id (UUID PK), name, phone, alternate_phone, address, created_at
-- Safe additive extensions preserving UUID PK and storing human-friendly code:
ALTER TABLE IF EXISTS public.customers
  ADD COLUMN IF NOT EXISTS customer_code TEXT,
  ADD COLUMN IF NOT EXISTS email TEXT,
  ADD COLUMN IF NOT EXISTS city TEXT,
  ADD COLUMN IF NOT EXISTS pin_code TEXT,
  ADD COLUMN IF NOT EXISTS birthday DATE,
  ADD COLUMN IF NOT EXISTS anniversary_date DATE,
  ADD COLUMN IF NOT EXISTS preferred_language VARCHAR(10) DEFAULT 'ta',
  ADD COLUMN IF NOT EXISTS marketing_consent BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS notes TEXT,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

-- Ensure UUID default exists on customers.id if omitted on direct inserts
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'customers'
      AND column_name = 'id'
      AND data_type = 'uuid'
  ) THEN
    ALTER TABLE public.customers ALTER COLUMN id SET DEFAULT gen_random_uuid();
  END IF;
END $$;

-- Backfill sequential `customer_code` (CUST-0001, CUST-0002...) ONLY where missing
DO $$
DECLARE
  r RECORD;
  v_seq INTEGER := 0;
BEGIN
  SELECT COALESCE(
    MAX(
      CASE
        WHEN customer_code ~ '^CUST-[0-9]+$'
          THEN SUBSTRING(customer_code FROM 6)::INTEGER
        ELSE 0
      END
    ),
    0
  )
  INTO v_seq
  FROM public.customers;

  FOR r IN
    SELECT id
    FROM public.customers
    WHERE customer_code IS NULL OR TRIM(customer_code) = ''
    ORDER BY created_at ASC NULLS LAST, id ASC
  LOOP
    v_seq := v_seq + 1;
    UPDATE public.customers
    SET customer_code = 'CUST-' || LPAD(v_seq::TEXT, 4, '0')
    WHERE id = r.id;
  END LOOP;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_customer_code_uniq
  ON public.customers (customer_code)
  WHERE customer_code IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_customers_phone_raw ON public.customers (phone);
CREATE INDEX IF NOT EXISTS idx_customers_phone_normalized
  ON public.customers ((public.normalize_indian_mobile(phone)));

-- Safe additive columns on `public.orders`
ALTER TABLE IF EXISTS public.orders
  ADD COLUMN IF NOT EXISTS catering_location TEXT,
  ADD COLUMN IF NOT EXISTS event_address TEXT,
  ADD COLUMN IF NOT EXISTS city TEXT,
  ADD COLUMN IF NOT EXISTS pin_code TEXT,
  ADD COLUMN IF NOT EXISTS landmark TEXT,
  ADD COLUMN IF NOT EXISTS event_type TEXT,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

-- Safe additive columns & nullable unit on `public.order_items`
ALTER TABLE IF EXISTS public.order_items
  ADD COLUMN IF NOT EXISTS category_id TEXT,
  ADD COLUMN IF NOT EXISTS notes TEXT;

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

-- Ensure `orders.order_number` unique index if no duplicate order_numbers exist
DO $$
DECLARE
  v_dup_order_nums INTEGER := 0;
BEGIN
  SELECT COUNT(*) INTO v_dup_order_nums
  FROM (
    SELECT order_number
    FROM public.orders
    WHERE order_number IS NOT NULL AND TRIM(order_number) <> ''
    GROUP BY order_number
    HAVING COUNT(*) > 1
  ) d;

  IF v_dup_order_nums = 0 THEN
    CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_order_number_uniq
      ON public.orders (order_number)
      WHERE order_number IS NOT NULL;
  ELSE
    RAISE NOTICE 'Audit notice: % duplicate order_number value(s) exist; skipped creating UNIQUE index on orders.order_number.', v_dup_order_nums;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_orders_customer_id ON public.orders (customer_id);
CREATE INDEX IF NOT EXISTS idx_orders_phone_normalized
  ON public.orders ((public.normalize_indian_mobile(phone)));

-- ------------------------------------------------------------------------------
-- SECTION 4: SAFE NON-DESTRUCTIVE ORDER <-> CUSTOMER RECONCILIATION
-- ------------------------------------------------------------------------------
-- Audits and links existing orders where customer_id is NULL (or points to a
-- missing customer row) ONLY when customer identity is confidently unambiguous.
-- Never merges ambiguous customer profiles or deletes any existing record.
DO $$
DECLARE
  v_phone TEXT;
  v_match_count INTEGER;
  v_distinct_names INTEGER;
  v_customer_uuid UUID;
  v_next_cust_seq INTEGER := 0;
  v_cust_name TEXT;
  v_code TEXT;
  v_linked_existing INTEGER := 0;
  v_created_and_linked INTEGER := 0;
  v_ambiguous_skipped INTEGER := 0;
BEGIN
  -- Report any orders pointing to a non-existent customer UUID cleanly (do NOT delete)
  FOR v_customer_uuid IN
    SELECT DISTINCT o.customer_id
    FROM public.orders o
    LEFT JOIN public.customers c ON c.id = o.customer_id
    WHERE o.customer_id IS NOT NULL AND c.id IS NULL
  LOOP
    RAISE NOTICE 'Broken FK reference detected: orders.customer_id=% has no matching row in public.customers; clearing link to NULL before phone reconciliation.', v_customer_uuid;
    UPDATE public.orders SET customer_id = NULL WHERE customer_id = v_customer_uuid;
  END LOOP;

  -- Report existing duplicate normalized phone profiles in `customers` (do NOT auto-merge)
  FOR v_phone IN
    SELECT public.normalize_indian_mobile(phone)
    FROM public.customers
    WHERE LENGTH(public.normalize_indian_mobile(phone)) >= 10
    GROUP BY public.normalize_indian_mobile(phone)
    HAVING COUNT(*) > 1
  LOOP
    RAISE NOTICE 'Ambiguous customers detected for normalized phone % (multiple customer rows exist; not auto-merged).', v_phone;
  END LOOP;

  SELECT COALESCE(
    MAX(
      CASE
        WHEN customer_code ~ '^CUST-[0-9]+$'
          THEN SUBSTRING(customer_code FROM 6)::INTEGER
        ELSE 0
      END
    ),
    0
  )
  INTO v_next_cust_seq
  FROM public.customers;

  -- Process each distinct normalized 10-digit phone across unlinked orders
  FOR v_phone IN
    SELECT DISTINCT public.normalize_indian_mobile(phone) AS norm_phone
    FROM public.orders
    WHERE customer_id IS NULL
      AND LENGTH(public.normalize_indian_mobile(phone)) >= 10
  LOOP
    SELECT COUNT(*)
    INTO v_match_count
    FROM public.customers
    WHERE public.normalize_indian_mobile(phone) = v_phone;

    IF v_match_count = 1 THEN
      SELECT id INTO v_customer_uuid
      FROM public.customers
      WHERE public.normalize_indian_mobile(phone) = v_phone
      LIMIT 1;

      UPDATE public.orders
      SET customer_id = v_customer_uuid
      WHERE customer_id IS NULL
        AND public.normalize_indian_mobile(phone) = v_phone;

      v_linked_existing := v_linked_existing + 1;

    ELSIF v_match_count > 1 THEN
      -- Multiple existing customers share this phone -> only link if customer_name matches 1 uniquely
      WITH matched_orders AS (
        SELECT id, LOWER(TRIM(COALESCE(customer_name, ''))) AS cname
        FROM public.orders
        WHERE customer_id IS NULL
          AND public.normalize_indian_mobile(phone) = v_phone
      )
      UPDATE public.orders o
      SET customer_id = sub.cid
      FROM (
        SELECT mo.id AS oid,
               (
                 SELECT c.id
                 FROM public.customers c
                 WHERE public.normalize_indian_mobile(c.phone) = v_phone
                   AND LOWER(TRIM(COALESCE(c.name, ''))) = mo.cname
                 LIMIT 1
               ) AS cid,
               (
                 SELECT COUNT(*)
                 FROM public.customers c
                 WHERE public.normalize_indian_mobile(c.phone) = v_phone
                   AND LOWER(TRIM(COALESCE(c.name, ''))) = mo.cname
               ) AS name_matches
        FROM matched_orders mo
      ) sub
      WHERE o.id = sub.oid AND sub.name_matches = 1 AND sub.cid IS NOT NULL;

      v_ambiguous_skipped := v_ambiguous_skipped + 1;
      RAISE NOTICE 'Ambiguous customer phone % during reconciliation (% existing customer rows); skipped unverified links.', v_phone, v_match_count;

    ELSE
      -- Zero existing customers for this phone -> auto-create ONE customer ONLY if all unlinked orders agree on name
      SELECT COUNT(DISTINCT LOWER(TRIM(COALESCE(customer_name, '')))),
             MAX(TRIM(customer_name))
      INTO v_distinct_names, v_cust_name
      FROM public.orders
      WHERE customer_id IS NULL
        AND public.normalize_indian_mobile(phone) = v_phone
        AND LENGTH(TRIM(COALESCE(customer_name, ''))) >= 1;

      IF v_distinct_names = 1 AND v_cust_name IS NOT NULL THEN
        v_customer_uuid := gen_random_uuid();
        v_next_cust_seq := v_next_cust_seq + 1;
        v_code := 'CUST-' || LPAD(v_next_cust_seq::TEXT, 4, '0');

        INSERT INTO public.customers (
          id, customer_code, name, phone, preferred_language, marketing_consent, created_at, updated_at
        ) VALUES (
          v_customer_uuid, v_code, v_cust_name, v_phone, 'ta', FALSE, NOW(), NOW()
        );

        UPDATE public.orders
        SET customer_id = v_customer_uuid
        WHERE customer_id IS NULL
          AND public.normalize_indian_mobile(phone) = v_phone;

        v_created_and_linked := v_created_and_linked + 1;
      ELSE
        v_ambiguous_skipped := v_ambiguous_skipped + 1;
        RAISE NOTICE 'Multiple distinct names (%) found on unlinked orders for phone %; left unlinked for manual review.', v_distinct_names, v_phone;
      END IF;
    END IF;
  END LOOP;

  -- Safely add FK constraint `orders.customer_id -> customers(id)` if not present
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.table_constraints tc
    JOIN information_schema.key_column_usage kcu
      ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
    WHERE tc.table_schema = 'public'
      AND tc.table_name = 'orders'
      AND tc.constraint_type = 'FOREIGN KEY'
      AND kcu.column_name = 'customer_id'
  ) THEN
    ALTER TABLE public.orders
      ADD CONSTRAINT orders_customer_id_fkey
      FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE SET NULL;
  END IF;

  RAISE NOTICE 'Reconciliation complete: linked_to_existing=%, created_and_linked=%, ambiguous_skipped=%.',
    v_linked_existing, v_created_and_linked, v_ambiguous_skipped;
END $$;

-- ------------------------------------------------------------------------------
-- SECTION 5: AUTHORITATIVE PAYMENT SUMMARY RECALCULATION (ENSURED PRESENT)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.recalculate_order_payment_summary(p_order_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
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

REVOKE ALL ON FUNCTION public.recalculate_order_payment_summary(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.recalculate_order_payment_summary(UUID) TO authenticated;

-- ------------------------------------------------------------------------------
-- SECTION 6: SAFE CUSTOMER MATCH / CREATE HELPER (PRESERVES MARKETING CONSENT)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.resolve_or_create_customer(
  p_customer_id UUID DEFAULT NULL,
  p_name TEXT DEFAULT '',
  p_phone TEXT DEFAULT '',
  p_alternate_phone TEXT DEFAULT NULL,
  p_address TEXT DEFAULT NULL,
  p_preferred_language TEXT DEFAULT 'ta'
)
RETURNS TABLE(customer_id UUID, customer_code TEXT, was_created BOOLEAN)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_norm_phone TEXT;
  v_norm_alt TEXT;
  v_clean_name TEXT;
  v_lang TEXT;
  v_match_count INTEGER := 0;
  v_exact_name_count INTEGER := 0;
  v_cust_id UUID;
  v_cust_code TEXT;
  v_next_seq INTEGER := 0;
BEGIN
  v_clean_name := TRIM(COALESCE(p_name, ''));
  v_norm_phone := public.normalize_indian_mobile(p_phone);
  v_norm_alt := NULLIF(public.normalize_indian_mobile(p_alternate_phone), '');
  v_lang := CASE WHEN LOWER(COALESCE(p_preferred_language, '')) = 'en' THEN 'en' ELSE 'ta' END;

  -- Serialize concurrent customer match/create by normalized mobile
  IF LENGTH(v_norm_phone) > 0 THEN
    PERFORM pg_advisory_xact_lock(hashtext('customer_phone:' || v_norm_phone));
  END IF;

  -- 1. Explicit customer UUID passed -> verify it exists and link directly
  IF p_customer_id IS NOT NULL THEN
    SELECT id, c.customer_code
    INTO v_cust_id, v_cust_code
    FROM public.customers c
    WHERE id = p_customer_id;

    IF FOUND THEN
      UPDATE public.customers
      SET
        name = CASE WHEN TRIM(COALESCE(name, '')) = '' AND LENGTH(v_clean_name) > 0 THEN v_clean_name ELSE name END,
        alternate_phone = COALESCE(NULLIF(TRIM(COALESCE(alternate_phone, '')), ''), v_norm_alt),
        address = COALESCE(NULLIF(TRIM(COALESCE(address, '')), ''), NULLIF(TRIM(COALESCE(p_address, '')), '')),
        updated_at = NOW()
      WHERE id = v_cust_id;
      -- NOTE: marketing_consent and preferred_language are deliberately preserved untouched

      customer_id := v_cust_id;
      customer_code := v_cust_code;
      was_created := FALSE;
      RETURN NEXT;
      RETURN;
    END IF;
  END IF;

  IF LENGTH(v_norm_phone) < 10 THEN
    RAISE EXCEPTION 'A valid 10-digit mobile number is required to link or create a customer profile.';
  END IF;
  IF LENGTH(v_clean_name) < 1 THEN
    RAISE EXCEPTION 'Customer name is required.';
  END IF;

  -- 2. Look up repeat customer by normalized mobile (with ambiguity safeguard)
  SELECT COUNT(*)
  INTO v_match_count
  FROM public.customers
  WHERE public.normalize_indian_mobile(phone) = v_norm_phone;

  IF v_match_count = 1 THEN
    SELECT id, c.customer_code
    INTO v_cust_id, v_cust_code
    FROM public.customers c
    WHERE public.normalize_indian_mobile(phone) = v_norm_phone
    LIMIT 1;

    UPDATE public.customers
    SET
      name = CASE WHEN TRIM(COALESCE(name, '')) = '' THEN v_clean_name ELSE name END,
      alternate_phone = COALESCE(NULLIF(TRIM(COALESCE(alternate_phone, '')), ''), v_norm_alt),
      address = COALESCE(NULLIF(TRIM(COALESCE(address, '')), ''), NULLIF(TRIM(COALESCE(p_address, '')), '')),
      updated_at = NOW()
    WHERE id = v_cust_id;

    customer_id := v_cust_id;
    customer_code := v_cust_code;
    was_created := FALSE;
    RETURN NEXT;
    RETURN;

  ELSIF v_match_count > 1 THEN
    SELECT COUNT(*)
    INTO v_exact_name_count
    FROM public.customers
    WHERE public.normalize_indian_mobile(phone) = v_norm_phone
      AND LOWER(TRIM(COALESCE(name, ''))) = LOWER(v_clean_name);

    IF v_exact_name_count = 1 THEN
      SELECT id, c.customer_code
      INTO v_cust_id, v_cust_code
      FROM public.customers c
      WHERE public.normalize_indian_mobile(phone) = v_norm_phone
        AND LOWER(TRIM(COALESCE(name, ''))) = LOWER(v_clean_name)
      LIMIT 1;

      customer_id := v_cust_id;
      customer_code := v_cust_code;
      was_created := FALSE;
      RETURN NEXT;
      RETURN;
    END IF;

    RAISE EXCEPTION 'Ambiguous customer match: % existing customer profiles share mobile number %. Please select the specific customer profile from search.', v_match_count, v_norm_phone;
  END IF;

  -- 3. Create new customer with genuine UUID PK + sequential human-friendly code
  -- CRITICAL: Never auto-grant promotional marketing_consent when creating from an order
  PERFORM pg_advisory_xact_lock(hashtext('customers_code_seq'));
  SELECT COALESCE(
    MAX(
      CASE
        WHEN c.customer_code ~ '^CUST-[0-9]+$'
          THEN SUBSTRING(c.customer_code FROM 6)::INTEGER
        ELSE 0
      END
    ),
    0
  ) + 1
  INTO v_next_seq
  FROM public.customers c;

  v_cust_id := gen_random_uuid();
  v_cust_code := 'CUST-' || LPAD(v_next_seq::TEXT, 4, '0');

  INSERT INTO public.customers (
    id,
    customer_code,
    name,
    phone,
    alternate_phone,
    address,
    preferred_language,
    marketing_consent,
    created_at,
    updated_at
  ) VALUES (
    v_cust_id,
    v_cust_code,
    v_clean_name,
    v_norm_phone,
    v_norm_alt,
    NULLIF(TRIM(COALESCE(p_address, '')), ''),
    v_lang,
    FALSE,
    NOW(),
    NOW()
  );

  customer_id := v_cust_id;
  customer_code := v_cust_code;
  was_created := TRUE;
  RETURN NEXT;
END;
$$;

-- Restrict helper to internal SECURITY DEFINER callers (`create_manual_order` & `submit_order`)
REVOKE ALL ON FUNCTION public.resolve_or_create_customer(UUID, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------------------------
-- SECTION 7: TRANSACTIONAL ADMIN MANUAL ORDER CREATION RPC
-- ------------------------------------------------------------------------------
-- Atomically resolves/creates customer (UUID PK + CUST code), generates next
-- conflict-free ORD-XXXX order_number, inserts order, order_items, and initial
-- payments, and recalculates order totals inside one PostgreSQL transaction.
-- If ANY step fails, PostgreSQL rolls back all changes automatically.
CREATE OR REPLACE FUNCTION public.create_manual_order(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_raw_cust_id TEXT;
  v_req_cust_uuid UUID;
  v_customer_name TEXT;
  v_phone TEXT;
  v_alt_phone TEXT;
  v_catering_location TEXT;
  v_event_address TEXT;
  v_city TEXT;
  v_pin_code TEXT;
  v_landmark TEXT;
  v_event_type TEXT;
  v_order_status TEXT;
  v_delivery_date DATE;
  v_guest_count INTEGER;
  v_notes TEXT;
  v_preferred_lang TEXT;
  v_total_amount NUMERIC(12, 2);
  v_items JSONB;
  v_payments JSONB;
  v_cust_rec RECORD;
  v_order_id UUID;
  v_order_number TEXT;
  v_next_ord_seq INTEGER := 0;
  v_first_qty NUMERIC;
  v_first_unit TEXT;
  v_item JSONB;
  v_raw_dish_id TEXT;
  v_verified_dish_id UUID;
  v_dish_name TEXT;
  v_cat_id TEXT;
  v_item_notes TEXT;
  v_quantity NUMERIC;
  v_unit TEXT;
  v_item_price NUMERIC;
  v_subtotal NUMERIC;
  v_pay JSONB;
  v_pay_amt NUMERIC(12, 2);
  v_pay_sum NUMERIC(12, 2) := 0;
  v_pay_date TIMESTAMPTZ;
  v_pay_method TEXT;
  v_pay_ref TEXT;
  v_pay_note TEXT;
  v_summary JSONB;
  v_combined_address TEXT;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Unauthorized: Only administrators may create manual orders.';
  END IF;

  v_raw_cust_id := NULLIF(TRIM(COALESCE(payload->>'customer_id', payload->>'customerId', '')), '');
  IF v_raw_cust_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    v_req_cust_uuid := v_raw_cust_id::UUID;
  ELSE
    v_req_cust_uuid := NULL;
  END IF;

  v_customer_name := TRIM(COALESCE(payload->>'customer_name', payload->>'customerName', ''));
  v_phone := public.normalize_indian_mobile(COALESCE(payload->>'phone', payload->>'mobile', ''));
  v_alt_phone := public.normalize_indian_mobile(COALESCE(payload->>'alternative_mobile', payload->>'alternate_phone', ''));
  v_catering_location := NULLIF(TRIM(COALESCE(payload->>'catering_location', '')), '');
  v_event_address := NULLIF(TRIM(COALESCE(payload->>'event_address', '')), '');
  v_city := NULLIF(TRIM(COALESCE(payload->>'city', '')), '');
  v_pin_code := NULLIF(TRIM(COALESCE(payload->>'pin_code', '')), '');
  v_landmark := NULLIF(TRIM(COALESCE(payload->>'landmark', '')), '');
  v_event_type := NULLIF(TRIM(COALESCE(payload->>'event_type', '')), '');
  v_order_status := COALESCE(NULLIF(TRIM(COALESCE(payload->>'order_status', '')), ''), 'Confirmed');
  v_preferred_lang := COALESCE(NULLIF(TRIM(COALESCE(payload->>'preferred_language', '')), ''), 'ta');
  v_guest_count := NULLIF(COALESCE(payload->>'guest_count', ''), '')::INTEGER;
  v_notes := TRIM(COALESCE(payload->>'notes', ''));
  v_total_amount := ROUND(GREATEST(COALESCE(NULLIF(payload->>'total_amount', '')::NUMERIC, 0), 0), 2);
  v_items := COALESCE(payload->'items', '[]'::jsonb);
  v_payments := COALESCE(payload->'payments', '[]'::jsonb);

  IF LENGTH(v_customer_name) < 1 THEN
    RAISE EXCEPTION 'Customer name is required.';
  END IF;
  IF LENGTH(v_phone) < 10 THEN
    RAISE EXCEPTION 'A valid 10-digit mobile number is required.';
  END IF;

  BEGIN
    v_delivery_date := NULLIF(COALESCE(payload->>'delivery_date', payload->>'order_date', ''), '')::DATE;
  EXCEPTION WHEN OTHERS THEN
    v_delivery_date := NULL;
  END;
  IF v_delivery_date IS NULL THEN
    RAISE EXCEPTION 'A valid delivery date (YYYY-MM-DD) is required.';
  END IF;

  IF jsonb_typeof(v_items) <> 'array' OR jsonb_array_length(v_items) = 0 THEN
    RAISE EXCEPTION 'Please select at least one food item.';
  END IF;

  -- Validate item quantities upfront before mutating anything
  FOR v_item IN SELECT * FROM jsonb_array_elements(v_items)
  LOOP
    IF COALESCE(v_item->>'quantity', '') <> '' THEN
      v_quantity := (v_item->>'quantity')::NUMERIC;
      IF v_quantity <= 0 THEN
        RAISE EXCEPTION 'Quantity for "%" must be greater than 0.', COALESCE(v_item->>'dish_name', 'dish');
      END IF;
    END IF;
  END LOOP;

  -- Validate payments upfront
  IF jsonb_typeof(v_payments) = 'array' AND jsonb_array_length(v_payments) > 0 THEN
    FOR v_pay IN SELECT * FROM jsonb_array_elements(v_payments)
    LOOP
      v_pay_amt := ROUND(COALESCE(NULLIF(v_pay->>'amount', '')::NUMERIC, 0), 2);
      IF v_pay_amt <= 0 THEN
        RAISE EXCEPTION 'Each payment record amount must be greater than ₹0.';
      END IF;
      v_pay_sum := v_pay_sum + v_pay_amt;
    END LOOP;

    IF v_total_amount <= 0 THEN
      RAISE EXCEPTION 'Total Amount must be greater than ₹0 when recording advance or installment payments.';
    END IF;
    IF v_pay_sum > v_total_amount THEN
      RAISE EXCEPTION 'Total initial payments (₹%) exceed Total Order Amount (₹%).', v_pay_sum, v_total_amount;
    END IF;
  END IF;

  v_combined_address := NULLIF(
    ARRAY_TO_STRING(
      ARRAY_REMOVE(ARRAY[v_catering_location, v_event_address, v_city, v_pin_code], NULL),
      ', '
    ),
    ''
  );

  -- 1. Resolve or create customer atomically (UUID PK + CUST-XXXX code)
  SELECT * INTO v_cust_rec
  FROM public.resolve_or_create_customer(
    v_req_cust_uuid,
    v_customer_name,
    v_phone,
    v_alt_phone,
    v_combined_address,
    v_preferred_lang
  );

  -- 2. Generate collision-free ORD-XXXX order number
  PERFORM pg_advisory_xact_lock(hashtext('orders_order_number_seq'));
  SELECT COALESCE(
    MAX(
      CASE
        WHEN o.order_number ~ '^ORD-[0-9]+$'
          THEN SUBSTRING(o.order_number FROM 5)::INTEGER
        ELSE 0
      END
    ),
    0
  ) + 1
  INTO v_next_ord_seq
  FROM public.orders o;

  v_order_number := 'ORD-' || LPAD(v_next_ord_seq::TEXT, 4, '0');
  v_order_id := gen_random_uuid();

  v_first_qty := NULL;
  v_first_unit := NULL;
  FOR v_item IN SELECT * FROM jsonb_array_elements(v_items)
  LOOP
    v_quantity := NULLIF(COALESCE(v_item->>'quantity', ''), '')::NUMERIC;
    IF v_quantity IS NOT NULL AND v_quantity > 0 THEN
      v_first_qty := v_quantity;
      v_first_unit := NULLIF(TRIM(COALESCE(v_item->>'unit', '')), '');
      EXIT;
    END IF;
  END LOOP;

  -- 3. Insert order linked to real customer UUID
  INSERT INTO public.orders (
    id,
    order_number,
    customer_id,
    customer_name,
    phone,
    delivery_date,
    guest_count,
    food_quantity,
    quantity_unit,
    total_amount,
    advance_amount,
    balance_amount,
    payment_status,
    order_status,
    catering_location,
    event_address,
    city,
    pin_code,
    landmark,
    event_type,
    notes,
    created_at,
    updated_at
  ) VALUES (
    v_order_id,
    v_order_number,
    v_cust_rec.customer_id,
    v_customer_name,
    v_phone,
    v_delivery_date,
    v_guest_count,
    v_first_qty,
    v_first_unit,
    v_total_amount,
    0,
    v_total_amount,
    'Unpaid',
    v_order_status,
    v_catering_location,
    v_event_address,
    v_city,
    v_pin_code,
    v_landmark,
    v_event_type,
    NULLIF(v_notes, ''),
    NOW(),
    NOW()
  );

  -- 4. Insert all selected order items
  FOR v_item IN SELECT * FROM jsonb_array_elements(v_items)
  LOOP
    v_raw_dish_id := NULLIF(TRIM(COALESCE(v_item->>'dish_id', v_item->>'dishId', '')), '');
    v_dish_name := TRIM(COALESCE(v_item->>'dish_name', v_item->>'dishName', 'Dish'));
    v_cat_id := NULLIF(TRIM(COALESCE(v_item->>'category_id', v_item->>'categoryId', '')), '');
    v_item_notes := NULLIF(TRIM(COALESCE(v_item->>'notes', '')), '');
    v_quantity := NULLIF(COALESCE(v_item->>'quantity', ''), '')::NUMERIC;
    v_unit := NULLIF(TRIM(COALESCE(v_item->>'unit', '')), '');
    v_item_price := COALESCE(NULLIF(COALESCE(v_item->>'price', ''), '')::NUMERIC, 0);
    v_subtotal := CASE
      WHEN v_quantity IS NOT NULL AND v_quantity > 0 AND v_item_price > 0
        THEN ROUND(v_quantity * v_item_price, 2)
      ELSE 0
    END;

    v_verified_dish_id := NULL;
    IF v_raw_dish_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      SELECT d.id INTO v_verified_dish_id FROM public.dishes d WHERE d.id = v_raw_dish_id::UUID LIMIT 1;
    END IF;

    INSERT INTO public.order_items (
      order_id,
      dish_id,
      dish_name,
      category_id,
      notes,
      quantity,
      unit,
      price,
      subtotal
    ) VALUES (
      v_order_id,
      v_verified_dish_id,
      v_dish_name,
      v_cat_id,
      v_item_notes,
      CASE WHEN v_quantity IS NOT NULL AND v_quantity > 0 THEN ROUND(v_quantity, 3) ELSE NULL END,
      v_unit,
      v_item_price,
      v_subtotal
    );
  END LOOP;

  -- 5. Insert any initial payment transactions
  IF jsonb_typeof(v_payments) = 'array' THEN
    FOR v_pay IN SELECT * FROM jsonb_array_elements(v_payments)
    LOOP
      v_pay_amt := ROUND(COALESCE(NULLIF(v_pay->>'amount', '')::NUMERIC, 0), 2);
      IF v_pay_amt > 0 THEN
        v_pay_method := COALESCE(NULLIF(TRIM(COALESCE(v_pay->>'method', '')), ''), 'UPI');
        v_pay_ref := NULLIF(TRIM(COALESCE(v_pay->>'transaction_reference', v_pay->>'transactionRef', '')), '');
        v_pay_note := NULLIF(TRIM(COALESCE(v_pay->>'note', v_pay->>'notes', '')), '');
        BEGIN
          v_pay_date := COALESCE(
            NULLIF(TRIM(COALESCE(v_pay->>'date', v_pay->>'payment_date', '')), '')::TIMESTAMPTZ,
            NOW()
          );
        EXCEPTION WHEN OTHERS THEN
          v_pay_date := NOW();
        END;

        INSERT INTO public.payments (
          order_id,
          amount,
          payment_method,
          payment_date,
          transaction_reference,
          notes
        ) VALUES (
          v_order_id,
          v_pay_amt,
          v_pay_method,
          v_pay_date,
          v_pay_ref,
          v_pay_note
        );
      END IF;
    END LOOP;
  END IF;

  -- 6. Authoritatively recalculate payment totals/status
  v_summary := public.recalculate_order_payment_summary(v_order_id);

  RETURN jsonb_build_object(
    'success', true,
    'order_id', v_order_id,
    'order_number', v_order_number,
    'customer_id', v_cust_rec.customer_id,
    'customer_code', v_cust_rec.customer_code,
    'customer_created', v_cust_rec.was_created,
    'total_amount', (v_summary->>'total_amount')::NUMERIC,
    'total_paid', (v_summary->>'total_paid')::NUMERIC,
    'balance_due', (v_summary->>'balance_due')::NUMERIC,
    'payment_status', v_summary->>'payment_status',
    'item_count', jsonb_array_length(v_items)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.create_manual_order(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_manual_order(JSONB) TO authenticated;

-- ------------------------------------------------------------------------------
-- SECTION 8: FIX PUBLIC WEBSITE `submit_order` CUSTOMER UUID LINKING
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.submit_order(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_customer_name TEXT;
  v_mobile TEXT;
  v_alternative_mobile TEXT;
  v_catering_location TEXT;
  v_event_address TEXT;
  v_city TEXT;
  v_pin_code TEXT;
  v_landmark TEXT;
  v_event_type TEXT;
  v_order_date DATE;
  v_guest_count INTEGER;
  v_notes TEXT;
  v_items JSONB;
  v_cust_rec RECORD;
  v_order_id UUID;
  v_order_number TEXT;
  v_next_seq INTEGER := 0;
  v_item JSONB;
  v_raw_dish_id TEXT;
  v_verified_dish_id UUID;
  v_dish_name TEXT;
  v_cat_id TEXT;
  v_item_notes TEXT;
  v_quantity NUMERIC;
  v_unit TEXT;
  v_item_price NUMERIC;
  v_subtotal NUMERIC;
  v_first_qty NUMERIC;
  v_first_unit TEXT;
  v_recent_order_count INTEGER;
BEGIN
  v_customer_name := TRIM(COALESCE(payload->>'customer_name', payload->>'customerName', ''));
  v_mobile := public.normalize_indian_mobile(COALESCE(payload->>'mobile', payload->>'phone', ''));
  v_alternative_mobile := public.normalize_indian_mobile(COALESCE(payload->>'alternative_mobile', payload->>'alternativeMobile', ''));
  v_catering_location := NULLIF(TRIM(COALESCE(payload->>'catering_location', '')), '');
  v_event_address := TRIM(COALESCE(payload->>'event_address', payload->>'eventAddress', ''));
  v_city := NULLIF(TRIM(COALESCE(payload->>'city', '')), '');
  v_pin_code := NULLIF(TRIM(COALESCE(payload->>'pin_code', '')), '');
  v_landmark := NULLIF(TRIM(COALESCE(payload->>'landmark', '')), '');
  v_event_type := NULLIF(TRIM(COALESCE(payload->>'event_type', payload->>'eventType', '')), '');
  v_notes := TRIM(COALESCE(payload->>'notes', ''));
  v_guest_count := NULLIF(COALESCE(payload->>'guest_count', payload->>'guestCount', ''), '')::INTEGER;
  v_items := COALESCE(payload->'items', '[]'::jsonb);

  IF LENGTH(v_customer_name) < 2 THEN
    RAISE EXCEPTION 'Customer name is required and must be at least 2 characters.';
  END IF;
  IF LENGTH(v_mobile) < 10 THEN
    RAISE EXCEPTION 'A valid 10-digit mobile number is required.';
  END IF;
  IF LENGTH(v_event_address) < 3 THEN
    RAISE EXCEPTION 'Catering event address is required.';
  END IF;

  BEGIN
    v_order_date := COALESCE(
      NULLIF(payload->>'order_date', '')::DATE,
      NULLIF(payload->>'delivery_date', '')::DATE,
      NULLIF(payload->>'event_date', '')::DATE
    );
  EXCEPTION WHEN OTHERS THEN
    v_order_date := NULL;
  END;

  IF v_order_date IS NULL THEN
    RAISE EXCEPTION 'A valid catering function date (YYYY-MM-DD) is required.';
  END IF;
  IF jsonb_array_length(v_items) = 0 THEN
    RAISE EXCEPTION 'Order must include at least one selected food item.';
  END IF;

  SELECT COUNT(*)
  INTO v_recent_order_count
  FROM public.orders
  WHERE public.normalize_indian_mobile(phone) = v_mobile
    AND delivery_date = v_order_date
    AND created_at > (NOW() - INTERVAL '60 seconds');

  IF v_recent_order_count > 0 THEN
    RAISE EXCEPTION 'Duplicate order detected. Please wait a moment before re-submitting.';
  END IF;

  SELECT * INTO v_cust_rec
  FROM public.resolve_or_create_customer(
    NULL,
    v_customer_name,
    v_mobile,
    v_alternative_mobile,
    NULLIF(ARRAY_TO_STRING(ARRAY_REMOVE(ARRAY[v_catering_location, v_event_address, v_city, v_pin_code], NULL), ', '), ''),
    COALESCE(payload->>'preferred_language', 'ta')
  );

  PERFORM pg_advisory_xact_lock(hashtext('orders_order_number_seq'));
  SELECT COALESCE(
    MAX(
      CASE
        WHEN o.order_number ~ '^ORD-[0-9]+$'
          THEN SUBSTRING(o.order_number FROM 5)::INTEGER
        ELSE 0
      END
    ),
    0
  ) + 1
  INTO v_next_seq
  FROM public.orders o;

  v_order_id := gen_random_uuid();
  v_order_number := 'ORD-' || LPAD(v_next_seq::TEXT, 4, '0');

  v_first_qty := NULL;
  v_first_unit := NULL;
  FOR v_item IN SELECT * FROM jsonb_array_elements(v_items)
  LOOP
    v_quantity := NULLIF(COALESCE(v_item->>'quantity', ''), '')::NUMERIC;
    IF v_quantity IS NOT NULL AND v_quantity > 0 THEN
      v_first_qty := v_quantity;
      v_first_unit := NULLIF(TRIM(COALESCE(v_item->>'unit', '')), '');
      EXIT;
    END IF;
  END LOOP;

  INSERT INTO public.orders (
    id,
    order_number,
    customer_id,
    customer_name,
    phone,
    delivery_date,
    guest_count,
    food_quantity,
    quantity_unit,
    total_amount,
    advance_amount,
    balance_amount,
    payment_status,
    order_status,
    catering_location,
    event_address,
    city,
    pin_code,
    landmark,
    event_type,
    notes,
    created_at,
    updated_at
  ) VALUES (
    v_order_id,
    v_order_number,
    v_cust_rec.customer_id,
    v_customer_name,
    v_mobile,
    v_order_date,
    v_guest_count,
    v_first_qty,
    v_first_unit,
    0,
    0,
    0,
    'Unpaid',
    'Pending',
    v_catering_location,
    v_event_address,
    v_city,
    v_pin_code,
    v_landmark,
    v_event_type,
    NULLIF(v_notes, ''),
    NOW(),
    NOW()
  );

  FOR v_item IN SELECT * FROM jsonb_array_elements(v_items)
  LOOP
    v_raw_dish_id := NULLIF(TRIM(COALESCE(v_item->>'dish_id', v_item->>'dishId', '')), '');
    v_dish_name := TRIM(COALESCE(v_item->>'dish_name', v_item->>'dishName', 'Dish'));
    v_cat_id := NULLIF(TRIM(COALESCE(v_item->>'category_id', v_item->>'categoryId', '')), '');
    v_item_notes := NULLIF(TRIM(COALESCE(v_item->>'notes', '')), '');
    v_quantity := NULLIF(COALESCE(v_item->>'quantity', ''), '')::NUMERIC;
    v_unit := NULLIF(TRIM(COALESCE(v_item->>'unit', '')), '');
    v_item_price := COALESCE(NULLIF(COALESCE(v_item->>'price', ''), '')::NUMERIC, 0);
    v_subtotal := CASE WHEN v_quantity IS NOT NULL AND v_quantity > 0 AND v_item_price > 0 THEN ROUND(v_quantity * v_item_price, 2) ELSE 0 END;

    v_verified_dish_id := NULL;
    IF v_raw_dish_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      SELECT d.id INTO v_verified_dish_id FROM public.dishes d WHERE d.id = v_raw_dish_id::UUID LIMIT 1;
    END IF;

    INSERT INTO public.order_items (
      order_id, dish_id, dish_name, category_id, notes, quantity, unit, price, subtotal
    ) VALUES (
      v_order_id,
      v_verified_dish_id,
      v_dish_name,
      v_cat_id,
      v_item_notes,
      CASE WHEN v_quantity IS NOT NULL AND v_quantity > 0 THEN v_quantity ELSE NULL END,
      v_unit,
      v_item_price,
      v_subtotal
    );
  END LOOP;

  RETURN jsonb_build_object(
    'success', true,
    'order_id', v_order_id,
    'order_number', v_order_number,
    'customer_id', v_cust_rec.customer_id,
    'customer_code', v_cust_rec.customer_code,
    'customer_name', v_customer_name,
    'mobile', v_mobile,
    'item_count', jsonb_array_length(v_items)
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.submit_order(JSONB) TO anon, authenticated;

-- ------------------------------------------------------------------------------
-- SECTION 9: RLS POLICIES ON `customers`, `orders`, `order_items`, `payments`, `invoices`
-- (Maintains strict protection; run `supabase_security_fix.sql` as well for all
--  remaining catalog/inventory/rental tables if not yet applied.)
-- ------------------------------------------------------------------------------
ALTER TABLE IF EXISTS public.customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.invoices ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.payments FROM anon;
REVOKE ALL ON TABLE public.invoices FROM anon;
REVOKE SELECT, UPDATE, DELETE ON TABLE public.customers FROM anon;
REVOKE SELECT, UPDATE, DELETE ON TABLE public.orders FROM anon;
REVOKE SELECT, UPDATE, DELETE ON TABLE public.order_items FROM anon;
GRANT ALL ON TABLE public.customers, public.orders, public.order_items, public.payments, public.invoices TO authenticated;

DROP POLICY IF EXISTS "customers_admin_all" ON public.customers;
CREATE POLICY "customers_admin_all"
ON public.customers FOR ALL
TO authenticated
USING (public.is_admin())
WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS "orders_admin_all" ON public.orders;
CREATE POLICY "orders_admin_all"
ON public.orders FOR ALL
TO authenticated
USING (public.is_admin())
WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS "order_items_admin_all" ON public.order_items;
CREATE POLICY "order_items_admin_all"
ON public.order_items FOR ALL
TO authenticated
USING (public.is_admin())
WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS "payments_admin_all" ON public.payments;
CREATE POLICY "payments_admin_all"
ON public.payments FOR ALL
TO authenticated
USING (public.is_admin())
WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS "invoices_admin_all" ON public.invoices;
CREATE POLICY "invoices_admin_all"
ON public.invoices FOR ALL
TO authenticated
USING (public.is_admin())
WITH CHECK (public.is_admin());

NOTIFY pgrst, 'reload schema';

COMMIT;

-- ------------------------------------------------------------------------------
-- SECTION 10: READ-ONLY POST-MIGRATION AUDIT & VERIFICATION QUERIES
-- ------------------------------------------------------------------------------
-- Check orders still missing customer_id (Expected: 0 unless ambiguous phone)
SELECT id, order_number, customer_name, phone, delivery_date, total_amount, created_at
FROM public.orders
WHERE customer_id IS NULL
ORDER BY created_at DESC;

-- Check customer profile order counts & last order dates
SELECT
  c.id,
  c.customer_code,
  c.name,
  c.phone,
  c.marketing_consent,
  c.preferred_language,
  COUNT(o.id) AS total_orders,
  MAX(o.delivery_date) AS last_order_date
FROM public.customers c
LEFT JOIN public.orders o ON o.customer_id = c.id
GROUP BY c.id, c.customer_code, c.name, c.phone, c.marketing_consent, c.preferred_language
ORDER BY MAX(o.created_at) DESC NULLS LAST, c.created_at DESC;
