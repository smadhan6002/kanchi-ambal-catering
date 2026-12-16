/**
 * customerService — Authoritative Customer Profile & Order Linking Service
 *
 * Strictly aligned with Supabase `public.customers`:
 * - Verified live base schema: id (UUID), name, phone, alternate_phone, address, created_at
 * - Extended schema (via fix_manual_order_and_customer_sync.sql):
 *     customer_code, email, city, pin_code, birthday, anniversary_date,
 *     preferred_language, marketing_consent, notes, updated_at
 *
 * Security & Integrity Guarantees:
 * - Always generates PostgreSQL-compatible UUIDs for `customers.id`.
 * - Displays human-friendly `CUST-XXXX` codes via `customerCode`.
 * - Matches repeat customers by normalized 10-digit mobile with ambiguity safeguards.
 * - NEVER auto-grants `marketingConsent: true` when creating an order.
 * - Awaits Supabase writes cleanly and rolls back orphan customers on failed orders.
 */
import type { Customer, Order } from '../types/admin';
import { orderService } from './orderService';
import { calculateOrderPaymentSummary, roundCurrency } from '../utils/paymentCalculations';
import { supabase, isSupabaseConfigured, hasAuthenticatedSession } from '../lib/supabase';
import { fetchVerifiedSiteSetting, upsertVerifiedSiteSetting } from './settingsService';
import { emitAdminDataUpdated } from '../utils/adminSync';

const CUSTOMERS_KEY = 'annapoorna_customers';
const CUSTOMER_COUNTER_KEY = 'annapoorna_customer_counter';
const CUSTOMER_EXT_META_KEY = 'kanchi_customer_ext_v1';
const SITE_SETTING_CUSTOMER_ARCHIVES_KEY = 'kanchi_customer_archives';
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const unavailableCustomerRpcs = new Set<string>();

// Cached per-session schema capability so unmigrated DBs don't emit repeated 400s
let customersExtendedColumnsSupported: boolean | null = null;

export function isValidUuid(value?: string | null): boolean {
  return Boolean(value && UUID_REGEX.test(value.trim()));
}

export function generateCustomerUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export function normalizeMobile(input: string | undefined | null): string {
  if (!input) return '';
  const digits = input.replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) {
    return digits.substring(2);
  }
  if (digits.length === 11 && digits.startsWith('0')) {
    return digits.substring(1);
  }
  return digits;
}

export function formatCustomerDisplayId(customerOrId: Customer | string, explicitCode?: string): string {
  if (typeof customerOrId !== 'string') {
    if (customerOrId.customerCode) return customerOrId.customerCode;
    return formatCustomerDisplayId(customerOrId.id);
  }
  if (explicitCode) return explicitCode;
  if (customerOrId.startsWith('CUST-')) return customerOrId;
  if (isValidUuid(customerOrId)) {
    return `CUST-${customerOrId.slice(0, 6).toUpperCase()}`;
  }
  return customerOrId || '—';
}

type CustomerExtMeta = Pick<
  Customer,
  | 'customerCode'
  | 'email'
  | 'city'
  | 'pinCode'
  | 'birthday'
  | 'anniversaryDate'
  | 'preferredLanguage'
  | 'marketingConsent'
  | 'notes'
  | 'isArchived'
  | 'archivedAt'
  | 'archiveReason'
>;

function getExtMetaMap(): Record<string, CustomerExtMeta> {
  try {
    if (typeof localStorage === 'undefined') return {};
    return JSON.parse(localStorage.getItem(CUSTOMER_EXT_META_KEY) || '{}') as Record<string, CustomerExtMeta>;
  } catch {
    return {};
  }
}

function saveExtMetaEntry(customer: Customer): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const map = getExtMetaMap();
    map[customer.id] = {
      customerCode: customer.customerCode,
      email: customer.email,
      city: customer.city,
      pinCode: customer.pinCode,
      birthday: customer.birthday,
      anniversaryDate: customer.anniversaryDate,
      preferredLanguage: customer.preferredLanguage,
      marketingConsent: customer.marketingConsent,
      notes: customer.notes,
      isArchived: customer.isArchived,
      archivedAt: customer.archivedAt,
      archiveReason: customer.archiveReason,
    };
    localStorage.setItem(CUSTOMER_EXT_META_KEY, JSON.stringify(map));
  } catch {
    // ignore storage quota errors
  }
}

function getCounter(existing: Customer[] = []): number {
  let counter = parseInt(
    (typeof localStorage !== 'undefined' ? localStorage.getItem(CUSTOMER_COUNTER_KEY) : '0') || '0',
    10
  );
  if (!Number.isFinite(counter) || counter < 0) counter = 0;

  for (const c of existing) {
    for (const candidate of [c.customerCode, c.id]) {
      const m = String(candidate || '').match(/^CUST-(\d+)$/i);
      if (m) {
        const parsed = parseInt(m[1], 10);
        if (!Number.isNaN(parsed) && parsed > counter) counter = parsed;
      }
    }
  }
  return counter;
}

function generateNextCustomerCode(existing: Customer[] = []): string {
  const next = getCounter(existing) + 1;
  return `CUST-${String(next).padStart(4, '0')}`;
}

function commitCustomerCounter(customerCode?: string): void {
  const m = String(customerCode || '').match(/^CUST-(\d+)$/i);
  if (!m) return;
  const parsed = parseInt(m[1], 10);
  if (Number.isNaN(parsed)) return;
  try {
    if (typeof localStorage !== 'undefined') {
      const current = parseInt(localStorage.getItem(CUSTOMER_COUNTER_KEY) || '0', 10) || 0;
      if (parsed > current) localStorage.setItem(CUSTOMER_COUNTER_KEY, String(parsed));
    }
  } catch {
    // ignore storage errors
  }
}

function isMissingColumnError(
  error: { code?: string; message?: string; details?: string } | null | undefined
): boolean {
  if (!error) return false;
  const code = String(error.code || '');
  const msg = `${error.message || ''} ${error.details || ''}`.toLowerCase();
  return (
    code === '42703' ||
    code === 'PGRST204' ||
    msg.includes('does not exist') ||
    msg.includes('could not find the')
  );
}

