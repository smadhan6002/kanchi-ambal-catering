-- ==============================================================================
-- KANCHI AMBAL CATERING — PRODUCTION ROW LEVEL SECURITY (RLS) & RBAC HARDENING
-- File: supabase_security_fix.sql
-- Production URL: https://kanchiambalcatering01.vercel.app/
--
-- EXECUTION ORDER: Run AFTER supabase_schema_fix.sql & supabase_food_translation_fix.sql (Step 3 of 4).
--
-- SECURITY MODEL:
--   1. Enables RLS on ALL 18 existing public tables (+ business_expenses created in Step 1).
--   2. Strictly uses verified column names (e.g., dishes uses `is_available`, NOT `is_active`;
--      orders uses `order_status`, `phone`, `delivery_date`, `advance_amount`, `payment_status`).
--   3. Preserves existing `public.admin_users` records WITHOUT auto-promoting all future
--      non-admin `auth.users`. Removes insecure public read on `admin_users`.
--   4. Public visitors (`anon`) can read ONLY published catalog (`categories`, `dishes`)
--      and explicit public `site_settings` keys (contact/config/schema capabilities).
--   5. Public visitors CANNOT read, update, or delete customers, orders, order_items,
--      payments, invoices, leads, messages, inventory, rentals, or expenses.
--   6. Public visitors can submit validated orders/enquiries safely via SECURITY DEFINER RPCs
--      (`submit_order`, `submit_customer_enquiry`) or restricted Pending/New INSERT rules.
--
-- ROLLBACK:
--   - Policies are dropped and recreated atomically inside this transaction.
--   - Never disable RLS in production (`DISABLE ROW LEVEL SECURITY`); to adjust an
--     individual policy, DROP POLICY and CREATE POLICY cleanly.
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

-- NOTE: Existing rows in `public.admin_users` are preserved untouched.
-- To manually authorize a specific registered Supabase Auth admin user by email:
--   INSERT INTO public.admin_users (id, name)
--   SELECT id, COALESCE(raw_user_meta_data->>'full_name', email, 'Admin Owner')
--   FROM auth.users WHERE LOWER(email) = LOWER('your-admin@email.com')
--   ON CONFLICT (id) DO NOTHING;

-- ------------------------------------------------------------------------------
-- SECTION 2: ENABLE RLS ON ALL PUBLIC TABLES & PURGE LEGACY PERMISSIVE POLICIES
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN (
    SELECT schemaname, tablename
    FROM pg_tables
    WHERE schemaname = 'public'
  ) LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', r.tablename);
  END LOOP;

  FOR r IN (
    SELECT schemaname, tablename, policyname
    FROM pg_policies
    WHERE schemaname = 'public'
  ) LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I;', r.policyname, r.tablename);
  END LOOP;
END $$;

-- ------------------------------------------------------------------------------
-- SECTION 3: ADMIN_USERS POLICIES (SELF-CHECK ONLY; ADMIN-MANAGED)
-- ------------------------------------------------------------------------------
CREATE POLICY "admin_users_select_own"
ON public.admin_users FOR SELECT
TO authenticated
USING (id = auth.uid() OR public.is_admin());

CREATE POLICY "admin_users_admin_manage"
ON public.admin_users FOR ALL
TO authenticated
USING (public.is_admin())
WITH CHECK (public.is_admin());

-- ------------------------------------------------------------------------------
-- SECTION 4: PUBLIC FOOD MENU CATALOG (`categories`, `dishes`)
-- ------------------------------------------------------------------------------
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

-- ------------------------------------------------------------------------------
-- SECTION 5: SITE SETTINGS (PUBLIC SAFE KEYS ONLY — NEVER ADMIN/EXPENSE KEYS)
-- ------------------------------------------------------------------------------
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

-- ------------------------------------------------------------------------------
-- SECTION 6: CUSTOMERS, ORDERS, ORDER ITEMS & MESSAGES
-- ------------------------------------------------------------------------------
-- 1. Customers: NO public SELECT/UPDATE/DELETE (prevents customer PII scraping & tampering)
CREATE POLICY "customers_public_insert"
ON public.customers FOR INSERT
TO public
WITH CHECK (
  LENGTH(TRIM(COALESCE(name, ''))) >= 2
  AND LENGTH(REGEXP_REPLACE(COALESCE(mobile, ''), '\D', '', 'g')) >= 10
);

