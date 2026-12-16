-- ==============================================================================
-- KANCHI AMBAL CATERING — COMPLETE CONSOLIDATED SUPABASE DATABASE MIGRATION
-- File: KANCHI_AMBAL_SUPABASE_COMPLETE_UPDATE.sql
-- Production URL: https://kanchiambalcatering01.vercel.app/
--
-- CONSOLIDATES IN VERIFIED DEPENDENCY ORDER (Zero duplicates / zero conflicts):
--   1. supabase_schema_fix.sql
--   2. supabase_food_translation_fix.sql
--   3. fix_manual_order_and_customer_sync.sql
--   4. customer_order_invoice_delete_fix.sql
--   5. supabase_security_fix.sql
--   6. supabase_verification.sql (read-only audit queries at the bottom)
--
-- EXECUTION INSTRUCTIONS (SUPABASE SQL EDITOR):
--   1. Verify you have a current backup (e.g., local backup in downloads / pg_dump).
--   2. Verify your administrator UUID is registered in `public.admin_users`:
--        SELECT a.id, a.name, u.email FROM public.admin_users a
--        LEFT JOIN auth.users u ON u.id = a.id;
--      If your admin user is missing, register ONLY your specific admin email first:
--        INSERT INTO public.admin_users (id, name)
--        SELECT id, COALESCE(raw_user_meta_data->>'full_name', email, 'Admin Owner')
--        FROM auth.users WHERE LOWER(email) = LOWER('kanchiambalcatering@gmail.com')
--        ON CONFLICT (id) DO NOTHING;
--   3. Paste this entire file into Supabase SQL Editor -> Run.
--   4. Review the Notices and the final Verification Query outputs (Section 11).
--
-- TRANSACTION ARCHITECTURE & WHY STORAGE IS SEPARATE:
--   - Sections 1 through 9 (all `public` schema extensions, indexes, constraints,
--     `business_expenses` table, data reconciliation, Tamil menu translations,
--     triggers, all 23 RPC functions, RLS enforcement, and grants) execute inside
--     ONE atomic PostgreSQL transaction (`BEGIN; ... COMMIT;`). If any step fails,
--     PostgreSQL rolls back every change cleanly without partial state.
--   - Section 10 (`storage.buckets` and `storage.objects` RLS policies) runs in its
--     own guarded `DO $$ ... END $$;` block AFTER `COMMIT;` because:
--       (a) On hosted Supabase, `storage.objects` is often owned by the internal
--           `supabase_storage_admin` role rather than the SQL Editor's `postgres`
--           role; an `insufficient_privilege` (`42501`) error inside Transaction 1
--           would otherwise abort and roll back all `public` schema, RPC, and RLS
--           changes.
--       (b) On non-Supabase / vanilla PostgreSQL instances (such as local isolated
--           PostgreSQL restore validation), the `storage` schema does not exist.
--
-- NON-DESTRUCTIVE & COMPATIBILITY GUARANTEES:
--   - ZERO DROP TABLE, ZERO TRUNCATE, ZERO deletion of genuine orders, items,
--     customers, payments, invoices, dishes, categories, leads, or settings.
--   - Preserves existing `public.admin_users` WITHOUT auto-promoting other users.
--   - Preserves existing `customers.marketing_consent` (never auto-opts in).
--   - Preserves `orders_customer_id_fkey` and `invoices_order_id_fkey` integrity
--     (no unsafe `ON DELETE CASCADE` across financial tables).
--   - Compatible with BOTH existing public site flows (`categories`, `dishes`,
--     `site_settings`, `submit_order`, `submit_customer_enquiry`, `admin_users`)
--     and the updated frontend (`6c65844+`).
--
-- ROLLBACK GUIDE:
--   - Transaction 1 is atomic: if any statement in Sections 1–9 errors, nothing
--     commits.
--   - Post-commit rollback: restore from your pre-migration pg_dump / backup, OR
--     selectively drop newly added triggers/RPCs without touching customer data:
--       DROP TRIGGER IF EXISTS trg_payments_sync_order ON public.payments;
--       DROP TRIGGER IF EXISTS trg_orders_recalc_balance ON public.orders;
-- ==============================================================================

BEGIN;

-- ==============================================================================
-- SECTION 1: ADMIN VERIFICATION & NORMALIZATION FOUNDATIONS
-- ==============================================================================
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

REVOKE ALL ON FUNCTION public.is_admin() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated, anon;

CREATE OR REPLACE FUNCTION public.normalize_indian_mobile(p_raw TEXT)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public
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

