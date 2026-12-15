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
import { calculateOrderPaymentSummary } from '../utils/paymentCalculations';
import { supabase, isSupabaseConfigured, hasAuthenticatedSession } from '../lib/supabase';

const CUSTOMERS_KEY = 'annapoorna_customers';
const CUSTOMER_COUNTER_KEY = 'annapoorna_customer_counter';
const CUSTOMER_EXT_META_KEY = 'kanchi_customer_ext_v1';
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  created_at?: string;
  updated_at?: string;
}

function mapRowToCustomer(row: SupabaseCustomerRow, extMap: Record<string, CustomerExtMeta> = getExtMetaMap()): Customer {
  const id = String(row.id);
  const ext = extMap[id];
  const rawPhone = row.phone || row.mobile || '';
  const rawAltPhone = row.alternate_phone || row.alternative_mobile || '';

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
  const mapped = dbRows.map((r) => mapRowToCustomer(r, extMap));
  return { rows: mapped, fetched: true };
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

  async deleteAsync(id: string): Promise<void> {
    if (isSupabaseConfigured && isValidUuid(id)) {
      const { error } = await supabase.from('customers').delete().eq('id', id);
      if (error) {
        console.error('[customerService] Supabase customer delete failed:', error);
        throw new Error(`Failed to delete customer from Supabase: ${error.message}`);
      }
    }
    const customers = this.getAll().filter((c) => c.id !== id);
    saveCustomersToLocalCache(customers);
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
    totalSpent: number;
    totalPaid: number;
    balanceDue: number;
    lastOrderDate: string | null;
  } {
    const orders = this.getCustomerOrders(customerOrId, ordersList);
    let totalSpent = 0;
    let totalPaid = 0;
    let balanceDue = 0;
    orders.forEach((o) => {
      const s = calculateOrderPaymentSummary(o.totalAmount, o.payments);
      totalSpent += s.totalAmount;
      totalPaid += s.totalPaid;
      balanceDue += s.balanceDue;
    });
    const lastOrderDate =
      orders.length > 0 ? orders[0].orderDate || orders[0].createdAt.split('T')[0] : null;

    return {
      orderCount: orders.length,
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