interface SupabaseCustomerRow {
  id: string;
  customer_code?: string | null;
  name: string;
  phone?: string | null;
  mobile?: string | null;
  alternate_phone?: string | null;
  alternative_mobile?: string | null;
  address?: string | null;
  city?: string | null;
  pin_code?: string | null;
  email?: string | null;
  birthday?: string | null;
  anniversary_date?: string | null;
  preferred_language?: string | null;
  marketing_consent?: boolean | null;
  notes?: string | null;
  is_archived?: boolean | null;
  archived_at?: string | null;
  archive_reason?: string | null;
  created_at?: string;
  updated_at?: string;
}

type CustomerArchiveMap = Record<string, { isArchived: boolean; archivedAt?: string; archiveReason?: string }>;

function isMissingCustomerRpcError(err: { code?: string; message?: string; status?: number } | null): boolean {
  if (!err) return false;
  const msg = String(err.message || '').toLowerCase();
  return (
    err.code === 'PGRST202' ||
    err.status === 404 ||
    msg.includes('could not find the function') ||
    (msg.includes('function') && msg.includes('does not exist'))
  );
}

function mapRowToCustomer(
  row: SupabaseCustomerRow,
  extMap: Record<string, CustomerExtMeta> = getExtMetaMap(),
  archiveMap: CustomerArchiveMap = {}
): Customer {
  const id = String(row.id);
  const ext = extMap[id];
  const arch = archiveMap[id];
  const rawPhone = row.phone || row.mobile || '';
  const rawAltPhone = row.alternate_phone || row.alternative_mobile || '';
  const isArchived =
    row.is_archived !== null && row.is_archived !== undefined
      ? Boolean(row.is_archived)
      : arch
      ? Boolean(arch.isArchived)
      : Boolean(ext?.isArchived);

  return {
    id,
    customerCode: row.customer_code || ext?.customerCode || formatCustomerDisplayId(id),
    name: row.name || 'Customer',
    mobile: normalizeMobile(rawPhone) || rawPhone,
    alternativeMobile: rawAltPhone ? normalizeMobile(rawAltPhone) || rawAltPhone : undefined,
    address: row.address || undefined,
    city: row.city || ext?.city || undefined,
    pinCode: row.pin_code || ext?.pinCode || undefined,
    email: row.email || ext?.email || undefined,
    birthday: row.birthday || ext?.birthday || undefined,
    anniversaryDate: row.anniversary_date || ext?.anniversaryDate || undefined,
    preferredLanguage:
      ((row.preferred_language || ext?.preferredLanguage) as 'en' | 'ta') || 'ta',
    // Strictly preserve false or unknown as false unless DB/admin explicitly opted in
    marketingConsent:
      row.marketing_consent !== null && row.marketing_consent !== undefined
        ? Boolean(row.marketing_consent)
        : Boolean(ext?.marketingConsent),
    notes: row.notes || ext?.notes || undefined,
    isArchived: isArchived || undefined,
    archivedAt: row.archived_at || arch?.archivedAt || ext?.archivedAt || undefined,
    archiveReason: row.archive_reason || arch?.archiveReason || ext?.archiveReason || undefined,
    createdAt: row.created_at || new Date().toISOString(),
    updatedAt: row.updated_at || row.created_at || new Date().toISOString(),
  };
}

function mapCustomerToBaseRow(customer: Customer): Record<string, unknown> {
  return {
    id: customer.id,
    name: customer.name,
    phone: normalizeMobile(customer.mobile) || customer.mobile,
    alternate_phone: customer.alternativeMobile
      ? normalizeMobile(customer.alternativeMobile) || customer.alternativeMobile
      : null,
    address: customer.address || null,
    created_at: customer.createdAt,
  };
}

function mapCustomerToExtendedRow(customer: Customer): Record<string, unknown> {
  return {
    ...mapCustomerToBaseRow(customer),
    customer_code: customer.customerCode || null,
    email: customer.email || null,
    city: customer.city || null,
    pin_code: customer.pinCode || null,
    birthday: customer.birthday || null,
    anniversary_date: customer.anniversaryDate || null,
    preferred_language: customer.preferredLanguage || 'ta',
    marketing_consent: Boolean(customer.marketingConsent),
    notes: customer.notes || null,
    updated_at: customer.updatedAt || new Date().toISOString(),
  };
}

async function persistCustomerInsertToSupabase(customer: Customer): Promise<Customer> {
  const tryExtended = customersExtendedColumnsSupported !== false;
  const payload = tryExtended ? mapCustomerToExtendedRow(customer) : mapCustomerToBaseRow(customer);

  let { data, error } = await supabase
    .from('customers')
    .insert(payload)
    .select('*')
    .maybeSingle();

  if (error && tryExtended && isMissingColumnError(error)) {
    customersExtendedColumnsSupported = false;
    console.warn('[customerService] Retrying insert with verified base columns:', error.message);
    const retry = await supabase
      .from('customers')
      .insert(mapCustomerToBaseRow(customer))
      .select('*')
      .maybeSingle();
    data = retry.data;
    error = retry.error;
  } else if (!error && tryExtended) {
    customersExtendedColumnsSupported = true;
  }

  if (error) {
    console.error('[customerService] Supabase customer insert failed:', {
      code: error.code,
      message: error.message,
      details: error.details,
      hint: error.hint,
    });
    throw new Error(`Customer could not be saved in Supabase (${error.code || 'DB'}): ${error.message}`);
  }

  if (!data) {
    // RLS/returning edge case — verify customer object stays accurate with extended local meta if needed
    saveExtMetaEntry(customer);
    return customer;
  }

  saveExtMetaEntry(customer);
  return {
    ...mapRowToCustomer(data as SupabaseCustomerRow, { [customer.id]: customer }),
    customerCode: (data as SupabaseCustomerRow).customer_code || customer.customerCode,
  };
}

