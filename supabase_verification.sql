-- ==============================================================================
-- KANCHI AMBAL CATERING — READ-ONLY PRODUCTION DATABASE VERIFICATION SUITE
-- File: supabase_verification.sql
-- Production URL: https://kanchiambalcatering01.vercel.app/
--
-- EXECUTION ORDER: Run AFTER Steps 1–3 (Step 4 of 4 — strictly read-only).
-- Safe to run anytime; contains ZERO mutations.
-- ==============================================================================

-- 1. VERIFY ROW LEVEL SECURITY (RLS) STATUS ACROSS ALL PUBLIC TABLES
-- Expected: EVERY table shows rls_enabled = true (0 unshielded tables)
SELECT
  t.tablename AS table_name,
  c.relrowsecurity AS rls_enabled,
  (SELECT COUNT(*) FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = t.tablename) AS policy_count
FROM pg_tables t
JOIN pg_class c ON c.relname = t.tablename
JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = t.schemaname
WHERE t.schemaname = 'public'
ORDER BY c.relrowsecurity ASC, t.tablename ASC;

-- 2. LIST ALL ACTIVE RLS POLICIES IN PUBLIC SCHEMA
SELECT tablename, policyname, cmd, roles
FROM pg_policies
WHERE schemaname = 'public'
ORDER BY tablename, policyname;

-- 3. VERIFY CORE TABLE COLUMNS & CONSTRAINTS
SELECT table_name, column_name, data_type, is_nullable
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name IN ('orders', 'order_items', 'payments', 'invoices', 'site_settings', 'dishes', 'categories', 'business_expenses', 'admin_users')
ORDER BY table_name, ordinal_position;

SELECT
  tc.table_name,
  tc.constraint_name,
  tc.constraint_type
FROM information_schema.table_constraints tc
WHERE tc.table_schema = 'public'
  AND tc.table_name IN ('orders', 'order_items', 'payments', 'invoices', 'site_settings', 'business_expenses', 'admin_users')
ORDER BY tc.table_name, tc.constraint_type, tc.constraint_name;

-- 4. AUDIT SCHEMA CAPABILITIES FLAG IN SITE_SETTINGS
SELECT setting_key, setting_value, updated_at
FROM public.site_settings
WHERE setting_key IN ('kanchi_schema_capabilities', 'kanchi_banana_leaf_config');

-- 5. VERIFY ENGLISH & TAMIL TRANSLATION COVERAGE (CATEGORIES & DISHES)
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

-- List any categories or dishes still needing Tamil translation (Expected: 0 rows)
SELECT 'category' AS kind, id::TEXT, name, tamil_name
FROM public.categories
WHERE tamil_name IS NULL OR TRIM(tamil_name) = '' OR tamil_name !~ '[ஂ-௺]'
UNION ALL
SELECT 'dish' AS kind, id::TEXT, name, tamil_name
FROM public.dishes
WHERE tamil_name IS NULL OR TRIM(tamil_name) = '' OR tamil_name !~ '[ஂ-௺]';

-- 6. AUDIT PAYMENT INTEGRITY (DRIFT OR LEGACY UNLINKED ADVANCE AMOUNTS)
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

-- 7. CHECK FOR DUPLICATE INVOICE NUMBERS OR ORPHAN RECORDS
SELECT invoice_number, COUNT(*) AS dup_count
FROM public.invoices
GROUP BY invoice_number
HAVING COUNT(*) > 1;

SELECT 'orphan_order_items' AS check_name, COUNT(*) AS orphan_count
FROM public.order_items oi
LEFT JOIN public.orders o ON o.id = oi.order_id
WHERE o.id IS NULL
UNION ALL
SELECT 'orphan_payments', COUNT(*)
FROM public.payments p
LEFT JOIN public.orders o ON o.id = p.order_id
WHERE o.id IS NULL
UNION ALL
SELECT 'orphan_invoices', COUNT(*)
FROM public.invoices i
LEFT JOIN public.orders o ON o.id = i.order_id
WHERE o.id IS NULL;

-- 8. SAMPLE ASIA/KOLKATA FINANCIAL TOTALS AUDIT (ALL TIME)
SELECT
  (SELECT COUNT(*) FROM public.orders WHERE COALESCE(order_status, 'Pending') <> 'Cancelled') AS eligible_orders_count,
  (SELECT COALESCE(SUM(total_amount), 0) FROM public.orders WHERE COALESCE(order_status, 'Pending') <> 'Cancelled') AS total_sales_value,
  (SELECT COALESCE(SUM(p.amount), 0) FROM public.payments p JOIN public.orders o ON o.id = p.order_id WHERE COALESCE(o.order_status, 'Pending') <> 'Cancelled' AND p.amount > 0) AS total_payments_collected,
  (SELECT COALESCE(SUM(amount), 0) FROM public.business_expenses) AS total_recorded_business_expenses;

-- 9. VERIFY AUTHORIZED ADMIN USERS, EXTENDED LIFECYCLE COLUMNS, UNLINKED ORDERS & REQUIRED RPCS
SELECT a.id, a.name, u.email, a.created_at
FROM public.admin_users a
LEFT JOIN auth.users u ON u.id = a.id
ORDER BY a.created_at ASC;

SELECT
  table_name,
  column_name,
  data_type
FROM information_schema.columns
WHERE table_schema = 'public'
  AND (
    (table_name = 'customers' AND column_name IN ('customer_code', 'preferred_language', 'marketing_consent', 'is_archived'))
    OR (table_name = 'orders' AND column_name IN ('catering_location', 'event_address', 'event_type', 'is_archived', 'cancelled_at', 'is_test_order'))
    OR (table_name = 'invoices' AND column_name IN ('status', 'is_archived', 'is_test_invoice', 'revision_number'))
  )
ORDER BY table_name, column_name;

SELECT
  p.proname AS rpc_name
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

SELECT COUNT(*) AS unlinked_orders_count
FROM public.orders
WHERE customer_id IS NULL;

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