REVOKE ALL ON FUNCTION public.normalize_indian_mobile(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.normalize_indian_mobile(TEXT) TO authenticated, anon;

DO $$
DECLARE
  v_admin_count INTEGER := 0;
BEGIN
  SELECT COUNT(*)::INTEGER INTO v_admin_count FROM public.admin_users;
  IF v_admin_count = 0 THEN
    RAISE NOTICE 'NOTICE: public.admin_users currently has 0 rows. Register your admin Auth user UUID before testing /admin under RLS.';
  ELSE
    RAISE NOTICE 'Verified % existing row(s) preserved in public.admin_users.', v_admin_count;
  END IF;
END $$;

-- ==============================================================================
-- SECTION 2: SAFE ADDITIVE SCHEMA EXTENSIONS, CONSTRAINTS & INDEXES
-- ==============================================================================
-- 2A. Customers (base: id, name, phone, alternate_phone, address, created_at)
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
  ADD COLUMN IF NOT EXISTS is_archived BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS archive_reason TEXT,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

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

-- Backfill sequential `customer_code` (`CUST-0001`, ...) only where blank/NULL
DO $$
DECLARE
  r RECORD;
  v_seq INTEGER := 0;
  v_dup_codes INTEGER := 0;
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

  SELECT COUNT(*) INTO v_dup_codes
  FROM (
    SELECT customer_code
    FROM public.customers
    WHERE customer_code IS NOT NULL AND TRIM(customer_code) <> ''
    GROUP BY customer_code
    HAVING COUNT(*) > 1
  ) d;

  IF v_dup_codes = 0 THEN
    CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_customer_code_uniq
      ON public.customers (customer_code)
      WHERE customer_code IS NOT NULL;
  ELSE
    RAISE NOTICE 'Audit notice: % duplicate customer_code value(s) detected; skipped UNIQUE index.', v_dup_codes;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_customers_phone_raw
  ON public.customers (phone);
CREATE INDEX IF NOT EXISTS idx_customers_phone_normalized
  ON public.customers ((public.normalize_indian_mobile(phone)));
CREATE INDEX IF NOT EXISTS idx_customers_is_archived
  ON public.customers (is_archived, created_at DESC);

-- 2B. Orders (preserves all 16 verified base columns + additive event & lifecycle cols)
ALTER TABLE IF EXISTS public.orders
  ADD COLUMN IF NOT EXISTS catering_location TEXT,
  ADD COLUMN IF NOT EXISTS event_address TEXT,
  ADD COLUMN IF NOT EXISTS city TEXT,
  ADD COLUMN IF NOT EXISTS pin_code TEXT,
  ADD COLUMN IF NOT EXISTS landmark TEXT,
  ADD COLUMN IF NOT EXISTS event_type TEXT,
  ADD COLUMN IF NOT EXISTS is_archived BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancellation_reason TEXT,
  ADD COLUMN IF NOT EXISTS is_test_order BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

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
    RAISE NOTICE 'Audit notice: % duplicate order_number value(s) detected; skipped UNIQUE index on orders.order_number.', v_dup_order_nums;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_orders_created_at ON public.orders (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_delivery_date ON public.orders (delivery_date);
CREATE INDEX IF NOT EXISTS idx_orders_order_status ON public.orders (order_status);
CREATE INDEX IF NOT EXISTS idx_orders_order_number ON public.orders (order_number);
CREATE INDEX IF NOT EXISTS idx_orders_customer_id ON public.orders (customer_id);
CREATE INDEX IF NOT EXISTS idx_orders_phone_normalized
  ON public.orders ((public.normalize_indian_mobile(phone)));
CREATE INDEX IF NOT EXISTS idx_orders_is_archived_created_at
  ON public.orders (is_archived, created_at DESC);

-- 2C. Order Items (`unit` must allow NULL for "Not specified")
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

CREATE INDEX IF NOT EXISTS idx_order_items_order_id ON public.order_items (order_id);

-- 2D. Payments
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
  RAISE NOTICE 'payments check constraint audit note: %', SQLERRM;
END $$;

CREATE INDEX IF NOT EXISTS idx_payments_order_id ON public.payments (order_id);
CREATE INDEX IF NOT EXISTS idx_payments_payment_date ON public.payments (payment_date);

-- 2E. Invoices (preserves PK, FK, UNIQUE(invoice_number) + revision/lifecycle cols)
ALTER TABLE IF EXISTS public.invoices
  ADD COLUMN IF NOT EXISTS order_number TEXT,
  ADD COLUMN IF NOT EXISTS revision_number INTEGER DEFAULT 1,
  ADD COLUMN IF NOT EXISTS paid_amount NUMERIC(12, 2),
  ADD COLUMN IF NOT EXISTS balance_amount NUMERIC(12, 2),
  ADD COLUMN IF NOT EXISTS payment_status VARCHAR(50),
  ADD COLUMN IF NOT EXISTS payment_snapshot JSONB DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'Active',
  ADD COLUMN IF NOT EXISTS is_archived BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS is_test_invoice BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS voided_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS void_reason TEXT,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'invoices') THEN
    UPDATE public.invoices
    SET status = 'Active'
    WHERE status IS NULL OR status NOT IN ('Active', 'Cancelled', 'Archived', 'Voided', 'Draft');

    ALTER TABLE public.invoices DROP CONSTRAINT IF EXISTS invoices_status_check;
    ALTER TABLE public.invoices
      ADD CONSTRAINT invoices_status_check
      CHECK (status IN ('Active', 'Cancelled', 'Archived', 'Voided', 'Draft'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_invoices_order_id ON public.invoices (order_id);
CREATE INDEX IF NOT EXISTS idx_invoices_created_at ON public.invoices (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_invoices_order_status
  ON public.invoices (order_id, status, is_archived);

-- 2F. Site Settings & Purchase Documents indexes
DO $$
DECLARE
  v_dup_keys INTEGER := 0;
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'site_settings') THEN
    ALTER TABLE public.site_settings ADD COLUMN IF NOT EXISTS setting_key TEXT;
    ALTER TABLE public.site_settings ADD COLUMN IF NOT EXISTS setting_value JSONB;
    ALTER TABLE public.site_settings ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

    SELECT COUNT(*) INTO v_dup_keys
    FROM (
      SELECT setting_key
      FROM public.site_settings
      WHERE setting_key IS NOT NULL
      GROUP BY setting_key
      HAVING COUNT(*) > 1
    ) d;

    IF v_dup_keys = 0 THEN
      CREATE UNIQUE INDEX IF NOT EXISTS idx_site_settings_setting_key_uniq
        ON public.site_settings (setting_key)
        WHERE setting_key IS NOT NULL;
    ELSE
      RAISE NOTICE 'Audit notice: % duplicate site_settings.setting_key value(s) detected; skipped UNIQUE index.', v_dup_keys;
    END IF;
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'purchase_documents') THEN
    CREATE INDEX IF NOT EXISTS idx_purchase_documents_created_at
      ON public.purchase_documents (created_at DESC);
  END IF;
END $$;

-- ==============================================================================
-- SECTION 3: DEDICATED BUSINESS EXPENSES TABLE & SCHEMA CAPABILITY MARKER
-- ==============================================================================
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

-- Safely migrate any previously stored expenses from `site_settings` (`kanchi_business_expenses`)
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
        NULL; -- Preserve migration atomicity if legacy entry is malformed
      END;
    END LOOP;
  END IF;
END $$;

-- Publish capability marker so frontend queries `public.business_expenses`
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

-- ==============================================================================
-- SECTION 4: NON-DESTRUCTIVE ORDER <-> CUSTOMER RECONCILIATION
-- ==============================================================================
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
  -- Clear any dangling customer_id pointing to a deleted customer (do NOT delete order)
  FOR v_customer_uuid IN
    SELECT DISTINCT o.customer_id
    FROM public.orders o
    LEFT JOIN public.customers c ON c.id = o.customer_id
    WHERE o.customer_id IS NOT NULL AND c.id IS NULL
  LOOP
    RAISE NOTICE 'Broken FK reference detected: orders.customer_id=% has no matching row in public.customers; resetting link to NULL before reconciliation.', v_customer_uuid;
    UPDATE public.orders SET customer_id = NULL WHERE customer_id = v_customer_uuid;
  END LOOP;

  -- Report duplicate normalized phones without merging profiles automatically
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

  -- Preserve existing FK if already defined; create safely only when missing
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

  RAISE NOTICE 'Customer-order reconciliation: linked_to_existing=%, created_and_linked=%, ambiguous_skipped=%.',
    v_linked_existing, v_created_and_linked, v_ambiguous_skipped;
END $$;

-- ==============================================================================
-- SECTION 5: COMPLETE ENGLISH & TAMIL FOOD MENU TRANSLATION UPDATES
-- ==============================================================================
WITH category_translations (en_key, ta_name) AS (
  VALUES
    ('starters', 'தொடக்க உணவுகள்'),
    ('starter', 'தொடக்க உணவுகள்'),
    ('bonda & bajji', 'போண்டா & பஜ்ஜி'),
    ('bonda-bajji', 'போண்டா & பஜ்ஜி'),
    ('beverages', 'பானங்கள்'),
    ('beverage', 'பானங்கள்'),
    ('variety rice', 'சாத வகைகள்'),
    ('rice varieties', 'சாத வகைகள்'),
    ('meals & sides', 'சாப்பாடு & துணை உணவுகள்'),
    ('vada varieties', 'வடை வகைகள்'),
    ('payasam varieties', 'பாயசம் வகைகள்'),
    ('indian breads', 'ரொட்டி வகைகள்'),
    ('gravy varieties', 'குருமா & கிரேவி வகைகள்'),
    ('halwa & sweets', 'அல்வா வகைகள்'),
    ('halwa', 'அல்வா வகைகள்'),
    ('traditional sweets', 'இனிப்பு வகைகள்'),
    ('sweets', 'இனிப்பு வகைகள்'),
    ('tiffin varieties', 'சிற்றுண்டி (டிஃபின்)'),
    ('tiffin', 'சிற்றுண்டி (டிஃபின்)'),
    ('accompaniments', 'தொட்டுக்கைகள் & சட்னி'),
    ('special counters', 'சிறப்பு கவுண்டர்கள்'),
    ('breakfast', 'காலை உணவு'),
    ('main course', 'முதன்மை உணவுகள்'),
    ('snacks', 'சிற்றுண்டி & தின்பண்டங்கள்'),
    ('desserts', 'இனிப்பு வகைகள்'),
    ('vegetable side dishes', 'காய்கறி துணை உணவுகள்'),
    ('chutneys', 'சட்னி வகைகள்'),
    ('sambar varieties', 'சாம்பார் வகைகள்'),
    ('rasam varieties', 'ரசம் வகைகள்'),
    ('banana leaf meals', 'வாழை இலை சாப்பாடு'),
    ('normal meals', 'சாதாரண சாப்பாடு'),
    ('customized meals', 'விருப்பத்திற்கேற்ற சாப்பாடு'),
    ('special menu items', 'சிறப்பு உணவு வகைகள்')
)
UPDATE public.categories c
SET tamil_name = ct.ta_name
FROM category_translations ct
WHERE LOWER(TRIM(c.name)) = ct.en_key
  AND (
    c.tamil_name IS NULL
    OR TRIM(c.tamil_name) = ''
    OR c.tamil_name !~ '[ஂ-௺]'
    OR LOWER(TRIM(c.tamil_name)) = LOWER(TRIM(c.name))
  );

UPDATE public.dishes
SET tamil_name = 'கொண்டைக்கடலை சுண்டல்'
WHERE LOWER(TRIM(name)) = 'sundal'
  AND (
    tamil_name IS NULL
    OR TRIM(tamil_name) = ''
    OR tamil_name = 'கொண்டைக் கடலை (சுண்டல்)'
    OR tamil_name !~ '[ஂ-௺]'
  );

WITH dish_translations (en_key, ta_name) AS (
  VALUES
    -- Starters
    ('veg cutlet', 'காய்கறி கட்லெட்'),
    ('spring roll', 'ஸ்பிரிங் ரோல்'),
    ('cheese ball', 'சீஸ் பால்'),
    ('veg roll', 'காய்கறி ரோல்'),
    ('paneer roll', 'பனீர் ரோல்'),
    ('french fries', 'பிரெஞ்சு பிரைஸ்'),
    ('veg lollipop', 'காய்கறி லாலிபாப்'),
    ('veg vanjaram', 'சைவ வஞ்சரம்'),
    ('aloo tikka', 'உருளைக்கிழங்கு டிக்கா'),
    ('cauliflower chilli', 'காலிஃபிளவர் சில்லி'),
    ('smiley veg', 'ஸ்மைலி காய்கறி'),
    ('mushroom 65', 'காளான் 65'),
    ('baby corn 65', 'பேபி கார்ன் 65'),
    ('sundal', 'கொண்டைக்கடலை சுண்டல்'),
    -- Bonda & Bajji
    ('bonda', 'போண்டா'),
    ('mysore bonda', 'மைசூர் போண்டா'),
    ('medu pakoda', 'மெது பக்கோடா'),
    ('masal bonda', 'மசாலா போண்டா'),
    ('masala bonda', 'மசாலா போண்டா'),
    ('onion bonda', 'வெங்காய போண்டா'),
    ('potato bonda', 'உருளைக்கிழங்கு போண்டா'),
    ('raw banana bajji', 'வாழைக்காய் பஜ்ஜி'),
    ('bread bajji', 'ரொட்டி பஜ்ஜி'),
    ('chilli bajji', 'மிளகாய் பஜ்ஜி'),
    ('cashew pakoda', 'முந்திரி பக்கோடா'),
    ('onion bajji', 'வெங்காய பஜ்ஜி'),
    ('potato bajji', 'உருளைக்கிழங்கு பஜ்ஜி'),
    ('paneer bajji', 'பனீர் பஜ்ஜி'),
    -- Beverages
    ('tea', 'தேநீர்'),
    ('coffee', 'காபி'),
    ('filter coffee', 'ஃபில்டர் காபி'),
    ('horlicks', 'ஹார்லிக்ஸ்'),
    ('boost', 'பூஸ்ட்'),
    ('bournvita', 'போர்ன்விட்டா'),
    ('chukku coffee', 'சுக்கு காபி'),
    ('ragi malt', 'கேழ்வரகு கூழ்'),
    ('badam milk', 'பாதாம் பால்'),
    ('welcome juice', 'வரவேற்பு பழச்சாறு'),
    ('fresh juice', 'புதிய பழச்சாறு'),
    ('milk', 'பால்'),
    ('rose milk', 'ரோஸ் மில்க்'),
    ('lemon juice', 'எலுமிச்சை பழச்சாறு'),
    ('water bottle', 'தண்ணீர் பாட்டில்'),
    -- Variety Rice
    ('sambar rice', 'சாம்பார் சாதம்'),
    ('bisi bele bath', 'பிசிபேளா பாத்'),
    ('tamarind rice', 'புளி சாதம்'),
    ('lemon rice', 'எலுமிச்சை சாதம்'),
    ('bagala bath', 'பகாலா பாத் (தயிர் சாதம்)'),
    ('curd rice', 'தயிர் சாதம்'),
    ('tomato rice', 'தக்காளி சாதம்'),
    ('veg biryani', 'காய்கறி பிரியாணி'),
    ('veg pulao', 'காய்கறி புலாவ்'),
    ('mushroom biryani', 'காளான் பிரியாணி'),
    ('gobi rice', 'காலிஃபிளவர் சாதம்'),
    ('mango rice', 'மாங்காய் சாதம்'),
    ('coconut rice', 'தேங்காய் சாதம்'),
    ('curry leaves rice', 'கறிவேப்பிலை சாதம்'),
    ('pudina rice', 'புதினா சாதம்'),
    ('mint rice', 'புதினா சாதம்'),
    ('pepper rice', 'மிளகு சாதம்'),
    ('samba rice', 'சம்பா சாதம்'),
    ('coriander rice', 'கொத்தமல்லி சாதம்'),
    ('vegetable rice', 'காய்கறி சாதம்'),
    ('jeera rice', 'சீரக சாதம்'),
    ('ghee rice', 'நெய் சாதம்'),
    -- Meals & Sides
    ('banana leaf meals', 'வாழை இலை சாப்பாடு'),
    ('banana leaf meals (customized)', 'விருப்பத்திற்கேற்ற வாழை இலை சாப்பாடு'),
    ('customized banana leaf meals', 'விருப்பத்திற்கேற்ற வாழை இலை சாப்பாடு'),
    ('normal meals', 'சாதாரண சாப்பாடு'),
    ('rice', 'சாதம்'),
    ('white rice', 'வெள்ளை சாதம்'),
    ('sambar', 'சாம்பார்'),
    ('vatha kuzhambu', 'வத்தக்குழம்பு'),
    ('rasam', 'ரசம்'),
    ('tomato rasam', 'தக்காளி ரசம்'),
    ('pepper rasam', 'மிளகு ரசம்'),
    ('pineapple rasam', 'அன்னாசி ரசம்'),
    ('garlic rasam', 'பூண்டு ரசம்'),
    ('buttermilk', 'மோர்'),
    ('poriyal', 'பொரியல்'),
    ('beans poriyal', 'பீன்ஸ் பொரியல்'),
    ('cabbage poriyal', 'முட்டைக்கோஸ் பொரியல்'),
    ('potato fry', 'உருளைக்கிழங்கு வறுவல்'),
    ('kootu', 'கூட்டு'),
    ('appalam', 'அப்பளம்'),
    ('pickle', 'ஊறுகாய்'),
    ('aviyal', 'அவியல்'),
    ('potato chips', 'உருளைக்கிழங்கு சிப்ஸ்'),
    ('banana chips', 'வாழைக்காய் சிப்ஸ்'),
    ('tapioca chips', 'மரவள்ளிக்கிழங்கு சிப்ஸ்'),
    ('nendran chips', 'நேந்திரன் சிப்ஸ்'),
    ('beeda', 'பீடா'),
    ('vathal varieties', 'வத்தல் வகைகள்'),
    ('lemon sevai', 'எலுமிச்சை சேவை'),
    ('tamarind sevai', 'புளி சேவை'),
    ('banana', 'வாழைப்பழம்'),
    -- Vada Varieties
    ('medu vada', 'உளுந்து வடை'),
    ('sago vada', 'ஜவ்வரிசி வடை'),
    ('aamai vada', 'ஆமை வடை'),
    ('thavalai vada', 'தவளை வடை'),
    ('onion vada', 'வெங்காய வடை'),
    ('masal vada', 'மசாலா வடை'),
    ('masala vada', 'மசாலா வடை'),
    ('curd vada', 'தயிர் வடை'),
    ('keerai vada', 'கீரை வடை'),
    -- Payasam Varieties
    ('payasam', 'பாயசம்'),
    ('manorama payasam', 'மனோரமா பாயசம்'),
    ('semiya payasam', 'சேமியா பாயசம்'),
    ('aval payasam', 'அவல் பாயசம்'),
    ('sago payasam', 'ஜவ்வரிசி பாயசம்'),
    ('javvarisi payasam', 'ஜவ்வரிசி பாயசம்'),
    ('semiya sago payasam', 'சேமியா ஜவ்வரிசி பாயசம்'),
    ('elaneer payasam', 'இளநீர் பாயசம்'),
    ('betel leaf payasam', 'வெற்றிலை பாயசம்'),
    ('moong dal payasam', 'பாசிப்பருப்பு பாயசம்'),
    ('paruppu payasam', 'பருப்பு பாயசம்'),
    ('paal payasam', 'பால் பாயசம்'),
    ('ada pradhaman', 'அடை பிரதமன்'),
    ('badam kheer', 'பாதாம் கீர்'),
    -- Indian Breads
    ('chapathi', 'சப்பாத்தி'),
    ('chapati', 'சப்பாத்தி'),
    ('parotta', 'பரோட்டா'),
    ('aloo parotta', 'உருளைக்கிழங்கு பரோட்டா'),
    ('paneer parotta', 'பனீர் பரோட்டா'),
    ('phulka roti', 'புல்கா ரொட்டி'),
    ('phulka', 'புல்கா'),
    ('rumali roti', 'ரூமாலி ரொட்டி'),
    ('butter naan', 'பட்டர் நான்'),
    ('naan', 'நான்'),
    ('garlic naan', 'பூண்டு நான்'),
    ('kulcha', 'குல்ச்சா'),
    ('roti', 'ரொட்டி'),
    -- Gravy Varieties
    ('chana masala', 'கொண்டைக்கடலை மசாலா'),
    ('channa masala', 'கொண்டைக்கடலை மசாலா'),
    ('paneer butter masala', 'பனீர் பட்டர் மசாலா'),
    ('kadai paneer', 'கடாய் பனீர்'),
    ('gobi masala', 'காலிஃபிளவர் மசாலா'),
    ('mushroom masala', 'காளான் மசாலா'),
    ('dal makhani', 'தால் மக்கனி'),
    ('dal tadka', 'பருப்பு தட்கா'),
    ('dal fry', 'பருப்பு வறுவல்'),
    ('mixed vegetable gravy', 'கலவை காய்கறி கிரேவி'),
    ('vegetable kurma', 'காய்கறி குருமா'),
    ('kurma', 'குருமா'),
    -- Halwa
    ('halwa', 'அல்வா'),
    ('fruit halwa', 'பழ அல்வா'),
    ('badam halwa', 'பாதாம் அல்வா'),
    ('cashew halwa', 'முந்திரி அல்வா'),
    ('tirunelveli halwa', 'திருநெல்வேலி அல்வா'),
    ('tender coconut halwa', 'இளநீர் அல்வா'),
    ('karupatti halwa', 'கருப்பட்டி அல்வா'),
    ('asoka halwa', 'அசோகா அல்வா'),
    ('kasi halwa', 'காசி அல்வா'),
    ('wheat halwa', 'கோதுமை அல்வா'),
    ('carrot halwa', 'கேரட் அல்வா'),
    ('bread halwa', 'பிரெட் அல்வா'),
    ('pineapple halwa', 'அன்னாசி அல்வா'),
    -- Sweets
    ('motichoor laddu', 'மோதிச்சூர் லட்டு'),
    ('tirupati laddu', 'திருப்பதி லட்டு'),
    ('boondi laddu', 'பூந்தி லட்டு'),
    ('laddu', 'லட்டு'),
    ('rasgulla', 'ரசகுல்லா'),
    ('sponge rasgulla', 'ஸ்பாஞ்ச் ரசகுல்லா'),
    ('jangiri', 'ஜாங்கிரி'),
    ('mini jangiri', 'மினி ஜாங்கிரி'),
    ('kova jangiri', 'கோவா ஜாங்கிரி'),
    ('jalebi', 'ஜிலேபி'),
    ('jilebi', 'ஜிலேபி'),
    ('mysore pak', 'மைசூர் பாகு'),
    ('ghee mysore pak', 'நெய் மைசூர் பாகு'),
    ('gulab jamun', 'குலாப் ஜாமுன்'),
    ('kala jamun', 'காலா ஜாமுன்'),
    ('arcot jamun', 'ஆற்காடு ஜாமுன்'),
    ('malpua', 'மால்புவா'),
    ('kaju peda', 'முந்திரி பேடா'),
    ('malai rasbhari', 'மலாய் ரஸ்பரி'),
    ('agra paan', 'ஆக்ரா பான்'),
    ('mango roll', 'மாம்பழ ரோல்'),
    ('pineapple roll', 'அன்னாசி ரோல்'),
    ('badam roll', 'பாதாம் ரோல்'),
    ('pista roll', 'பிஸ்தா ரோல்'),
    ('anarkali', 'அனார்கலி'),
    ('litchi sweet', 'லிச்சி இனிப்பு'),
    ('basundi', 'பாசுந்தி'),
    ('chocolate mysore pak', 'சாக்லேட் மைசூர் பாகு'),
    ('horlicks mysore pak', 'ஹார்லிக்ஸ் மைசூர் பாகு'),
    ('malai sandwich', 'மலாய் சாண்ட்விச்'),
    ('pineapple pudding', 'அன்னாசி புட்டிங்'),
    ('ghee laddu', 'நெய் லட்டு'),
    ('badam cassata', 'பாதாம் கசாட்டா'),
    ('malai cream roll', 'மலாய் கிரீம் ரோல்'),
    ('cashew roll', 'முந்திரி ரோல்'),
    ('kaju katli', 'காஜு கத்லி'),
    ('badam katli', 'பாதாம் கத்லி'),
    ('ajmeri cake', 'அஜ்மீரி கேக்'),
    ('sweet pongal', 'சர்க்கரை பொங்கல்'),
    ('kalkandu rice', 'கல்கண்டு சாதம்'),
    ('rava kesari', 'ரவை கேசரி'),
    ('kesari', 'கேசரி'),
    ('badusha', 'பாதுஷா'),
    -- Tiffin
    ('idli & sambar', 'இட்லி & சாம்பார்'),
    ('idli', 'இட்லி'),
    ('elaneer idli', 'இளநீர் இட்லி'),
    ('mini idli', 'மினி இட்லி'),
    ('kanchipuram idli', 'காஞ்சிபுரம் இட்லி'),
    ('thattu idli', 'தட்டு இட்லி'),
    ('khushboo idli', 'குஷ்பூ இட்லி'),
    ('heartin idli', 'ஹார்ட்டின் இட்லி'),
    ('ghee podi dosa', 'நெய் பொடி தோசை'),
    ('onion uthappam', 'வெங்காய ஊத்தப்பம்'),
    ('onion dosa', 'வெங்காய தோசை'),
    ('rava dosa', 'ரவை தோசை'),
    ('set dosa', 'செட் தோசை'),
    ('masal dosa', 'மசாலா தோசை'),
    ('masala dosa', 'மசாலா தோசை'),
    ('podi dosa', 'பொடி தோசை'),
    ('ragi dosa', 'கேழ்வரகு தோசை'),
    ('wheat dosa', 'கோதுமை தோசை'),
    ('millet dosa varieties', 'சிறுதானிய தோசை வகைகள்'),
    ('pesarattu', 'பாசிப்பயறு தோசை'),
    ('ghee dosa', 'நெய் தோசை'),
    ('dosa', 'தோசை'),
    ('appam', 'ஆப்பம்'),
    ('pongal', 'வெண் பொங்கல்'),
    ('ven pongal', 'வெண் பொங்கல்'),
    ('rava pongal', 'ரவா பொங்கல்'),
    ('thinai pongal', 'தினை பொங்கல்'),
    ('pongal vada', 'பொங்கல் வடை'),
    ('poori masala', 'பூரி மசாலா'),
    ('poori', 'பூரி'),
    ('chole bhature', 'சோலே பட்டூரே'),
    ('mini chole bhature', 'மினி சோலே பட்டூரே'),
    ('beetroot poori', 'பீட்ரூட் பூரி'),
    ('pudina poori', 'புதினா பூரி'),
    ('upma', 'உப்புமா'),
    ('rava upma', 'ரவை உப்புமா'),
    ('uthappam', 'ஊத்தப்பம்'),
    ('idiyappam', 'இடியாப்பம்'),
    -- Accompaniments
    ('tiffin sambar', 'டிஃபின் சாம்பார்'),
    ('gothsu', 'கொத்சு'),
    ('potato masala', 'உருளைக்கிழங்கு மசாலா'),
    ('veg kurma', 'காய்கறி குருமா'),
    ('pakoda kurma', 'பக்கோடா குருமா'),
    ('tomato thokku', 'தக்காளி தொக்கு'),
    ('coconut chutney', 'தேங்காய் சட்னி'),
    ('kara chutney', 'கார சட்னி'),
    ('pudina chutney', 'புதினா சட்னி'),
    ('mint chutney', 'புதினா சட்னி'),
    ('tomato chutney', 'தக்காளி சட்னி'),
    ('onion chutney', 'வெங்காய சட்னி'),
    ('peanut chutney', 'வேர்க்கடலை சட்னி'),
    ('vadacurry', 'வடகறி'),
    ('idli podi', 'இட்லி பொடி'),
    -- Special Counters
    ('cotton candy', 'பஞ்சு மிட்டாய்'),
    ('popcorn', 'பாப்கார்ன்'),
    ('fruit salad', 'பழக் கலவை'),
    ('ice varieties', 'ஐஸ் வகைகள்'),
    ('ice cream varieties', 'ஐஸ்கிரீம் வகைகள்'),
    ('live dosa counter', 'நேரடி தோசை கவுண்டர்'),
    ('chaat counter', 'சாட் கவுண்டர்'),
    ('pasta counter', 'பாஸ்தா கவுண்டர்'),
    ('ice cream counter', 'ஐஸ்கிரீம் கவுண்டர்'),
    ('juice counter', 'பழச்சாறு கவுண்டர்')
)
UPDATE public.dishes d
SET tamil_name = dt.ta_name
FROM dish_translations dt
WHERE LOWER(TRIM(d.name)) = dt.en_key
  AND (
    d.tamil_name IS NULL
    OR TRIM(d.tamil_name) = ''
    OR d.tamil_name !~ '[ஂ-௺]'
    OR LOWER(TRIM(d.tamil_name)) = LOWER(TRIM(d.name))
  );

-- ==============================================================================
-- SECTION 6: PAYMENT RECALCULATION, TRIGGERS & ATOMIC PAYMENT RPCS
-- ==============================================================================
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

-- Reconcile orders that already have rows in `public.payments` without touching
-- legacy orders that only hold historical `advance_amount`.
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
    RAISE NOTICE 'Legacy payment audit: % order(s) have advance_amount > 0 without rows in public.payments; preserved untouched.', v_legacy_count;
  END IF;
END $$;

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

REVOKE ALL ON FUNCTION public.record_order_payment(UUID, NUMERIC, TEXT, TIMESTAMPTZ, TEXT, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.update_order_payment(UUID, NUMERIC, TEXT, TIMESTAMPTZ, TEXT, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.delete_order_payment(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_order_payment(UUID, NUMERIC, TEXT, TIMESTAMPTZ, TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.update_order_payment(UUID, NUMERIC, TEXT, TIMESTAMPTZ, TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.delete_order_payment(UUID) TO authenticated;

-- ==============================================================================
-- SECTION 7: CUSTOMER RESOLUTION, MANUAL ORDER, PUBLIC ORDER & ENQUIRY RPCS
-- ==============================================================================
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

  IF LENGTH(v_norm_phone) > 0 THEN
    PERFORM pg_advisory_xact_lock(hashtext('customer_phone:' || v_norm_phone));
  END IF;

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

-- Strictly internal helper called by SECURITY DEFINER RPCs only
REVOKE ALL ON FUNCTION public.resolve_or_create_customer(UUID, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;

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

  FOR v_item IN SELECT * FROM jsonb_array_elements(v_items)
  LOOP
    IF COALESCE(v_item->>'quantity', '') <> '' THEN
      v_quantity := (v_item->>'quantity')::NUMERIC;
      IF v_quantity <= 0 THEN
        RAISE EXCEPTION 'Quantity for "%" must be greater than 0.', COALESCE(v_item->>'dish_name', 'dish');
      END IF;
    END IF;
  END LOOP;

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

  SELECT * INTO v_cust_rec
  FROM public.resolve_or_create_customer(
    v_req_cust_uuid,
    v_customer_name,
    v_phone,
    v_alt_phone,
    v_combined_address,
    v_preferred_lang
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

REVOKE ALL ON FUNCTION public.submit_order(JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.submit_order(JSONB) TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.submit_customer_enquiry(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_name TEXT;
  v_phone TEXT;
  v_email TEXT;
  v_message TEXT;
  v_event_type TEXT;
  v_event_date TEXT;
  v_guest_count TEXT;
  v_final_msg TEXT;
  v_id UUID;
  v_recent_count INTEGER;
BEGIN
  v_name := TRIM(COALESCE(payload->>'customer_name', payload->>'name', payload->>'customerName', ''));
  v_phone := public.normalize_indian_mobile(COALESCE(payload->>'phone', payload->>'mobile', ''));
  v_email := NULLIF(TRIM(COALESCE(payload->>'email', '')), '');
  v_message := TRIM(COALESCE(payload->>'message', ''));
  v_event_type := NULLIF(TRIM(COALESCE(payload->>'event_type', payload->>'eventType', '')), '');
  v_event_date := NULLIF(TRIM(COALESCE(payload->>'event_date', payload->>'eventDate', '')), '');
  v_guest_count := NULLIF(TRIM(COALESCE(payload->>'guest_count', payload->>'guestCount', '')), '');

  IF LENGTH(v_name) < 2 THEN
    RAISE EXCEPTION 'Name must be at least 2 characters.';
  END IF;
  IF LENGTH(v_phone) < 10 THEN
    RAISE EXCEPTION 'A valid 10-digit mobile number is required.';
  END IF;
  IF LENGTH(v_message) < 3 THEN
    RAISE EXCEPTION 'Message must be at least 3 characters.';
  END IF;

  SELECT COUNT(*)
  INTO v_recent_count
  FROM public.customer_messages
  WHERE public.normalize_indian_mobile(phone) = v_phone
    AND created_at > (NOW() - INTERVAL '5 minutes');

  IF v_recent_count >= 5 THEN
    RAISE EXCEPTION 'Too many enquiry submissions. Please wait a few minutes.';
  END IF;

  v_final_msg := v_message;
  IF v_event_type IS NOT NULL OR v_event_date IS NOT NULL OR v_guest_count IS NOT NULL THEN
    v_final_msg := format('[%s | %s | %s Guests] %s',
      COALESCE(v_event_type, 'Event'),
      COALESCE(v_event_date, 'Date TBD'),
      COALESCE(v_guest_count, '0'),
      v_message
    );
  END IF;

  v_id := gen_random_uuid();
  INSERT INTO public.customer_messages (
    id,
    customer_name,
    phone,
    email,
    message,
    status,
    created_at
  ) VALUES (
    v_id,
    v_name,
    v_phone,
    v_email,
    v_final_msg,
    'New',
    NOW()
  );

  RETURN jsonb_build_object(
    'success', true,
    'message_id', v_id,
    'status', 'Received'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.submit_customer_enquiry(JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.submit_customer_enquiry(JSONB) TO anon, authenticated;

-- ==============================================================================
-- SECTION 8: ORDER, INVOICE & CUSTOMER LIFECYCLE / DELETION / ARCHIVAL RPCS
-- ==============================================================================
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

  v_can_hard_delete := (
    v_payment_count = 0
    AND v_advance_amount <= 0
    AND v_active_invoice_count = 0
  );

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

  IF COALESCE(p_confirm_test_cleanup, FALSE)
     AND COALESCE(v_order.is_test_order, FALSE) = FALSE
     AND COALESCE(v_order.order_status, 'Pending') = 'Completed' THEN
    RAISE EXCEPTION
      'GENUINE_COMPLETED_ORDER_PROTECTED: Completed order % cannot be deleted directly. Archive or cancel it to protect accounting records.',
      COALESCE(v_order.order_number, p_order_id::TEXT)
      USING ERRCODE = 'P0001';
  END IF;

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

-- Invoice lifecycle RPCs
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

-- Customer lifecycle RPCs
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

-- ==============================================================================
-- SECTION 9: UNIFIED ROW LEVEL SECURITY (RLS) & LEAST-PRIVILEGE GRANTS
-- ==============================================================================
-- 9A. Enable RLS on EVERY base table in `public` & purge legacy permissive policies
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN (
    SELECT tablename
    FROM pg_tables
    WHERE schemaname = 'public'
  ) LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', r.tablename);
  END LOOP;

  FOR r IN (
    SELECT tablename, policyname
    FROM pg_policies
    WHERE schemaname = 'public'
  ) LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I;', r.policyname, r.tablename);
  END LOOP;
END $$;

-- 9B. Admin users (self-check or admin view; admin-managed only)
CREATE POLICY "admin_users_select_own"
ON public.admin_users FOR SELECT
TO authenticated
USING (id = auth.uid() OR public.is_admin());

CREATE POLICY "admin_users_admin_manage"
ON public.admin_users FOR ALL
TO authenticated
USING (public.is_admin())
WITH CHECK (public.is_admin());

-- 9C. Public Food Menu Catalog (`categories`, `dishes`, optional customizer/overrides)
CREATE POLICY "categories_public_select"
ON public.categories FOR SELECT
TO public
USING (COALESCE(is_active, true) = true);

CREATE POLICY "categories_admin_all"
ON public.categories FOR ALL
TO authenticated
USING (public.is_admin())
WITH CHECK (public.is_admin());

-- Verified `public.dishes` uses `is_available` (NO `is_active` column)
CREATE POLICY "dishes_public_select"
ON public.dishes FOR SELECT
TO public
USING (COALESCE(is_available, true) = true);

CREATE POLICY "dishes_admin_all"
ON public.dishes FOR ALL
TO authenticated
USING (public.is_admin())
WITH CHECK (public.is_admin());

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'meal_customization_configs') THEN
    EXECUTE 'CREATE POLICY "customization_public_select" ON public.meal_customization_configs FOR SELECT TO public USING (COALESCE(is_enabled, true) = true);';
    EXECUTE 'CREATE POLICY "customization_admin_all" ON public.meal_customization_configs FOR ALL TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'dish_overrides') THEN
    EXECUTE 'CREATE POLICY "dish_overrides_public_select" ON public.dish_overrides FOR SELECT TO public USING (COALESCE(is_active, true) = true);';
    EXECUTE 'CREATE POLICY "dish_overrides_admin_all" ON public.dish_overrides FOR ALL TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());';
  END IF;
END $$;

-- 9D. Site Settings (safe public keys ONLY — internal/financial/archive keys remain admin-only)
CREATE POLICY "site_settings_public_select"
ON public.site_settings FOR SELECT
TO public
USING (
  setting_key IN (
    'business_name',
    'business_phone',
    'general',
    'site_config',
    'whatsapp_number',
    'kanchi_banana_leaf_config',
    'kanchi_schema_capabilities'
  )
);

CREATE POLICY "site_settings_admin_all"
ON public.site_settings FOR ALL
TO authenticated
USING (public.is_admin())
WITH CHECK (public.is_admin());

-- 9E. Customers, Orders, Order Items & Messages
-- Strict PII protection: public visitors CANNOT SELECT/UPDATE/DELETE; validated INSERT allowed
CREATE POLICY "customers_public_insert"
ON public.customers FOR INSERT
TO anon, authenticated
WITH CHECK (
  LENGTH(BTRIM(COALESCE(name, ''))) >= 2
  AND LENGTH(REGEXP_REPLACE(COALESCE(phone, ''), '\D', '', 'g')) >= 10
  AND COALESCE(is_archived, FALSE) = FALSE
);

CREATE POLICY "customers_admin_all"
ON public.customers FOR ALL
TO authenticated
USING (public.is_admin())
WITH CHECK (public.is_admin());

CREATE POLICY "orders_public_insert"
ON public.orders FOR INSERT
TO anon, authenticated
WITH CHECK (
  COALESCE(order_status, 'Pending') = 'Pending'
  AND COALESCE(payment_status, 'Unpaid') = 'Unpaid'
  AND COALESCE(advance_amount, 0) = 0
  AND COALESCE(total_amount, 0) >= 0
  AND COALESCE(is_archived, FALSE) = FALSE
);

CREATE POLICY "orders_admin_all"
ON public.orders FOR ALL
TO authenticated
USING (public.is_admin())
WITH CHECK (public.is_admin());

CREATE POLICY "order_items_public_insert"
ON public.order_items FOR INSERT
TO anon, authenticated
WITH CHECK (
  order_id IS NOT NULL
  AND LENGTH(BTRIM(COALESCE(dish_name, ''))) >= 1
);

CREATE POLICY "order_items_admin_all"
ON public.order_items FOR ALL
TO authenticated
USING (public.is_admin())
WITH CHECK (public.is_admin());

CREATE POLICY "messages_public_insert"
ON public.customer_messages FOR INSERT
TO anon, authenticated
WITH CHECK (
  LENGTH(BTRIM(COALESCE(customer_name, ''))) >= 2
  AND LENGTH(REGEXP_REPLACE(COALESCE(phone, ''), '\D', '', 'g')) >= 10
  AND COALESCE(status, 'New') = 'New'
);

CREATE POLICY "messages_admin_all"
ON public.customer_messages FOR ALL
TO authenticated
USING (public.is_admin())
WITH CHECK (public.is_admin());

-- 9F. Private Financial, CRM & Operational Tables (Authenticated Admins ONLY)
DO $$
DECLARE
  t TEXT;
  priv_tables TEXT[] := ARRAY[
    'payments',
    'invoices',
    'customer_leads',
    'lead_activities',
    'inventory_items',
    'purchase_documents',
    'purchase_items',
    'rental_document_items',
    'rental_documents',
    'rental_items',
    'business_expenses',
    'kitchen_sheets',
    'campaigns'
  ];
BEGIN
  FOREACH t IN ARRAY priv_tables LOOP
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = t) THEN
      EXECUTE format(
        'CREATE POLICY %I ON public.%I FOR ALL TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());',
        t || '_admin_all',
        t
      );
    END IF;
  END LOOP;
END $$;

-- 9G. Least-Privilege Grants
REVOKE ALL ON TABLE public.admin_users FROM anon;
REVOKE ALL ON TABLE public.payments FROM anon;
REVOKE ALL ON TABLE public.invoices FROM anon;
REVOKE ALL ON TABLE public.customer_leads FROM anon;
REVOKE ALL ON TABLE public.lead_activities FROM anon;
REVOKE ALL ON TABLE public.inventory_items FROM anon;
REVOKE ALL ON TABLE public.purchase_documents FROM anon;
REVOKE ALL ON TABLE public.purchase_items FROM anon;
REVOKE ALL ON TABLE public.rental_document_items FROM anon;
REVOKE ALL ON TABLE public.rental_documents FROM anon;
REVOKE ALL ON TABLE public.rental_items FROM anon;
REVOKE ALL ON TABLE public.business_expenses FROM anon;

REVOKE SELECT, UPDATE, DELETE ON TABLE public.customers FROM anon;
REVOKE SELECT, UPDATE, DELETE ON TABLE public.orders FROM anon;
REVOKE SELECT, UPDATE, DELETE ON TABLE public.order_items FROM anon;
REVOKE SELECT, UPDATE, DELETE ON TABLE public.customer_messages FROM anon;
REVOKE INSERT, UPDATE, DELETE ON TABLE public.site_settings FROM anon;
REVOKE INSERT, UPDATE, DELETE ON TABLE public.categories FROM anon;
REVOKE INSERT, UPDATE, DELETE ON TABLE public.dishes FROM anon;

GRANT SELECT ON TABLE public.dishes, public.categories, public.site_settings TO anon, authenticated;
GRANT INSERT ON TABLE public.orders, public.order_items, public.customers, public.customer_messages TO anon, authenticated;

GRANT ALL ON ALL TABLES IN SCHEMA public TO authenticated;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;

-- ==============================================================================
-- SECTION 10: SUPABASE STORAGE BUCKETS & OBJECT POLICIES (SEPARATE GUARDED BLOCK)
-- ==============================================================================
-- Runs outside Transaction 1 so `storage.objects` ownership restrictions in
-- Supabase SQL Editor (or absence of `storage` schema in isolated PostgreSQL)
-- cannot abort or roll back Sections 1–9.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'storage' AND table_name = 'buckets'
  ) THEN
    INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
    VALUES
      ('dish-images', 'dish-images', true, 52428800, ARRAY['image/jpeg', 'image/png', 'image/webp', 'image/svg+xml']),
      ('category-images', 'category-images', true, 52428800, ARRAY['image/jpeg', 'image/png', 'image/webp', 'image/svg+xml']),
      ('documents', 'documents', false, 52428800, NULL)
    ON CONFLICT (id) DO UPDATE SET
      public = EXCLUDED.public,
      file_size_limit = EXCLUDED.file_size_limit;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'storage' AND table_name = 'objects'
  ) THEN
    EXECUTE 'ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;';
    EXECUTE 'DROP POLICY IF EXISTS "Public Select Objects" ON storage.objects;';
    EXECUTE 'DROP POLICY IF EXISTS "Public Insert Objects" ON storage.objects;';
    EXECUTE 'DROP POLICY IF EXISTS "Public Update Objects" ON storage.objects;';
    EXECUTE 'DROP POLICY IF EXISTS "Public Delete Objects" ON storage.objects;';
    EXECUTE 'DROP POLICY IF EXISTS "Public Storage Access" ON storage.objects;';
    EXECUTE 'DROP POLICY IF EXISTS "storage_public_read_images" ON storage.objects;';
    EXECUTE 'DROP POLICY IF EXISTS "storage_admin_write_images" ON storage.objects;';
    EXECUTE 'DROP POLICY IF EXISTS "storage_admin_manage_documents" ON storage.objects;';

    EXECUTE '
      CREATE POLICY "storage_public_read_images"
      ON storage.objects FOR SELECT
      TO public
      USING (bucket_id IN (''dish-images'', ''category-images''));
    ';
    EXECUTE '
      CREATE POLICY "storage_admin_write_images"
      ON storage.objects FOR ALL
      TO authenticated
      USING (bucket_id IN (''dish-images'', ''category-images'') AND public.is_admin())
      WITH CHECK (bucket_id IN (''dish-images'', ''category-images'') AND public.is_admin());
    ';
    EXECUTE '
      CREATE POLICY "storage_admin_manage_documents"
      ON storage.objects FOR ALL
      TO authenticated
      USING (bucket_id = ''documents'' AND public.is_admin())
      WITH CHECK (bucket_id = ''documents'' AND public.is_admin());
    ';
  END IF;
EXCEPTION
  WHEN insufficient_privilege THEN
    RAISE NOTICE 'Storage policy notice: skipped altering storage.objects due to role ownership (%). Review/configure storage policies in Supabase Dashboard -> Storage -> Policies if needed.', SQLERRM;
  WHEN OTHERS THEN
    RAISE NOTICE 'Storage setup notice: %', SQLERRM;
END $$;

-- ==============================================================================
-- SECTION 11: READ-ONLY POST-MIGRATION AUDIT & VERIFICATION SUITE
-- ==============================================================================
-- 11.1 RLS status across all public tables (Expected: EVERY row shows rls_enabled = true)
SELECT
  t.tablename AS table_name,
  c.relrowsecurity AS rls_enabled,
  (SELECT COUNT(*) FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = t.tablename) AS policy_count
FROM pg_tables t
JOIN pg_class c ON c.relname = t.tablename
JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = t.schemaname
WHERE t.schemaname = 'public'
ORDER BY c.relrowsecurity ASC, t.tablename ASC;

-- 11.2 Authorized Admin Users & Schema Capability Marker
SELECT a.id, a.name, u.email, a.created_at
FROM public.admin_users a
LEFT JOIN auth.users u ON u.id = a.id
ORDER BY a.created_at ASC;

SELECT setting_key, setting_value, updated_at
FROM public.site_settings
WHERE setting_key IN ('kanchi_schema_capabilities', 'kanchi_banana_leaf_config');

-- 11.3 Extended Columns & All 23 Required Functions/RPCs
SELECT table_name, column_name, data_type
FROM information_schema.columns
WHERE table_schema = 'public'
  AND (
    (table_name = 'customers' AND column_name IN ('customer_code', 'preferred_language', 'marketing_consent', 'is_archived'))
    OR (table_name = 'orders' AND column_name IN ('catering_location', 'event_address', 'event_type', 'is_archived', 'cancelled_at', 'is_test_order'))
    OR (table_name = 'invoices' AND column_name IN ('status', 'is_archived', 'is_test_invoice', 'revision_number'))
    OR (table_name = 'business_expenses' AND column_name IN ('id', 'expense_date', 'category', 'amount'))
  )
ORDER BY table_name, column_name;

SELECT p.proname AS rpc_name
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN (
    'is_admin',
    'normalize_indian_mobile',
    'recalculate_order_payment_summary',
    'record_order_payment',
    'update_order_payment',
    'delete_order_payment',
    'resolve_or_create_customer',
    'create_manual_order',
    'submit_order',
    'submit_customer_enquiry',
    'inspect_order_deletion_safety',
    'cancel_order_safely',
    'archive_order_safely',
    'restore_order_safely',
    'delete_order_safely',
    'archive_invoice_safely',
    'restore_invoice_safely',
    'void_invoice_safely',
    'delete_invoice_safely',
    'inspect_customer_dependencies',
    'archive_customer_safely',
    'restore_customer_safely',
    'delete_customer_safely'
  )
ORDER BY p.proname;

-- 11.4 Translation Coverage Audit (categories & dishes)
SELECT
  'categories' AS source_table,
  COUNT(*) AS total_rows,
  COUNT(*) FILTER (WHERE tamil_name IS NOT NULL AND TRIM(tamil_name) <> '' AND tamil_name ~ '[ஂ-௺]') AS translated_rows,
  COUNT(*) FILTER (WHERE tamil_name IS NULL OR TRIM(tamil_name) = '' OR tamil_name !~ '[ஂ-௺]') AS missing_or_non_tamil
FROM public.categories
UNION ALL
SELECT
  'dishes' AS source_table,
  COUNT(*) AS total_rows,
  COUNT(*) FILTER (WHERE tamil_name IS NOT NULL AND TRIM(tamil_name) <> '' AND tamil_name ~ '[ஂ-௺]') AS translated_rows,
  COUNT(*) FILTER (WHERE tamil_name IS NULL OR TRIM(tamil_name) = '' OR tamil_name !~ '[ஂ-௺]') AS missing_or_non_tamil
FROM public.dishes;

-- 11.5 Financial Integrity, Unlinked Orders, Duplicates & Foreign Key Delete Rules
SELECT
  o.id,
  o.order_number,
  o.customer_name,
  o.total_amount,
  o.advance_amount AS stored_paid_or_advance,
  COALESCE(SUM(p.amount), 0) AS actual_payments_sum,
  o.balance_amount AS stored_balance,
  o.payment_status,
  COUNT(p.id) AS payment_tx_count
FROM public.orders o
LEFT JOIN public.payments p ON p.order_id = o.id
GROUP BY o.id, o.order_number, o.customer_name, o.total_amount, o.advance_amount, o.balance_amount, o.payment_status
HAVING ROUND(COALESCE(o.advance_amount, 0), 2) <> ROUND(COALESCE(SUM(p.amount), 0), 2)
ORDER BY o.created_at DESC;

SELECT COUNT(*) AS unlinked_orders_count
FROM public.orders
WHERE customer_id IS NULL;

SELECT invoice_number, COUNT(*) AS dup_count
FROM public.invoices
GROUP BY invoice_number
HAVING COUNT(*) > 1;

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