CREATE POLICY "customers_admin_all"
ON public.customers FOR ALL
TO authenticated
USING (public.is_admin())
WITH CHECK (public.is_admin());

-- 2. Orders: Public CANNOT read, update, or delete; Public direct INSERT locked to Pending/Unpaid
CREATE POLICY "orders_public_insert"
ON public.orders FOR INSERT
TO public
WITH CHECK (
  COALESCE(order_status, 'Pending') = 'Pending'
  AND COALESCE(payment_status, 'Unpaid') = 'Unpaid'
  AND COALESCE(advance_amount, 0) = 0
  AND COALESCE(total_amount, 0) >= 0
);

CREATE POLICY "orders_admin_all"
ON public.orders FOR ALL
TO authenticated
USING (public.is_admin())
WITH CHECK (public.is_admin());

-- 3. Order Items: Public CANNOT read/update/delete; Public direct INSERT requires valid order_id & dish_name
CREATE POLICY "order_items_public_insert"
ON public.order_items FOR INSERT
TO public
WITH CHECK (
  order_id IS NOT NULL
  AND LENGTH(TRIM(COALESCE(dish_name, ''))) >= 1
);

CREATE POLICY "order_items_admin_all"
ON public.order_items FOR ALL
TO authenticated
USING (public.is_admin())
WITH CHECK (public.is_admin());

-- 4. Customer Messages: Public CANNOT read/update/delete; Public INSERT locked to 'New'
CREATE POLICY "messages_public_insert"
ON public.customer_messages FOR INSERT
TO public
WITH CHECK (
  LENGTH(TRIM(COALESCE(customer_name, ''))) >= 2
  AND LENGTH(REGEXP_REPLACE(COALESCE(phone, ''), '\D', '', 'g')) >= 10
  AND COALESCE(status, 'New') = 'New'
);

CREATE POLICY "messages_admin_all"
ON public.customer_messages FOR ALL
TO authenticated
USING (public.is_admin())
WITH CHECK (public.is_admin());

-- ------------------------------------------------------------------------------
-- SECTION 7: PRIVATE BUSINESS & FINANCIAL TABLES (AUTHORIZED ADMINS ONLY)
-- ------------------------------------------------------------------------------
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
    'business_expenses'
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