async function persistCustomerUpdateToSupabase(customer: Customer): Promise<Customer> {
  const tryExtended = customersExtendedColumnsSupported !== false;
  const fullUpdate = mapCustomerToExtendedRow(customer);
  delete fullUpdate.id;
  delete fullUpdate.created_at;

  const baseUpdate = mapCustomerToBaseRow(customer);
  delete baseUpdate.id;
  delete baseUpdate.created_at;

  let { data, error } = await supabase
    .from('customers')
    .update(tryExtended ? fullUpdate : baseUpdate)
    .eq('id', customer.id)
    .select('*')
    .maybeSingle();

  if (error && tryExtended && isMissingColumnError(error)) {
    customersExtendedColumnsSupported = false;
    console.warn('[customerService] Retrying update with verified base columns:', error.message);
    const retry = await supabase
      .from('customers')
      .update(baseUpdate)
      .eq('id', customer.id)
      .select('*')
      .maybeSingle();
    data = retry.data;
    error = retry.error;
  } else if (!error && tryExtended) {
    customersExtendedColumnsSupported = true;
  }

  if (error) {
    console.error('[customerService] Supabase customer update failed:', {
      code: error.code,
      message: error.message,
      details: error.details,
      hint: error.hint,
    });
    throw new Error(`Customer update failed in Supabase (${error.code || 'DB'}): ${error.message}`);
  }

  saveExtMetaEntry(customer);
  if (data) {
    return mapRowToCustomer(data as SupabaseCustomerRow, { [customer.id]: customer });
  }
  return customer;
}

async function fetchAllCustomersFromSupabase(): Promise<{ rows: Customer[]; fetched: boolean }> {
  if (!isSupabaseConfigured || !(await hasAuthenticatedSession())) {
    return { rows: [], fetched: false };
  }

  const PAGE_SIZE = 500;
  const dbRows: SupabaseCustomerRow[] = [];
  let from = 0;

  while (true) {
    const { data, error } = await supabase
      .from('customers')
      .select('*')
      .order('created_at', { ascending: false })
      .range(from, from + PAGE_SIZE - 1);

    if (error) {
      console.warn('[customerService] Failed to fetch customers from Supabase:', error.message);
      return { rows: [], fetched: false };
    }

    if (!data || data.length === 0) break;
    dbRows.push(...(data as SupabaseCustomerRow[]));
    if (data.length < PAGE_SIZE) break;
    from += PAGE_SIZE;
  }

  const extMap = getExtMetaMap();
  const remoteArchiveMap =
    (await fetchVerifiedSiteSetting<CustomerArchiveMap>(SITE_SETTING_CUSTOMER_ARCHIVES_KEY).catch(() => null)) || {};
  const mapped = dbRows.map((r) => mapRowToCustomer(r, extMap, remoteArchiveMap));
  return { rows: mapped, fetched: true };
}

export interface CustomerDependencies {
  customerId: string;
  customerCode: string;
  customerName: string;
  mobile: string;
  isArchived: boolean;
  activeOrdersCount: number;
  cancelledOrdersCount: number;
  archivedOrdersCount: number;
  totalOrdersCount: number;
  orderItemsCount: number;
  paymentsCount: number;
  paidAmount: number;
  activeInvoicesCount: number;
  draftOrVoidInvoicesCount: number;
  totalInvoicesCount: number;
  messagesCount: number;
  leadsCount: number;
  canHardDeleteClean: boolean;
  canTestCleanupDelete: boolean;
}

function saveCustomersToLocalCache(customers: Customer[]): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(CUSTOMERS_KEY, JSON.stringify(customers));
    }
  } catch {
    // ignore quota failures
  }
}

export interface ResolveCustomerForOrderResult {
  customer: Customer;
  wasCreated: boolean;
}

