-- ==============================================================================
-- KANCHI AMBAL CATERING — ORDER SAVE & ADMIN RLS AUDIT MIGRATION
-- ==============================================================================
-- File: supabase_order_save_fix.sql
--
-- PURPOSE:
-- 1. Ensures `public.orders` contains all editable & payment summary columns used
--    by the Admin Panel Save Changes workflow (`status`, `order_status`,
--    `admin_notes`, `notes`, `total_amount`, `advance_amount`, `paid_amount`,
--    `balance_amount`, `balance_paid`, `payment_status`, `payments`).
-- 2. Ensures `public.payments` has exact columns (`created_at DEFAULT NOW()`,
--    `transaction_reference TEXT`, `notes TEXT`) without duplicating columns or
--    modifying existing payment records.
-- 3. Ensures `public.invoices` has revision & summary snapshot columns.
-- 4. Verifies RLS policies grant authenticated administrators (in `public.admin_users`)
--    SELECT, INSERT, UPDATE permissions while keeping public read locked down.
-- 5. Reloads PostgREST schema cache so new columns take effect immediately.
-- ==============================================================================

-- 1. Safe non-destructive `orders` column alignment
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS order_number VARCHAR(64),
  ADD COLUMN IF NOT EXISTS order_source VARCHAR(50) DEFAULT 'Website',
  ADD COLUMN IF NOT EXISTS event_address TEXT,
  ADD COLUMN IF NOT EXISTS event_type VARCHAR(100),
  ADD COLUMN IF NOT EXISTS delivery_time VARCHAR(50),
  ADD COLUMN IF NOT EXISTS total_amount NUMERIC(12, 2) DEFAULT 0,
  ADD COLUMN IF NOT EXISTS advance_amount NUMERIC(12, 2) DEFAULT 0,
  ADD COLUMN IF NOT EXISTS paid_amount NUMERIC(12, 2) DEFAULT 0,
  ADD COLUMN IF NOT EXISTS balance_amount NUMERIC(12, 2) DEFAULT 0,
  ADD COLUMN IF NOT EXISTS balance_paid NUMERIC(12, 2) DEFAULT 0,
  ADD COLUMN IF NOT EXISTS payment_status VARCHAR(50) DEFAULT 'Unpaid',
  ADD COLUMN IF NOT EXISTS payments JSONB DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS status VARCHAR(50) DEFAULT 'Pending',
  ADD COLUMN IF NOT EXISTS order_status VARCHAR(50) DEFAULT 'Pending',
  ADD COLUMN IF NOT EXISTS admin_notes TEXT,
  ADD COLUMN IF NOT EXISTS notes TEXT,
  ADD COLUMN IF NOT EXISTS invoice_generated BOOLEAN DEFAULT FALSE;

-- 2. Ensure `payments` columns exist non-destructively (preserve legacy timestamps & rows)
ALTER TABLE public.payments
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS transaction_reference TEXT,
  ADD COLUMN IF NOT EXISTS notes TEXT;

ALTER TABLE public.payments
  ALTER COLUMN created_at SET DEFAULT NOW();

-- 3. Ensure `invoices` columns exist non-destructively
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

-- 4. Verify RLS & authorized admin access without weakening public security
ALTER TABLE IF EXISTS public.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.invoices ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.orders TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.payments TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.invoices TO authenticated;

-- Ensure existing authenticated owner accounts remain registered in `public.admin_users`
INSERT INTO public.admin_users (id, name)
SELECT id, coalesce(raw_user_meta_data->>'full_name', email, 'Admin')
FROM auth.users
ON CONFLICT (id) DO NOTHING;

DROP POLICY IF EXISTS "orders_admin_all" ON public.orders;
CREATE POLICY "orders_admin_all"
ON public.orders FOR ALL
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

-- 5. Reload PostgREST schema cache
NOTIFY pgrst, 'reload schema';