-- ------------------------------------------------------------------------------
-- SECTION 8: VALIDATED ATOMIC PUBLIC RPCs (VERIFIED COLUMNS ONLY)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.submit_order(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_customer_name TEXT;
  v_mobile TEXT;
  v_alternative_mobile TEXT;
  v_event_address TEXT;
  v_order_date DATE;
  v_guest_count INTEGER;
  v_notes TEXT;
  v_items JSONB;
  v_customer_id TEXT;
  v_order_id UUID;
  v_order_number TEXT;
  v_item JSONB;
  v_raw_dish_id TEXT;
  v_verified_dish_id UUID;
  v_dish_id_type TEXT;
  v_dish_name TEXT;
  v_quantity NUMERIC;
  v_unit TEXT;
  v_item_price NUMERIC;
  v_subtotal NUMERIC;
  v_first_qty NUMERIC;
  v_first_unit TEXT;
  v_recent_order_count INTEGER;
  v_next_counter INTEGER;
BEGIN
  v_customer_name := TRIM(COALESCE(payload->>'customer_name', payload->>'customerName', ''));
  v_mobile := REGEXP_REPLACE(COALESCE(payload->>'mobile', payload->>'phone', ''), '\D', '', 'g');
  v_alternative_mobile := REGEXP_REPLACE(COALESCE(payload->>'alternative_mobile', payload->>'alternativeMobile', ''), '\D', '', 'g');
  v_event_address := TRIM(COALESCE(payload->>'event_address', payload->>'eventAddress', ''));
  v_notes := TRIM(COALESCE(payload->>'notes', ''));
  v_guest_count := NULLIF(COALESCE(payload->>'guest_count', payload->>'guestCount', ''), '')::INTEGER;
  v_items := COALESCE(payload->'items', '[]'::jsonb);

  IF LENGTH(v_mobile) = 12 AND v_mobile LIKE '91%' THEN
    v_mobile := SUBSTRING(v_mobile FROM 3);
  ELSIF LENGTH(v_mobile) = 11 AND v_mobile LIKE '0%' THEN
    v_mobile := SUBSTRING(v_mobile FROM 2);
  END IF;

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

  -- Duplicate spam guard (same mobile + date within 60 seconds)
  SELECT COUNT(*)
  INTO v_recent_order_count
  FROM public.orders
  WHERE phone = v_mobile
    AND delivery_date = v_order_date
    AND created_at > (NOW() - INTERVAL '60 seconds');

  IF v_recent_order_count > 0 THEN
    RAISE EXCEPTION 'Duplicate order detected. Please wait a moment before re-submitting.';
  END IF;

  -- Safe server-side customer link/insert
  SELECT id::TEXT INTO v_customer_id
  FROM public.customers
  WHERE mobile = v_mobile
  LIMIT 1;

  IF v_customer_id IS NULL THEN
    SELECT COALESCE(MAX(NULLIF(REGEXP_REPLACE(id::TEXT, '\D', '', 'g'), '')::INTEGER), 0) + 1
    INTO v_next_counter
    FROM public.customers
    WHERE id::TEXT LIKE 'CUST-%';

    v_customer_id := 'CUST-' || LPAD(COALESCE(v_next_counter, 1)::TEXT, 4, '0');
    BEGIN
      INSERT INTO public.customers (id, name, mobile, alternative_mobile, preferred_language, created_at, updated_at)
      VALUES (v_customer_id, v_customer_name, v_mobile, NULLIF(v_alternative_mobile, ''), 'ta', NOW(), NOW());
    EXCEPTION WHEN OTHERS THEN
      v_customer_id := NULL;
    END;
  END IF;

  v_order_id := gen_random_uuid();
  SELECT 'ORD-' || LPAD((COALESCE(COUNT(*), 0) + 1)::TEXT, 4, '0')
  INTO v_order_number
  FROM public.orders;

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

  -- Insert using strictly verified `public.orders` columns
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
    notes,
    created_at
  ) VALUES (
    v_order_id,
    v_order_number,
    v_customer_id,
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
    NULLIF(v_notes, ''),
    NOW()
  );

  SELECT data_type INTO v_dish_id_type
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'dishes' AND column_name = 'id';

  FOR v_item IN SELECT * FROM jsonb_array_elements(v_items)
  LOOP
    v_raw_dish_id := NULLIF(TRIM(COALESCE(v_item->>'dish_id', v_item->>'dishId', '')), '');
    v_dish_name := TRIM(COALESCE(v_item->>'dish_name', v_item->>'dishName', 'Dish'));
    v_quantity := NULLIF(COALESCE(v_item->>'quantity', ''), '')::NUMERIC;
    v_unit := NULLIF(TRIM(COALESCE(v_item->>'unit', '')), '');
    v_item_price := COALESCE(NULLIF(COALESCE(v_item->>'price', ''), '')::NUMERIC, 0);
    v_subtotal := CASE WHEN v_quantity IS NOT NULL AND v_quantity > 0 AND v_item_price > 0 THEN ROUND(v_quantity * v_item_price, 2) ELSE 0 END;

    v_verified_dish_id := NULL;
    IF v_raw_dish_id IS NOT NULL AND v_dish_id_type = 'uuid' THEN
      BEGIN
        SELECT id INTO v_verified_dish_id FROM public.dishes WHERE id = v_raw_dish_id::UUID LIMIT 1;
      EXCEPTION WHEN OTHERS THEN
        v_verified_dish_id := NULL;
      END;
    END IF;

    INSERT INTO public.order_items (
      order_id,
      dish_id,
      dish_name,
      quantity,
      unit,
      price,
      subtotal
    ) VALUES (
      v_order_id,
      v_verified_dish_id,
      v_dish_name,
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
    'customer_name', v_customer_name,
    'mobile', v_mobile,
    'item_count', jsonb_array_length(v_items)
  );