export const customerService = {
  /**
   * Synchronize all customers authoritatively from Supabase (paginated).
   * Replaces stale local cache rather than reviving failed non-UUID local entries.
   */
  async syncFromSupabase(): Promise<Customer[]> {
    const { rows, fetched } = await fetchAllCustomersFromSupabase();
    if (!fetched) return this.getAll();

    saveCustomersToLocalCache(rows);
    getCounter(rows); // Sync counter floor
    return rows;
  },

  getAll(): Customer[] {
    try {
      if (typeof localStorage === 'undefined') return [];
      const data = JSON.parse(localStorage.getItem(CUSTOMERS_KEY) || '[]') as Customer[];
      if (!Array.isArray(data)) return [];
      return data;
    } catch {
      return [];
    }
  },

  getById(id: string): Customer | undefined {
    return this.getAll().find((c) => c.id === id);
  },

  findMatchesByMobile(mobile: string, list?: Customer[]): Customer[] {
    const norm = normalizeMobile(mobile);
    if (!norm) return [];
    const source = list ?? this.getAll();
    return source.filter((c) => normalizeMobile(c.mobile) === norm);
  },

  getByMobile(mobile: string): Customer | undefined {
    return this.findMatchesByMobile(mobile)[0];
  },

  search(query: string): Customer[] {
    const q = query.trim().toLowerCase();
    if (!q) return this.getAll();
    const normDigits = query.replace(/\D/g, '');

    return this.getAll().filter((c) => {
      const nameMatch = c.name.toLowerCase().includes(q);
      const codeMatch = (c.customerCode || formatCustomerDisplayId(c)).toLowerCase().includes(q);
      const mobMatch = normDigits ? normalizeMobile(c.mobile).includes(normDigits) || c.mobile.includes(normDigits) : false;
      const altMatch = normDigits && c.alternativeMobile ? c.alternativeMobile.includes(normDigits) : false;
      const emailMatch = c.email ? c.email.toLowerCase().includes(q) : false;
      return nameMatch || codeMatch || mobMatch || altMatch || emailMatch;
    });
  },

  commitToLocalCache(customer: Customer): void {
    saveExtMetaEntry(customer);
    commitCustomerCounter(customer.customerCode);
    const list = this.getAll().filter((c) => isValidUuid(c.id) || !isSupabaseConfigured);
    const idx = list.findIndex((c) => c.id === customer.id);
    if (idx !== -1) {
      list[idx] = customer;
    } else {
      list.unshift(customer);
    }
    saveCustomersToLocalCache(list);
  },

  async rollbackCreatedCustomerAsync(customerId: string): Promise<void> {
    if (!customerId || !isValidUuid(customerId)) return;
    try {
      if (isSupabaseConfigured && (await hasAuthenticatedSession())) {
        await supabase.from('customers').delete().eq('id', customerId);
      }
    } catch (err) {
      console.warn('[customerService] Rollback cleanup warning:', err);
    } finally {
      const filtered = this.getAll().filter((c) => c.id !== customerId);
      saveCustomersToLocalCache(filtered);
    }
  },

  /**
   * Resolves or creates a customer in Supabase using UUID PKs and normalized mobile matching
   * with duplicate-profile ambiguity protection. Never auto-grants promotional marketing consent.
   */
  async resolveCustomerForOrderAsync(info: {
    customerId?: string;
    customerName: string;
    mobile: string;
    alternativeMobile?: string;
    address?: string;
    preferredLanguage?: 'en' | 'ta';
    notes?: string;
  }): Promise<ResolveCustomerForOrderResult> {
    const cleanName = info.customerName.trim();
    const norm = normalizeMobile(info.mobile);
    const cleanAlt = info.alternativeMobile ? normalizeMobile(info.alternativeMobile) : undefined;

    if (!cleanName) {
      throw new Error('Customer name is required.');
    }
    if (!norm || norm.length < 10) {
      throw new Error('A valid 10-digit mobile number is required.');
    }

    const isAuthed = isSupabaseConfigured ? await hasAuthenticatedSession() : false;
    let pool: Customer[] = this.getAll();

    if (isSupabaseConfigured && isAuthed) {
      const remote = await fetchAllCustomersFromSupabase();
      if (remote.fetched) {
        pool = remote.rows;
      }
    }

    // 1. Explicit customer ID passed (e.g., chosen from autocomplete or pre-filled from Lead)
    if (info.customerId) {
      const byExactId = pool.find((c) => c.id === info.customerId);
      if (byExactId && isValidUuid(byExactId.id)) {
        const needsBackfill =
          (!byExactId.name && cleanName) ||
          (!byExactId.alternativeMobile && cleanAlt) ||
          (!byExactId.address && info.address);
        if (needsBackfill && isSupabaseConfigured && isAuthed) {
          const updated = await persistCustomerUpdateToSupabase({
            ...byExactId,
            name: byExactId.name || cleanName,
            alternativeMobile: byExactId.alternativeMobile || cleanAlt,
            address: byExactId.address || info.address,
            updatedAt: new Date().toISOString(),
          });
          return { customer: updated, wasCreated: false };
        }
        return { customer: byExactId, wasCreated: false };
      }
    }

    // 2. Match repeat customer by normalized mobile (authenticated Supabase / offline store)
    if (!isSupabaseConfigured || isAuthed) {
      const mobileMatches = this.findMatchesByMobile(norm, pool);
      if (mobileMatches.length === 1) {
        const existing = mobileMatches[0];
        if (isValidUuid(existing.id) || !isSupabaseConfigured) {
          const needsBackfill =
            (!existing.alternativeMobile && cleanAlt) ||
            (!existing.address && info.address);
          if (needsBackfill && isSupabaseConfigured && isAuthed) {
            const updated = await persistCustomerUpdateToSupabase({
              ...existing,
              alternativeMobile: existing.alternativeMobile || cleanAlt,
              address: existing.address || info.address,
              updatedAt: new Date().toISOString(),
            });
            return { customer: updated, wasCreated: false };
          }
          // Preserve existing consent & preferredLanguage strictly
          return { customer: existing, wasCreated: false };
        }
      } else if (mobileMatches.length > 1) {
        const nameMatches = mobileMatches.filter(
          (m) => m.name.trim().toLowerCase() === cleanName.toLowerCase()
        );
        if (nameMatches.length === 1 && (isValidUuid(nameMatches[0].id) || !isSupabaseConfigured)) {
          return { customer: nameMatches[0], wasCreated: false };
        }
        throw new Error(
          `Multiple existing customer profiles (${mobileMatches.length}) share mobile number ${norm}. Please select the exact customer from search before saving.`
        );
      }
    }

    // 3. Create new verified customer with real UUID & marketingConsent = false
    const now = new Date().toISOString();
    const newUuid = generateCustomerUuid();
    const newCode = generateNextCustomerCode(pool);
    const draftCustomer: Customer = {
      id: newUuid,
      customerCode: newCode,
      name: cleanName,
      mobile: norm,
      alternativeMobile: cleanAlt || undefined,
      address: info.address?.trim() || undefined,
      preferredLanguage: info.preferredLanguage || 'ta',
      // CRITICAL: Never grant promotional marketing consent automatically when placing an order
      marketingConsent: false,
      notes: info.notes?.trim() || undefined,
      createdAt: now,
      updatedAt: now,
    };

    if (isSupabaseConfigured) {
      const saved = await persistCustomerInsertToSupabase(draftCustomer);
      return { customer: saved, wasCreated: true };
    }

    return { customer: draftCustomer, wasCreated: true };
  },

  /**
   * Awaited standalone customer creation for Customer Management.
   * Does NOT create any order and surfaces Supabase errors directly.
   */
  async createAsync(
    data: Omit<Customer, 'id' | 'createdAt' | 'updatedAt'>
  ): Promise<Customer> {
    const cleanName = data.name.trim();
    const norm = normalizeMobile(data.mobile);
    if (!cleanName) throw new Error('Customer name is required.');
    if (!norm || norm.length < 10) throw new Error('A valid 10-digit mobile number is required.');

    let pool = this.getAll();
    if (isSupabaseConfigured && (await hasAuthenticatedSession())) {
      const remote = await fetchAllCustomersFromSupabase();
      if (remote.fetched) pool = remote.rows;
    }

    const existing = this.findMatchesByMobile(norm, pool);
    if (existing.length > 0) {
      throw new Error(
        `A customer with mobile number ${norm} already exists (${existing[0].name} - ${formatCustomerDisplayId(existing[0])}).`
      );
    }

    const now = new Date().toISOString();
    const customer: Customer = {
      ...data,
      id: generateCustomerUuid(),
      customerCode: data.customerCode || generateNextCustomerCode(pool),
      name: cleanName,
      mobile: norm,
      alternativeMobile: data.alternativeMobile ? normalizeMobile(data.alternativeMobile) : undefined,
      preferredLanguage: data.preferredLanguage || 'ta',
      marketingConsent: Boolean(data.marketingConsent),
      createdAt: now,
      updatedAt: now,
    };

    const saved = isSupabaseConfigured ? await persistCustomerInsertToSupabase(customer) : customer;
    this.commitToLocalCache(saved);
    return saved;
  },

  async updateAsync(id: string, changes: Partial<Customer>): Promise<Customer> {
    const customers = this.getAll();
    const idx = customers.findIndex((c) => c.id === id);
    if (idx === -1) {
      throw new Error('Customer record not found.');
    }

    const updated: Customer = {
      ...customers[idx],
      ...changes,
      mobile: changes.mobile ? normalizeMobile(changes.mobile) : customers[idx].mobile,
      alternativeMobile:
        changes.alternativeMobile !== undefined
          ? changes.alternativeMobile
            ? normalizeMobile(changes.alternativeMobile)
            : undefined
          : customers[idx].alternativeMobile,
      updatedAt: new Date().toISOString(),
    };

    if (isSupabaseConfigured && isValidUuid(id)) {
      const saved = await persistCustomerUpdateToSupabase(updated);
      this.commitToLocalCache(saved);
      return saved;
    }

    saveExtMetaEntry(updated);
    customers[idx] = updated;
    saveCustomersToLocalCache(customers);
    return updated;
  },

  async inspectCustomerDependencies(id: string): Promise<CustomerDependencies> {
    const localCust = this.getById(id);

    if (!isSupabaseConfigured || !isValidUuid(id)) {
      const custOrders = this.getCustomerOrders(id);
      const activeOrdersCount = custOrders.filter((o) => o.status !== 'Cancelled' && !o.isArchived).length;
      const cancelledOrdersCount = custOrders.filter((o) => o.status === 'Cancelled').length;
      const archivedOrdersCount = custOrders.filter((o) => Boolean(o.isArchived)).length;
      const orderItemsCount = custOrders.reduce((s, o) => s + (o.items?.length || 0), 0);
      let paymentsCount = 0;
      let paidAmount = 0;
      custOrders.forEach((o) => {
        const summary = calculateOrderPaymentSummary(o.totalAmount, o.payments);
        paymentsCount += summary.payments.length;
        paidAmount += summary.totalPaid;
      });
      const activeInvoicesCount = custOrders.filter((o) => o.invoiceGenerated).length;
      return {
        customerId: id,
        customerCode: localCust ? formatCustomerDisplayId(localCust) : formatCustomerDisplayId(id),
        customerName: localCust?.name || 'Customer',
        mobile: localCust?.mobile || '',
        isArchived: Boolean(localCust?.isArchived),
        activeOrdersCount,
        cancelledOrdersCount,
        archivedOrdersCount,
        totalOrdersCount: custOrders.length,
        orderItemsCount,
        paymentsCount,
        paidAmount: roundCurrency(paidAmount),
        activeInvoicesCount,
        draftOrVoidInvoicesCount: 0,
        totalInvoicesCount: activeInvoicesCount,
        messagesCount: 0,
        leadsCount: 0,
        canHardDeleteClean: custOrders.length === 0,
        canTestCleanupDelete:
          custOrders.length > 0 &&
          paymentsCount === 0 &&
          activeInvoicesCount === 0 &&
          !custOrders.some((o) => o.status === 'Completed' && !o.isTestOrder),
      };
    }

    if (!(await hasAuthenticatedSession())) {
      throw new Error('Admin authentication required to inspect or delete customer records.');
    }

    if (!unavailableCustomerRpcs.has('inspect_customer_dependencies')) {
      const { data: rpcData, error: rpcErr } = await supabase.rpc('inspect_customer_dependencies', {
        p_customer_id: id,
      });
      if (!rpcErr && rpcData && typeof rpcData === 'object') {
        const d = rpcData as Record<string, any>;
        return {
          customerId: String(d.customer_id || id),
          customerCode: localCust ? formatCustomerDisplayId(localCust) : formatCustomerDisplayId(id),
          customerName: String(d.customer_name || localCust?.name || 'Customer'),
          mobile: String(d.mobile || localCust?.mobile || ''),
          isArchived: Boolean(d.is_archived),
          activeOrdersCount: Number(d.active_orders_count || 0),
          cancelledOrdersCount: Number(d.cancelled_orders_count || 0),
          archivedOrdersCount: Number(d.archived_orders_count || 0),
          totalOrdersCount: Number(d.total_orders_count || 0),
          orderItemsCount: Number(d.order_items_count || 0),
          paymentsCount: Number(d.payments_count || 0),
          paidAmount: roundCurrency(Number(d.paid_amount || 0)),
          activeInvoicesCount: Number(d.active_invoices_count || 0),
          draftOrVoidInvoicesCount: Number(d.draft_or_void_invoices_count || 0),
          totalInvoicesCount: Number(d.total_invoices_count || 0),
          messagesCount: Number(d.messages_count || 0),
          leadsCount: Number(d.leads_count || 0),
          canHardDeleteClean: Boolean(d.can_hard_delete_clean),
          canTestCleanupDelete: Boolean(d.can_test_cleanup_delete),
        };
      }
      if (rpcErr && isMissingCustomerRpcError(rpcErr)) {
        unavailableCustomerRpcs.add('inspect_customer_dependencies');
      } else if (rpcErr) {
        throw new Error(`Failed to inspect customer records: ${rpcErr.message}`);
      }
    }

    const { data: custRow, error: custErr } = await supabase
      .from('customers')
      .select('*')
      .eq('id', id)
      .maybeSingle();

    if (custErr) {
      throw new Error(`Failed to verify customer in Supabase: ${custErr.message}`);
    }
    if (!custRow) {
      throw new Error('Customer record no longer exists in Supabase.');
    }

    const normPhone = normalizeMobile((custRow as any).phone || localCust?.mobile || '');
    const { data: orderRows, error: ordErr } = await supabase
      .from('orders')
      .select('id, order_number, order_status, advance_amount, notes, total_amount')
      .eq('customer_id', id);

    if (ordErr) {
      throw new Error(`Failed to inspect linked orders: ${ordErr.message}`);
    }

    const ordersList = Array.isArray(orderRows) ? orderRows : [];
    const orderIds = ordersList.map((o: any) => o.id).filter(Boolean);

    let orderItemsCount = 0;
    let paymentsCount = 0;
    let paidAmount = 0;
    let activeInvoicesCount = 0;
    let draftOrVoidInvoicesCount = 0;
    let totalInvoicesCount = 0;

    if (orderIds.length > 0) {
      const [itemsRes, payRes, invRes, snapRemote] = await Promise.all([
        supabase.from('order_items').select('id').in('order_id', orderIds),
        supabase.from('payments').select('id, amount').in('order_id', orderIds),
        supabase.from('invoices').select('id, invoice_number').in('order_id', orderIds),
        fetchVerifiedSiteSetting<Record<string, { status?: string }>>('kanchi_invoice_snapshots').catch(() => null),
      ]);

      if (itemsRes.error) throw new Error(`Failed to inspect order items: ${itemsRes.error.message}`);
      if (payRes.error) throw new Error(`Failed to inspect customer payments: ${payRes.error.message}`);
      if (invRes.error) throw new Error(`Failed to inspect customer invoices: ${invRes.error.message}`);

      orderItemsCount = Array.isArray(itemsRes.data) ? itemsRes.data.length : 0;
      const pays = Array.isArray(payRes.data) ? payRes.data : [];
      paymentsCount = pays.length;
      paidAmount = roundCurrency(pays.reduce((s, r: any) => s + (Number(r.amount) || 0), 0));
      if (paidAmount <= 0) {
        paidAmount = roundCurrency(
          ordersList.reduce((s, r: any) => s + Math.max(0, Number(r.advance_amount) || 0), 0)
        );
      }

      const invs = Array.isArray(invRes.data) ? invRes.data : [];
      totalInvoicesCount = invs.length;
      invs.forEach((inv: any) => {
        const st = String(inv.status || snapRemote?.[inv.invoice_number]?.status || 'Active');
        if (['Draft', 'Voided', 'Cancelled'].includes(st)) {
          draftOrVoidInvoicesCount++;
        } else {
          activeInvoicesCount++;
        }
      });
    }

    let messagesCount = 0;
    let leadsCount = 0;
    if (normPhone) {
      const [msgRes, leadRes] = await Promise.all([
        supabase.from('customer_messages').select('id, phone'),
        supabase.from('customer_leads').select('id, phone'),
      ]);
      if (!msgRes.error && Array.isArray(msgRes.data)) {
        messagesCount = msgRes.data.filter((m: any) => normalizeMobile(m.phone) === normPhone).length;
      }
      if (!leadRes.error && Array.isArray(leadRes.data)) {
        leadsCount = leadRes.data.filter((l: any) => normalizeMobile(l.phone) === normPhone).length;
      }
    }

    let activeOrdersCount = 0;
    let cancelledOrdersCount = 0;
    let archivedOrdersCount = 0;
    let hasCompletedGenuineOrder = false;

    ordersList.forEach((o: any) => {
      const st = String(o.order_status || 'Pending');
      const notesStr = String(o.notes || '');
      const isArch = /\[Archived:\s*true\]/i.test(notesStr);
      const isTest = /\[TestOrder:\s*true\]/i.test(notesStr);
      if (isArch) archivedOrdersCount++;
      if (st === 'Cancelled') cancelledOrdersCount++;
      else if (!isArch) activeOrdersCount++;
      if (st === 'Completed' && !isTest) hasCompletedGenuineOrder = true;
    });

    const totalOrdersCount = ordersList.length;
    const canHardDeleteClean = totalOrdersCount === 0;
    const canTestCleanupDelete =
      totalOrdersCount > 0 && paymentsCount === 0 && activeInvoicesCount === 0 && !hasCompletedGenuineOrder;

    return {
      customerId: id,
      customerCode: localCust ? formatCustomerDisplayId(localCust) : formatCustomerDisplayId(id),
      customerName: String((custRow as any).name || localCust?.name || 'Customer'),
      mobile: normPhone,
      isArchived: Boolean((custRow as any).is_archived ?? localCust?.isArchived),
      activeOrdersCount,
      cancelledOrdersCount,
      archivedOrdersCount,
      totalOrdersCount,
      orderItemsCount,
      paymentsCount,
      paidAmount,
      activeInvoicesCount,
      draftOrVoidInvoicesCount,
      totalInvoicesCount,
      messagesCount,
      leadsCount,
      canHardDeleteClean,
      canTestCleanupDelete,
    };
  },

  async archiveCustomerSafely(id: string, reason?: string): Promise<Customer> {
    const cleanReason = reason?.trim() || undefined;
    const existing = this.getById(id);
    const nowIso = new Date().toISOString();

    if (isSupabaseConfigured && isValidUuid(id)) {
      if (!(await hasAuthenticatedSession())) {
        throw new Error('Admin authentication required to archive customer records.');
      }

      let confirmed = false;
      if (!unavailableCustomerRpcs.has('archive_customer_safely')) {
        const { data, error } = await supabase.rpc('archive_customer_safely', {
          p_customer_id: id,
          p_reason: cleanReason || null,
        });
        if (!error && (data as any)?.archived) {
          confirmed = true;
        } else if (error && isMissingCustomerRpcError(error)) {
          unavailableCustomerRpcs.add('archive_customer_safely');
        } else if (error) {
          throw new Error(`Failed to archive customer in Supabase: ${error.message}`);
        }
      }

      if (!confirmed) {
        const currentMap =
          (await fetchVerifiedSiteSetting<CustomerArchiveMap>(SITE_SETTING_CUSTOMER_ARCHIVES_KEY).catch(() => null)) || {};
        currentMap[id] = {
          isArchived: true,
          archivedAt: nowIso,
          archiveReason: cleanReason,
        };
        const { error: saveErr } = await upsertVerifiedSiteSetting(SITE_SETTING_CUSTOMER_ARCHIVES_KEY, currentMap);
        if (saveErr) {
          throw new Error(`Failed to persist customer archive status: ${saveErr.message}`);
        }
      }
    }

    const updated: Customer = {
      ...(existing || {
        id,
        customerCode: formatCustomerDisplayId(id),
        name: 'Customer',
        mobile: '',
        marketingConsent: false,
        createdAt: nowIso,
      }),
      isArchived: true,
      archivedAt: nowIso,
      archiveReason: cleanReason,
      updatedAt: nowIso,
    };

    saveExtMetaEntry(updated);
    const nextList = this.getAll().map((c) => (c.id === id ? updated : c));
    saveCustomersToLocalCache(nextList);
    emitAdminDataUpdated(['customers', 'orders', 'dashboard']);
    return updated;
  },

  async restoreCustomerSafely(id: string): Promise<Customer> {
    const existing = this.getById(id);
    const nowIso = new Date().toISOString();

    if (isSupabaseConfigured && isValidUuid(id)) {
      if (!(await hasAuthenticatedSession())) {
        throw new Error('Admin authentication required to restore customer records.');
      }

      let confirmed = false;
      if (!unavailableCustomerRpcs.has('restore_customer_safely')) {
        const { data, error } = await supabase.rpc('restore_customer_safely', {
          p_customer_id: id,
        });
        if (!error && (data as any)?.restored) {
          confirmed = true;
        } else if (error && isMissingCustomerRpcError(error)) {
          unavailableCustomerRpcs.add('restore_customer_safely');
        } else if (error) {
          throw new Error(`Failed to restore customer in Supabase: ${error.message}`);
        }
      }

      if (!confirmed) {
        const currentMap =
          (await fetchVerifiedSiteSetting<CustomerArchiveMap>(SITE_SETTING_CUSTOMER_ARCHIVES_KEY).catch(() => null)) || {};
        delete currentMap[id];
        const { error: saveErr } = await upsertVerifiedSiteSetting(SITE_SETTING_CUSTOMER_ARCHIVES_KEY, currentMap);
        if (saveErr) {
          throw new Error(`Failed to clear customer archive status: ${saveErr.message}`);
        }
      }
    }

    const updated: Customer = {
      ...(existing || {
        id,
        customerCode: formatCustomerDisplayId(id),
        name: 'Customer',
        mobile: '',
        marketingConsent: false,
        createdAt: nowIso,
      }),
      isArchived: false,
      archivedAt: undefined,
      archiveReason: undefined,
      updatedAt: nowIso,
    };

    saveExtMetaEntry(updated);
    const nextList = this.getAll().map((c) => (c.id === id ? updated : c));
    saveCustomersToLocalCache(nextList);
    emitAdminDataUpdated(['customers', 'orders', 'dashboard']);
    return updated;
  },

  async deleteCustomerSafely(
    id: string,
    options: { cleanupTestOrders?: boolean } = {}
  ): Promise<{ deleted: true; customerId: string; customerName: string; cleanedOrdersCount: number }> {
    const cleanupTestOrders = Boolean(options.cleanupTestOrders);
    const deps = await this.inspectCustomerDependencies(id);

    if (deps.totalOrdersCount > 0 && !cleanupTestOrders) {
      throw new Error(
        `CUSTOMER_HAS_DEPENDENT_ORDERS: ${deps.customerName} (${deps.customerCode}) has ${deps.totalOrdersCount} linked order(s) (${deps.paymentsCount} payment(s), ${deps.activeInvoicesCount} active invoice(s)). Archive customer instead, or remove eligible test orders first.`
      );
    }

    if (
      cleanupTestOrders &&
      (deps.paymentsCount > 0 || deps.activeInvoicesCount > 0) &&
      !deps.canTestCleanupDelete
    ) {
      throw new Error(
        `CUSTOMER_HAS_FINANCIAL_RECORDS: ${deps.customerName} has genuine payment history (${deps.paymentsCount} payment(s), ₹${deps.paidAmount}) or active issued invoices (${deps.activeInvoicesCount}). Archive customer instead to preserve financial records.`
      );
    }

    let cleanedOrdersCount = 0;

    if (isSupabaseConfigured && isValidUuid(id)) {
      if (!(await hasAuthenticatedSession())) {
        throw new Error('Admin authentication required to delete customers in Supabase.');
      }

      let deletedConfirmed = false;
      if (!unavailableCustomerRpcs.has('delete_customer_safely')) {
        const { data: rpcData, error: rpcErr } = await supabase.rpc('delete_customer_safely', {
          p_customer_id: id,
          p_cleanup_test_orders: cleanupTestOrders,
        });
        if (!rpcErr && (rpcData as any)?.deleted === true) {
          deletedConfirmed = true;
          cleanedOrdersCount = Number((rpcData as any)?.cleaned_test_orders_count || 0);
        } else if (rpcErr && isMissingCustomerRpcError(rpcErr)) {
          unavailableCustomerRpcs.add('delete_customer_safely');
        } else if (rpcErr) {
          throw new Error(`Failed to delete customer in Supabase: ${rpcErr.message}`);
        } else {
          throw new Error('Supabase did not confirm customer deletion.');
        }
      }

      if (!deletedConfirmed) {
        if (cleanupTestOrders && deps.totalOrdersCount > 0) {
          const { data: linkedOrders, error: ordSelErr } = await supabase
            .from('orders')
            .select('id')
            .eq('customer_id', id);
          if (ordSelErr) {
            throw new Error(`Failed to load linked orders during cleanup: ${ordSelErr.message}`);
          }
          for (const ord of linkedOrders || []) {
            await orderService.deleteOrderSafely((ord as any).id, { confirmTestCleanup: true });
            cleanedOrdersCount++;
          }
        }

        const { data: deletedRows, error } = await supabase
          .from('customers')
          .delete()
          .eq('id', id)
          .select('id');

        if (error) {
          if (error.code === '23503') {
            throw new Error(
              `Cannot delete ${deps.customerName} because related order records still reference this customer in Supabase. Archive the customer or remove eligible test orders first.`
            );
          }
          throw new Error(`Failed to delete customer from Supabase (${error.code || 'DB'}): ${error.message}`);
        }
        if (!Array.isArray(deletedRows) || deletedRows.length === 0) {
          throw new Error(
            'Customer could not be deleted in Supabase (0 rows affected). Verify admin privileges and RLS policies.'
          );
        }
      }
    } else if (cleanupTestOrders && deps.totalOrdersCount > 0) {
      const custOrders = this.getCustomerOrders(id);
      for (const ord of custOrders) {
        await orderService.deleteOrderSafely(ord.id, { confirmTestCleanup: true });
        cleanedOrdersCount++;
      }
    }

    const customers = this.getAll().filter((c) => c.id !== id);
    saveCustomersToLocalCache(customers);
    emitAdminDataUpdated(['customers', 'orders', 'invoices', 'kitchen', 'payments', 'leads', 'messages', 'dashboard']);
    return {
      deleted: true,
      customerId: id,
      customerName: deps.customerName,
      cleanedOrdersCount,
    };
  },

  async deleteAsync(id: string): Promise<void> {
    await this.deleteCustomerSafely(id, { cleanupTestOrders: false });
  },

  // Backward-compatible synchronous wrappers preserved where needed (no silent marketing opt-in)
  create(data: Omit<Customer, 'id' | 'createdAt' | 'updatedAt'>): Customer {
    const customers = this.getAll();
    const norm = normalizeMobile(data.mobile);
    const existing = customers.find((c) => normalizeMobile(c.mobile) === norm);
    if (existing) {
      return (
        this.update(existing.id, {
          name: data.name || existing.name,
          alternativeMobile: data.alternativeMobile || existing.alternativeMobile,
          email: data.email || existing.email,
          birthday: data.birthday || existing.birthday,
          anniversaryDate: data.anniversaryDate || existing.anniversaryDate,
          preferredLanguage: data.preferredLanguage || existing.preferredLanguage,
          marketingConsent:
            data.marketingConsent !== undefined ? data.marketingConsent : existing.marketingConsent,
          notes: data.notes ? (existing.notes ? `${existing.notes}\n${data.notes}` : data.notes) : existing.notes,
        }) || existing
      );
    }

    const now = new Date().toISOString();
    const newCustomer: Customer = {
      ...data,
      id: generateCustomerUuid(),
      customerCode: data.customerCode || generateNextCustomerCode(customers),
      mobile: norm,
      alternativeMobile: data.alternativeMobile ? normalizeMobile(data.alternativeMobile) : undefined,
      createdAt: now,
      updatedAt: now,
      marketingConsent: Boolean(data.marketingConsent),
    };

    customers.push(newCustomer);
    saveExtMetaEntry(newCustomer);
    saveCustomersToLocalCache(customers);

    if (isSupabaseConfigured) {
      persistCustomerInsertToSupabase(newCustomer).catch((err) => {
        console.warn('[customerService] Background create warning:', err.message);
      });
    }

    return newCustomer;
  },

  update(id: string, changes: Partial<Customer>): Customer | undefined {
    const customers = this.getAll();
    const idx = customers.findIndex((c) => c.id === id);
    if (idx === -1) return undefined;

    const updated: Customer = {
      ...customers[idx],
      ...changes,
      mobile: changes.mobile ? normalizeMobile(changes.mobile) : customers[idx].mobile,
      alternativeMobile:
        changes.alternativeMobile !== undefined
          ? changes.alternativeMobile
            ? normalizeMobile(changes.alternativeMobile)
            : undefined
          : customers[idx].alternativeMobile,
      updatedAt: new Date().toISOString(),
    };

    saveExtMetaEntry(updated);
    customers[idx] = updated;
    saveCustomersToLocalCache(customers);

    if (isSupabaseConfigured && isValidUuid(id)) {
      persistCustomerUpdateToSupabase(updated).catch((err) => {
        console.warn('[customerService] Background update warning:', err.message);
      });
    }

    return updated;
  },

  delete(id: string): void {
    void this.deleteAsync(id).catch((err) => {
      console.warn('[customerService] Background delete warning:', err.message);
    });
  },

  findOrCreateFromOrder(info: {
    customerName: string;
    mobile: string;
    alternativeMobile?: string;
    notes?: string;
    preferredLanguage?: 'en' | 'ta';
  }): Customer {
    const norm = normalizeMobile(info.mobile);
    const existing = this.getByMobile(norm);
    if (existing) {
      if (info.customerName && (!existing.name || existing.name.length < info.customerName.length)) {
        this.update(existing.id, { name: info.customerName });
      }
      return existing;
    }

    return this.create({
      name: info.customerName.trim(),
      mobile: norm,
      alternativeMobile: info.alternativeMobile,
      preferredLanguage: info.preferredLanguage || 'ta',
      marketingConsent: false,
      notes: info.notes ? `Created from order. Notes: ${info.notes}` : undefined,
    });
  },

  getCustomerOrders(customerOrId: Customer | string, ordersList?: Order[]): Order[] {
    const targetCustomer =
      typeof customerOrId === 'string' ? this.getById(customerOrId) : customerOrId;
    const customerId = typeof customerOrId === 'string' ? customerOrId : customerOrId.id;
    const normPhone = targetCustomer
      ? normalizeMobile(targetCustomer.mobile)
      : !isValidUuid(customerId) && !customerId.startsWith('CUST-')
      ? normalizeMobile(customerId)
      : '';
    const isPhoneUnique = normPhone ? this.findMatchesByMobile(normPhone).length <= 1 : false;

    const allOrders = ordersList ?? orderService.getAll();
    return allOrders
      .filter((o) => {
        if (o.customerId && o.customerId === customerId) return true;
        // Include unlinked legacy orders ONLY when normalized phone uniquely belongs to this profile
        if (!o.customerId && normPhone && isPhoneUnique && normalizeMobile(o.mobile) === normPhone) {
          return true;
        }
        return false;
      })
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  },

  getCustomerMetrics(
    customerOrId: Customer | string,
    ordersList?: Order[]
  ): {
    orderCount: number;
    activeOrderCount: number;
    cancelledOrderCount: number;
    totalSpent: number;
    totalPaid: number;
    balanceDue: number;
    lastOrderDate: string | null;
  } {
    const orders = this.getCustomerOrders(customerOrId, ordersList);
    const activeOrders = orders.filter((o) => o.status !== 'Cancelled');
    const cancelledOrders = orders.filter((o) => o.status === 'Cancelled');

    let totalSpent = 0;
    let totalPaid = 0;
    let balanceDue = 0;

    orders.forEach((o) => {
      const s = calculateOrderPaymentSummary(o.totalAmount, o.payments);
      totalPaid += s.totalPaid;
      if (o.status !== 'Cancelled') {
        totalSpent += s.totalAmount;
        balanceDue += s.balanceDue;
      }
    });

    const dateSource = activeOrders.length > 0 ? activeOrders : orders;
    const lastOrderDate =
      dateSource.length > 0
        ? dateSource[0].orderDate || dateSource[0].createdAt.split('T')[0]
        : null;

    return {
      orderCount: activeOrders.length,
      activeOrderCount: activeOrders.length,
      cancelledOrderCount: cancelledOrders.length,
      totalSpent,
      totalPaid,
      balanceDue,
      lastOrderDate,
    };
  },
};

// Initial background sync (authenticated sessions only)
if (typeof window !== 'undefined' && isSupabaseConfigured) {
  setTimeout(() => {
    customerService.syncFromSupabase().catch(() => {});
  }, 1000);
}