END;
$$;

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
  v_phone := REGEXP_REPLACE(COALESCE(payload->>'phone', payload->>'mobile', ''), '\D', '', 'g');
  v_email := NULLIF(TRIM(COALESCE(payload->>'email', '')), '');
  v_message := TRIM(COALESCE(payload->>'message', ''));
  v_event_type := NULLIF(TRIM(COALESCE(payload->>'event_type', payload->>'eventType', '')), '');
  v_event_date := NULLIF(TRIM(COALESCE(payload->>'event_date', payload->>'eventDate', '')), '');
  v_guest_count := NULLIF(TRIM(COALESCE(payload->>'guest_count', payload->>'guestCount', '')), '');

  IF LENGTH(v_phone) = 12 AND v_phone LIKE '91%' THEN
    v_phone := SUBSTRING(v_phone FROM 3);
  ELSIF LENGTH(v_phone) = 11 AND v_phone LIKE '0%' THEN
    v_phone := SUBSTRING(v_phone FROM 2);
  END IF;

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
  WHERE phone = v_phone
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

GRANT EXECUTE ON FUNCTION public.submit_customer_enquiry(JSONB) TO anon, authenticated;

-- ------------------------------------------------------------------------------
-- SECTION 9: LEAST-PRIVILEGE GRANTS & STORAGE HARDENING
-- ------------------------------------------------------------------------------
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
REVOKE ALL ON TABLE public.admin_users FROM anon;
REVOKE ALL ON TABLE public.business_expenses FROM anon;

REVOKE SELECT, UPDATE, DELETE ON TABLE public.customers FROM anon;
REVOKE SELECT, UPDATE, DELETE ON TABLE public.orders FROM anon;
REVOKE SELECT, UPDATE, DELETE ON TABLE public.order_items FROM anon;
REVOKE SELECT, UPDATE, DELETE ON TABLE public.customer_messages FROM anon;
REVOKE INSERT, UPDATE, DELETE ON TABLE public.site_settings FROM anon;
REVOKE INSERT, UPDATE, DELETE ON TABLE public.categories FROM anon;
REVOKE INSERT, UPDATE, DELETE ON TABLE public.dishes FROM anon;

GRANT SELECT ON TABLE public.dishes TO anon, authenticated;
GRANT SELECT ON TABLE public.categories TO anon, authenticated;
GRANT SELECT ON TABLE public.site_settings TO anon, authenticated;
GRANT INSERT ON TABLE public.orders TO anon, authenticated;
GRANT INSERT ON TABLE public.order_items TO anon, authenticated;
GRANT INSERT ON TABLE public.customers TO anon, authenticated;
GRANT INSERT ON TABLE public.customer_messages TO anon, authenticated;

GRANT ALL ON ALL TABLES IN SCHEMA public TO authenticated;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO authenticated;

-- Storage buckets & RLS policies
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES
  ('dish-images', 'dish-images', true, 52428800, ARRAY['image/jpeg', 'image/png', 'image/webp', 'image/svg+xml']),
  ('category-images', 'category-images', true, 52428800, ARRAY['image/jpeg', 'image/png', 'image/webp', 'image/svg+xml']),
  ('documents', 'documents', false, 52428800, NULL)
ON CONFLICT (id) DO UPDATE SET
  public = EXCLUDED.public,
  file_size_limit = EXCLUDED.file_size_limit;

ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Public Select Objects" ON storage.objects;
DROP POLICY IF EXISTS "Public Insert Objects" ON storage.objects;
DROP POLICY IF EXISTS "Public Update Objects" ON storage.objects;
DROP POLICY IF EXISTS "Public Delete Objects" ON storage.objects;
DROP POLICY IF EXISTS "Public Storage Access" ON storage.objects;
DROP POLICY IF EXISTS "storage_public_read_images" ON storage.objects;
DROP POLICY IF EXISTS "storage_admin_write_images" ON storage.objects;
DROP POLICY IF EXISTS "storage_admin_manage_documents" ON storage.objects;

CREATE POLICY "storage_public_read_images"
ON storage.objects FOR SELECT
TO public
USING (bucket_id IN ('dish-images', 'category-images'));

CREATE POLICY "storage_admin_write_images"
ON storage.objects FOR ALL
TO authenticated
USING (bucket_id IN ('dish-images', 'category-images') AND public.is_admin())
WITH CHECK (bucket_id IN ('dish-images', 'category-images') AND public.is_admin());

CREATE POLICY "storage_admin_manage_documents"
ON storage.objects FOR ALL
TO authenticated
USING (bucket_id = 'documents' AND public.is_admin())
WITH CHECK (bucket_id = 'documents' AND public.is_admin());

COMMIT;
