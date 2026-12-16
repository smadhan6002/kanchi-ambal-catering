/**
 * orderService — Order persistence with Supabase production backend & local storage fallback.
 * Keeps orders, items, food quantities, and payment history synchronized authoritatively.
 */
import type { Order, OrderPayment, OrderStatus, PaymentMethod, PaymentStatus } from '../types/admin';
import { supabase, isSupabaseConfigured, hasAuthenticatedSession } from '../lib/supabase';
import {
  calculateOrderPaymentSummary,
  getOrderBalanceDue,
  getOrderPaymentStatus,
  getOrderTotalPaid,
  getValidOrderPayments,
  normalizePaymentStatus,
  roundCurrency,
  validatePaymentEntry,
  type OrderPaymentSummary,
} from '../utils/paymentCalculations';
import {
  paymentService,
  syncOrderSummaryColumns,
} from './paymentService';
import { dishService } from './dishService';
import { resolveDishCategoryId } from '../utils/foodLocalization';
import { customerService, isValidUuid } from './customerService';
import { fetchVerifiedSiteSetting, upsertVerifiedSiteSetting } from './settingsService';
import { emitAdminDataUpdated } from '../utils/adminSync';

const unavailableOrderRpcs = new Set<string>();

const ORDERS_KEY = 'annapoorna_orders';
const ORDER_COUNTER_KEY = 'annapoorna_order_counter';
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function getCounter(): number {
  return parseInt(localStorage.getItem(ORDER_COUNTER_KEY) || '0', 10);
}

function persistOrderCounter(orderNumber?: string): void {
  const m = String(orderNumber || '').match(/^ORD-(\d+)$/i);
  if (!m) return;
  const parsed = parseInt(m[1], 10);
  if (Number.isNaN(parsed)) return;
  try {
    const current = getCounter();
    if (parsed > current) {
      localStorage.setItem(ORDER_COUNTER_KEY, String(parsed));
    }
  } catch {
    // ignore storage errors
  }
}

function generateOrderId(existingOrders: Order[] = []): string {
  let counter = getCounter();
  for (const o of existingOrders) {
    for (const candidate of [o.orderNumber, o.id]) {
      if (candidate && candidate.startsWith('ORD-')) {
        const parsed = parseInt(candidate.replace('ORD-', ''), 10);
        if (!isNaN(parsed) && parsed > counter) {
          counter = parsed;
        }
      }
    }
  }

  let next = counter + 1;
  let candidate = `ORD-${String(next).padStart(4, '0')}`;
  while (existingOrders.some((o) => o.orderNumber === candidate || o.id === candidate)) {
    next++;
    candidate = `ORD-${String(next).padStart(4, '0')}`;
  }

  return candidate;
}

/**
 * Returns only valid recorded payments for an order.
 * Never fabricates synthetic Cash payments from balance fields.
 */
export function normalizeOrderPayments(order: Order): OrderPayment[] {
  return getValidOrderPayments(order);
}

export { getOrderTotalPaid, getOrderBalanceDue, getOrderPaymentStatus, normalizePaymentStatus };

function applySummaryToOrder(
  order: Order,
  totalAmountInput: number,
  paymentsInput: OrderPayment[]
): { order: Order; summary: OrderPaymentSummary } {
  const summary = calculateOrderPaymentSummary(totalAmountInput, paymentsInput);
  const updated: Order = {
    ...order,
    totalAmount: summary.totalAmount,
    advanceAmount: summary.totalPaid,
    balancePaid: 0,
    payments: summary.payments,
    paymentStatus: summary.paymentStatus,
  };
  return { order: updated, summary };
}

interface SupabaseOrderRow {
  id: string;
  order_number?: string | null;
  customer_id?: string | null;
  customer_name: string;
  phone?: string | null;
  mobile?: string | null;
  alternative_mobile?: string | null;
  order_source?: string | null;
  catering_location?: string | null;
  event_address?: string | null;
  city?: string | null;
  pin_code?: string | null;
  landmark?: string | null;
  event_type?: string | null;
  order_date?: string | null;
  delivery_date?: string | null;
  delivery_time?: string | null;
  guest_count?: number | null;
  food_quantity?: number | null;
  quantity_unit?: string | null;
  food_quantities?: unknown;
  total_amount?: number | null;
  advance_amount?: number | null;
  paid_amount?: number | null;
  balance_amount?: number | null;
  balance_paid?: number | null;
  payment_status?: string | null;
  order_status?: string | null;
  payments?: unknown;
  status?: string | null;
  kitchen_sheet_status?: string | null;
  notes?: string | null;
  admin_notes?: string | null;
  is_archived?: boolean | null;
  cancelled_at?: string | null;
  cancellation_reason?: string | null;
  is_test_order?: boolean | null;
  invoice_generated?: boolean | null;
  created_at?: string;
  updated_at?: string;
}

export interface OrderDeletionSafety {
  orderId: string;
  orderNumber: string;
  customerId?: string;
  customerName: string;
  orderStatus: OrderStatus;
  paymentStatus: string;
  isArchived: boolean;
  isTestOrder?: boolean;
  itemsCount: number;
  paymentCount: number;
  paidAmount: number;
  activeInvoiceCount: number;
  draftOrVoidInvoiceCount: number;
  invoiceCount: number;
  canHardDelete: boolean;
  canTestCleanup: boolean;
  recommendedAction: 'hard_delete' | 'cancel_or_void_first';
}

export interface OrderDeleteResult {
  mode: 'hard_delete' | 'cancel_archive' | 'cancel' | 'archive' | 'restore';
  orderId: string;
  orderNumber: string;
  deleted: boolean;
  archived: boolean;
  deletedItemsCount?: number;
  deletedInvoicesCount?: number;
  deletedPaymentsCount?: number;
}

interface PackedItemMeta {
  i: number;
  dishId?: string;
  categoryId?: string;
  notes?: string;
}

function safeEncode(val: string): string {
  return encodeURIComponent(val);
}

function safeDecode(val: string): string {
  try {
    return decodeURIComponent(val);
  } catch {
    return val;
  }
}

function sanitizeTagValue(val: string): string {
  return val.replace(/\[/g, '(').replace(/\]/g, ')').trim();
}

function parsePackedNotes(notesStr?: string | null): {
  cateringLocation: string;
  eventAddress: string;
  city: string;
  pinCode: string;
  landmark: string;
  eventType: string;
  orderSource: string;
  deliveryTime: string;
  alternativeMobile: string;
  adminNotes: string;
  kitchenSheetStatus: string;
  isArchived: boolean;
  isTestOrder: boolean;
  cancellationReason: string;
  itemMeta: PackedItemMeta[];
  cleanNotes: string;
} {
  let cateringLocation = '';
  let eventAddress = '';
  let city = '';
  let pinCode = '';
  let landmark = '';
  let eventType = '';
  let orderSource = 'Website';
  let deliveryTime = '';
  let alternativeMobile = '';
  let adminNotes = '';
  let kitchenSheetStatus = '';
  let isArchived = false;
  let isTestOrder = false;
  let cancellationReason = '';
  let itemMeta: PackedItemMeta[] = [];
  let cleanNotes = notesStr || '';

  if (cleanNotes) {
    const extractTag = (tag: string): string => {
      const rx = new RegExp(`\\[${tag}:\\s*([^\\]]*)\\]`, 'i');
      const m = cleanNotes.match(rx);
      if (m) {
        cleanNotes = cleanNotes.replace(m[0], '').trim();
        return m[1].trim();
      }
      return '';
    };

    cateringLocation = extractTag('Venue');
    eventAddress = extractTag('Address');
    city = extractTag('City');
    pinCode = extractTag('PIN');
    landmark = extractTag('Landmark');
    eventType = extractTag('Event');
    const extractedSrc = extractTag('Source');
    if (extractedSrc) orderSource = extractedSrc;
    deliveryTime = extractTag('Time');
    alternativeMobile = extractTag('AltPhone');
    const rawAdmin = extractTag('AdminNotes');
    if (rawAdmin) adminNotes = safeDecode(rawAdmin);
    kitchenSheetStatus = extractTag('Kitchen');
    isArchived = extractTag('Archived').toLowerCase() === 'true';
    isTestOrder = extractTag('TestOrder').toLowerCase() === 'true';
    const rawCancelReason = extractTag('CancelReason');
    if (rawCancelReason) cancellationReason = safeDecode(rawCancelReason);
    const rawItemMeta = extractTag('ItemMeta');
    if (rawItemMeta) {
      try {
        const parsed = JSON.parse(safeDecode(rawItemMeta));
        if (Array.isArray(parsed)) itemMeta = parsed;
      } catch {
        // Ignore malformed legacy metadata
      }
    }

    // Check pipe format fallback: Address: ... | Event: ... | Source: ...
    if (cleanNotes.includes('Address:') || cleanNotes.includes('Event:') || cleanNotes.includes('Source:')) {
      const parts = cleanNotes.split(' | ');
      const remaining: string[] = [];
      parts.forEach((p) => {
        if (p.startsWith('Address:') && !eventAddress) {
          eventAddress = p.replace('Address:', '').trim();
        } else if (p.startsWith('Event:') && !eventType) {
          eventType = p.replace('Event:', '').trim();
        } else if (p.startsWith('Source:')) {
          orderSource = p.replace('Source:', '').trim();
        } else {
          remaining.push(p);
        }
      });
      cleanNotes = remaining.join(' | ');
    }
  }

  return {
    cateringLocation,
    eventAddress,
    city,
    pinCode,
    landmark,
    eventType,
    orderSource,
    deliveryTime,
    alternativeMobile,
    adminNotes,
    kitchenSheetStatus,
    isArchived,
    isTestOrder,
    cancellationReason,
    itemMeta,
    cleanNotes,
  };
}

function packOrderNotes(order: {
  cateringLocation?: string;
  eventAddress?: string;
  city?: string;
  pinCode?: string;
  landmark?: string;
  eventType?: string;
  orderSource?: string;
  deliveryTime?: string;
  alternativeMobile?: string;
  adminNotes?: string;
  kitchenSheetStatus?: string;
  isArchived?: boolean;
  isTestOrder?: boolean;
  cancellationReason?: string;
  items?: Order['items'];
}, cleanNotes: string): string {
  const tokens: string[] = [];
  if (order.cateringLocation?.trim()) tokens.push(`[Venue: ${sanitizeTagValue(order.cateringLocation)}]`);
  if (order.eventAddress?.trim()) tokens.push(`[Address: ${sanitizeTagValue(order.eventAddress)}]`);
  if (order.city?.trim()) tokens.push(`[City: ${sanitizeTagValue(order.city)}]`);
  if (order.pinCode?.trim()) tokens.push(`[PIN: ${sanitizeTagValue(order.pinCode)}]`);
  if (order.landmark?.trim()) tokens.push(`[Landmark: ${sanitizeTagValue(order.landmark)}]`);
  if (order.eventType?.trim()) tokens.push(`[Event: ${sanitizeTagValue(order.eventType)}]`);
  if (order.orderSource?.trim()) tokens.push(`[Source: ${sanitizeTagValue(order.orderSource)}]`);
  if (order.deliveryTime?.trim()) tokens.push(`[Time: ${sanitizeTagValue(order.deliveryTime)}]`);
  if (order.alternativeMobile?.trim()) tokens.push(`[AltPhone: ${sanitizeTagValue(order.alternativeMobile)}]`);
  if (order.adminNotes?.trim()) tokens.push(`[AdminNotes: ${safeEncode(order.adminNotes.trim())}]`);
  if (order.kitchenSheetStatus && order.kitchenSheetStatus !== 'Not Prepared') {
    tokens.push(`[Kitchen: ${sanitizeTagValue(order.kitchenSheetStatus)}]`);
  }
  if (order.isArchived) {
    tokens.push('[Archived: true]');
  }
  if (order.isTestOrder) {
    tokens.push('[TestOrder: true]');
  }
  if (order.cancellationReason?.trim()) {
    tokens.push(`[CancelReason: ${safeEncode(order.cancellationReason.trim())}]`);
  }
  if (Array.isArray(order.items) && order.items.length > 0) {
    const compactMeta: PackedItemMeta[] = [];
    order.items.forEach((it, idx) => {
      const catId = resolveDishCategoryId(it.dishId, it.dishName, it.categoryId);
      const hasCustomNote = Boolean(it.notes && it.notes.trim());
      const hasCustomCat = Boolean(catId && catId !== 'starters');
      const hasDishId = Boolean(it.dishId);
      if (hasCustomNote || hasCustomCat || hasDishId) {
        compactMeta.push({
          i: idx,
          ...(hasDishId ? { dishId: it.dishId } : {}),
          ...(hasCustomCat ? { categoryId: catId } : {}),
          ...(hasCustomNote ? { notes: it.notes!.trim() } : {}),
        });
      }
    });
    if (compactMeta.length > 0) {
      tokens.push(`[ItemMeta: ${safeEncode(JSON.stringify(compactMeta))}]`);
    }
  }
  const extra = cleanNotes.trim();
  return [...tokens, ...(extra ? [extra] : [])].join(' ').trim();
}

function hasCachedInvoiceForOrder(orderUuid: string, orderNumber?: string): boolean {
  try {
    if (typeof localStorage === 'undefined') return false;
    const raw = JSON.parse(localStorage.getItem('annapoorna_invoices') || '[]') as Array<{
      orderId?: string;
      orderNumber?: string;
    }>;
    return raw.some(
      (inv) =>
        inv.orderId === orderUuid ||
        (orderNumber ? inv.orderId === orderNumber || inv.orderNumber === orderNumber : false)
    );
  } catch {
    return false;
  }
}

function mergeItemMeta(
  items: Order['items'],
  metaList: PackedItemMeta[]
): Order['items'] {
  if (!metaList || metaList.length === 0) return items;
  return items.map((it, idx) => {
    const m = metaList.find((x) => x.i === idx);
    if (!m) return it;
    const resolvedDishId = m.dishId || it.dishId;
    return {
      ...it,
      dishId: resolvedDishId,
      categoryId: resolveDishCategoryId(resolvedDishId, it.dishName, m.categoryId || it.categoryId),
      notes: it.notes || m.notes || undefined,
    };
  });
}

function buildVerifiedOrderItemRows(orderUuid: string, items: Order['items']): Array<Record<string, any>> {
  return items.map((it) => {
    const qty =
      it.quantity !== undefined && it.quantity !== null && Number(it.quantity) > 0
        ? Math.round(Number(it.quantity) * 1000) / 1000
        : null;
    const unitPrice = it.price !== undefined && it.price !== null && Number(it.price) > 0 ? Number(it.price) : 0;
    const subtotal = qty !== null && unitPrice > 0 ? roundCurrency(qty * unitPrice) : 0;
    const safeDishId =
      isValidUuid(it.dishId) && dishService.hasSupabaseDishId(it.dishId) ? it.dishId : null;
    return {
      order_id: orderUuid,
      dish_id: safeDishId,
      dish_name: it.dishName,
      quantity: qty,
      unit: it.unit || null,
      price: unitPrice,
      subtotal,
    };
  });
}

function mapRowToOrder(row: SupabaseOrderRow): { order: Order; itemMeta: PackedItemMeta[] } {
  const rawPayments = Array.isArray(row.payments) ? (row.payments as OrderPayment[]) : [];
  const validPayments = getValidOrderPayments(rawPayments);
  const summary = calculateOrderPaymentSummary(Number(row.total_amount) || 0, validPayments);
  const parsed = parsePackedNotes(row.notes);

  const normalizeField = (val?: string | null) => {
    const trimmed = (val || '').trim();
    return trimmed && trimmed.toLowerCase() !== 'not specified' ? trimmed : '';
  };

  const cateringLocation = normalizeField(row.catering_location) || normalizeField(parsed.cateringLocation) || undefined;
  const eventAddress = normalizeField(row.event_address) || normalizeField(parsed.eventAddress) || '';
  const city = normalizeField(row.city) || normalizeField(parsed.city) || undefined;
  const pinCode = normalizeField(row.pin_code) || normalizeField(parsed.pinCode) || undefined;
  const landmark = normalizeField(row.landmark) || normalizeField(parsed.landmark) || undefined;
  const eventType = normalizeField(row.event_type) || normalizeField(parsed.eventType) || undefined;
  const orderSource = (row.order_source || parsed.orderSource || 'Website') as Order['orderSource'];
  const deliveryTime = normalizeField(row.delivery_time) || normalizeField(parsed.deliveryTime) || undefined;
  const alternativeMobile = normalizeField(row.alternative_mobile) || normalizeField(parsed.alternativeMobile) || undefined;
  const adminNotes = normalizeField(row.admin_notes) || parsed.adminNotes || undefined;
  const kitchenSheetStatus = (row.kitchen_sheet_status ||
    parsed.kitchenSheetStatus ||
    'Not Prepared') as Order['kitchenSheetStatus'];
  const notes = parsed.cleanNotes;

  const orderNum =
    row.order_number ||
    (row.id && row.id.startsWith('ORD-') ? row.id : `ORD-${String(row.id).slice(0, 4).toUpperCase()}`);

  const order: Order = {
    id: row.id,
    orderNumber: orderNum,
    customerId: row.customer_id || undefined,
    customerName: row.customer_name || 'Customer',
    mobile: row.mobile || row.phone || '',
    alternativeMobile,
    orderSource,
    cateringLocation,
    eventAddress,
    city,
    pinCode,
    landmark,
    eventType,
    orderDate: row.order_date || row.delivery_date || new Date().toISOString().split('T')[0],
    deliveryTime,
    guestCount: row.guest_count !== null && row.guest_count !== undefined ? Number(row.guest_count) : null,
    items: [], // Will be filled from order_items + itemMeta
    foodQuantities: Array.isArray(row.food_quantities) ? row.food_quantities : undefined,
    totalAmount: summary.totalAmount,
    advanceAmount: summary.totalPaid,
    balancePaid: 0,
    payments: summary.payments,
    paymentStatus: summary.paymentStatus,
    status: (row.status || row.order_status || 'Pending') as OrderStatus,
    kitchenSheetStatus,
    notes,
    adminNotes,
    isArchived: Boolean(row.is_archived) || parsed.isArchived || undefined,
    cancelledAt: row.cancelled_at || undefined,
    cancellationReason: normalizeField(row.cancellation_reason) || parsed.cancellationReason || undefined,
    isTestOrder: Boolean(row.is_test_order) || parsed.isTestOrder || undefined,
    recordedAdvanceFallback:
      Number(row.advance_amount || 0) > 0 ? roundCurrency(Number(row.advance_amount)) : undefined,
    invoiceGenerated: Boolean(row.invoice_generated) || hasCachedInvoiceForOrder(row.id, orderNum),
    createdAt: row.created_at || new Date().toISOString(),
    updatedAt: row.updated_at || undefined,
  };

  return { order, itemMeta: parsed.itemMeta };
}

function generateUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * Maps an `Order` strictly to the 16 verified columns of `public.orders`:
 * id, order_number, customer_id, customer_name, phone, delivery_date, guest_count,
 * food_quantity, quantity_unit, total_amount, advance_amount, balance_amount,
 * payment_status, order_status, notes, created_at.
 */
function mapOrderToRow(order: Order, orderUuid: string, orderNumber: string): Record<string, any> {
  const combinedNotes = packOrderNotes(order, order.notes || '');
  const summary = calculateOrderPaymentSummary(order.totalAmount, order.payments);
  const firstQuantifiedItem = (order.items || []).find(
    (it) => it.quantity !== undefined && it.quantity !== null && Number(it.quantity) > 0
  );

  return {
    id: orderUuid,
    order_number: orderNumber,
    customer_id: order.customerId && isValidUuid(order.customerId) ? order.customerId : null,
    customer_name: order.customerName,
    phone: order.mobile,
    delivery_date: order.orderDate,
    guest_count: order.guestCount ?? null,
    food_quantity: firstQuantifiedItem ? Number(firstQuantifiedItem.quantity) : null,
    quantity_unit: firstQuantifiedItem?.unit || null,
    total_amount: summary.totalAmount,
    advance_amount: summary.totalPaid,
    balance_amount: summary.balanceDue,
    payment_status: summary.paymentStatus,
    order_status: order.status || 'Pending',
    notes: combinedNotes,
    created_at: order.createdAt,
  };
}

function mapDbOrderItemRow(it: any): Order['items'][number] {
  const rawQty =
    it.quantity !== null && it.quantity !== undefined && it.quantity !== ''
      ? Number(it.quantity)
      : undefined;
  return {
    dishId: it.dish_id || it.dish_name,
    dishName: it.dish_name,
    categoryId: resolveDishCategoryId(it.dish_id, it.dish_name, it.category_id),
    quantity: rawQty !== undefined && !Number.isNaN(rawQty) && rawQty > 0 ? rawQty : undefined,
    unit: it.unit || undefined,
    notes: it.notes || undefined,
    price: it.price !== undefined && it.price !== null ? Number(it.price) : undefined,
  };
}

function isUniqueOrderNumberError(
  error: { code?: string; message?: string; details?: string } | null | undefined
): boolean {
  if (!error) return false;
  const code = String(error.code || '');
  const msg = `${error.message || ''} ${error.details || ''}`.toLowerCase();
  return code === '23505' || msg.includes('duplicate key') || msg.includes('unique constraint') || msg.includes('409');
}

function formatSupabaseError(
  prefix: string,
  err: { code?: string; message?: string; details?: string; hint?: string } | null | undefined
): Error {
  if (!err) return new Error(prefix);
  const codePart = err.code ? ` (${err.code})` : '';
  const detailsPart = err.details ? ` — ${err.details}` : '';
  const hintPart = err.hint ? ` [Hint: ${err.hint}]` : '';
  return new Error(`${prefix}${codePart}: ${err.message || 'Database error'}${detailsPart}${hintPart}`);
}

async function fetchDbOrderNumbers(): Promise<string[]> {
  if (!isSupabaseConfigured || !(await hasAuthenticatedSession())) return [];
  try {
    const { data, error } = await supabase.from('orders').select('order_number');
    if (error || !Array.isArray(data)) return [];
    return data.map((r) => String(r.order_number || '')).filter(Boolean);
  } catch {
    return [];
  }
}

function computeNextOrderNumberFromPool(existingOrders: Order[], extraNumbers: string[] = [], offset = 0): string {
  let maxSeq = getCounter();
  const candidates: string[] = [...extraNumbers];
  existingOrders.forEach((o) => {
    if (o.orderNumber) candidates.push(o.orderNumber);
    if (o.id) candidates.push(o.id);
  });

  for (const c of candidates) {
    const m = String(c || '').match(/^ORD-(\d+)$/i);
    if (m) {
      const parsed = parseInt(m[1], 10);
      if (!Number.isNaN(parsed) && parsed > maxSeq) maxSeq = parsed;
    }
  }

  const next = maxSeq + 1 + offset;
  return `ORD-${String(next).padStart(4, '0')}`;
}

export interface CreateManualOrderInput {
  customerId?: string;
  customerName: string;
  mobile: string;
  alternativeMobile?: string;
  preferredLanguage?: 'en' | 'ta';
  orderSource: Order['orderSource'];
  cateringLocation?: string;
  eventAddress: string;
  city?: string;
  pinCode?: string;
  landmark?: string;
  eventType?: string;
  orderDate: string;
  deliveryTime?: string;
  guestCount: number | null;
  items: Order['items'];
  foodQuantities?: Order['foodQuantities'];
  totalAmount: number;
  payments?: Array<Omit<OrderPayment, 'id'>>;
  status: OrderStatus;
  notes: string;
  adminNotes?: string;
  simulateFailureAfterOrderInsert?: boolean; // Optional diagnostic flag
}

export const orderService = {
  /**
   * Synchronizes orders and items directly from Supabase (paginated to prevent truncation)
   */
  async syncFromSupabase(): Promise<Order[]> {
    if (!(await hasAuthenticatedSession())) return this.getAll();

    try {
      const PAGE_SIZE = 500;
      const orderRows: SupabaseOrderRow[] = [];
      let from = 0;
      while (true) {
        const { data: pageRows, error: ordErr } = await supabase
          .from('orders')
          .select('*')
          .order('created_at', { ascending: false })
          .range(from, from + PAGE_SIZE - 1);

        if (ordErr) {
          console.warn('Failed to load orders from Supabase:', ordErr.message);
          return this.getAll();
        }
        if (!pageRows || pageRows.length === 0) break;
        orderRows.push(...(pageRows as SupabaseOrderRow[]));
        if (pageRows.length < PAGE_SIZE) break;
        from += PAGE_SIZE;
      }

      if (Array.isArray(orderRows)) {
        const itemsByOrderId: Record<string, Order['items']> = {};
        let paymentsByOrderId: Record<string, OrderPayment[]> = {};
        let paymentsQuerySucceeded = false;

        if (orderRows.length > 0) {
          const orderIds = orderRows.map((r) => r.id);

          // Fetch items in chunks to support large order sets cleanly
          const CHUNK = 200;
          for (let i = 0; i < orderIds.length; i += CHUNK) {
            const sliceIds = orderIds.slice(i, i + CHUNK);
            const { data: itemRows } = await supabase
              .from('order_items')
              .select('*')
              .in('order_id', sliceIds);

            if (Array.isArray(itemRows)) {
              itemRows.forEach((it) => {
                if (!itemsByOrderId[it.order_id]) itemsByOrderId[it.order_id] = [];
                itemsByOrderId[it.order_id].push(mapDbOrderItemRow(it));
              });
            }
          }

          // Fetch payments via centralized paymentService (never fails on null created_at)
          try {
            paymentsByOrderId = await paymentService.fetchPaymentsForOrders(orderIds);
            paymentsQuerySucceeded = true;
          } catch (payErr) {
            console.error('[orderService] Failed to load payments in sync:', payErr);
          }
        }

        const localOrders = this.getAll();
        const localMap = new Map(localOrders.map((o) => [o.orderNumber || o.id, o]));

        const mappedOrders: Order[] = orderRows.map((row) => {
          const { order: ord, itemMeta } = mapRowToOrder(row);
          const dbItems = itemsByOrderId[ord.id] || (ord.orderNumber ? itemsByOrderId[ord.orderNumber] : null);
          const localMatch = localMap.get(ord.orderNumber || ord.id);
          const resolvedItems = (dbItems && dbItems.length > 0) ? dbItems : (localMatch?.items || []);
          ord.items = mergeItemMeta(resolvedItems, itemMeta);

          // Never assume zero payments when the payments query failed
          const authoritativePayments = paymentsQuerySucceeded
            ? (paymentsByOrderId[ord.id] || [])
            : (localMatch?.payments?.length ? localMatch.payments : getValidOrderPayments(ord.payments));

          return applySummaryToOrder(ord, ord.totalAmount, authoritativePayments).order;
        });

        // Store latest in local cache
        localStorage.setItem(ORDERS_KEY, JSON.stringify(mappedOrders));
        return mappedOrders;
      }
    } catch (err) {
      console.warn('Order sync error:', err);
    }
    return this.getAll();
  },

  getAll(): Order[] {
    try {
      const raw = JSON.parse(localStorage.getItem(ORDERS_KEY) || '[]') as Order[];
      return raw.map((order) => applySummaryToOrder(order, order.totalAmount, order.payments || []).order);
    } catch {
      return [];
    }
  },

  getById(id: string): Order | undefined {
    return this.getAll().find((o) => o.id === id || o.orderNumber === id);
  },

  /**
   * Transactional Admin Manual Order creation with automatic customer linking/creation,
   * multi-payment persistence, conflict-safe numbering, and compensating rollback on failure.
   */
  async createManualOrder(input: CreateManualOrderInput): Promise<Order> {
    const cleanName = input.customerName.trim();
    const normMobile = input.mobile.replace(/\D/g, '').slice(-10);
    if (!cleanName) throw new Error('Customer Name is required.');
    if (normMobile.length < 10) throw new Error('A valid 10-digit mobile number is required.');
    if (!input.orderDate) throw new Error('Delivery / Function Date is required.');
    if (!Array.isArray(input.items) || input.items.length === 0) {
      throw new Error('Please select at least one dish.');
    }

    for (const item of input.items) {
      if (item.quantity === undefined || item.quantity === null || Number(item.quantity) <= 0 || !Number.isFinite(Number(item.quantity))) {
        throw new Error(`Please enter a valid positive quantity for "${item.dishName}".`);
      }
    }

    const cleanTotal = roundCurrency(input.totalAmount);
    if (isNaN(cleanTotal) || cleanTotal < 0) {
      throw new Error('Total Amount must be ₹0 or greater.');
    }

    const paymentEntries = (input.payments || [])
      .filter((p) => p && roundCurrency(p.amount) > 0)
      .map((p) => ({
        ...p,
        amount: roundCurrency(p.amount),
        date: p.date || new Date().toISOString().split('T')[0],
        method: p.method || 'UPI',
      }));

    // Validate all payment entries sequentially before any DB mutation
    const simulatedRunning: OrderPayment[] = [];
    for (const p of paymentEntries) {
      const check = validatePaymentEntry({
        amount: p.amount,
        date: p.date,
        method: p.method,
        transactionRef: p.transactionRef,
        note: p.note,
        totalAmount: cleanTotal,
        existingPayments: simulatedRunning,
      });
      if (!check.valid) {
        throw new Error(check.errorEn || 'Invalid initial payment entry.');
      }
      simulatedRunning.push({ ...p, id: `sim-${simulatedRunning.length}` });
    }

    const normalizedItems: Order['items'] = input.items.map((it) => ({
      ...it,
      categoryId: resolveDishCategoryId(it.dishId, it.dishName, it.categoryId),
      quantity: Math.round(Number(it.quantity) * 1000) / 1000,
      unit: it.unit || 'Pieces',
      notes: it.notes?.trim() || undefined,
    }));

    const combinedAddress = [
      input.cateringLocation?.trim(),
      input.eventAddress?.trim(),
      input.city?.trim(),
      input.pinCode?.trim(),
    ]
      .filter(Boolean)
      .join(', ');

    if (isSupabaseConfigured) {
      if (!(await hasAuthenticatedSession())) {
        throw new Error('Admin session expired or unauthorized. Please sign in again before saving the order.');
      }

      const packedNotes = packOrderNotes(
        {
          cateringLocation: input.cateringLocation,
          eventAddress: input.eventAddress,
          city: input.city,
          pinCode: input.pinCode,
          landmark: input.landmark,
          eventType: input.eventType,
          orderSource: input.orderSource || 'Phone Call',
          deliveryTime: input.deliveryTime,
          alternativeMobile: input.alternativeMobile,
          adminNotes: input.adminNotes,
          kitchenSheetStatus: 'Not Prepared',
          items: normalizedItems,
        },
        input.notes || ''
      );

      // 1. Try single-transaction atomic PostgreSQL RPC when deployed (`create_manual_order`)
      if (!input.simulateFailureAfterOrderInsert && !unavailableOrderRpcs.has('create_manual_order')) {
        try {
          const rpcPayload = {
            customer_id: input.customerId && isValidUuid(input.customerId) ? input.customerId : null,
            customer_name: cleanName,
            phone: normMobile,
            alternative_mobile: input.alternativeMobile || null,
            preferred_language: input.preferredLanguage || 'ta',
            order_source: input.orderSource || 'Phone Call',
            catering_location: input.cateringLocation?.trim() || null,
            event_address: input.eventAddress?.trim() || null,
            city: input.city?.trim() || null,
            pin_code: input.pinCode?.trim() || null,
            landmark: input.landmark?.trim() || null,
            event_type: input.eventType?.trim() || null,
            delivery_date: input.orderDate,
            guest_count: input.guestCount ?? null,
            order_status: input.status || 'Confirmed',
            total_amount: cleanTotal,
            notes: packedNotes,
            items: normalizedItems.map((it) => ({
              dish_id: isValidUuid(it.dishId) && dishService.hasSupabaseDishId(it.dishId) ? it.dishId : null,
              dish_name: it.dishName,
              category_id: it.categoryId,
              quantity: it.quantity,
              unit: it.unit || null,
              notes: it.notes || null,
              price: it.price || 0,
            })),
            payments: paymentEntries.map((p) => ({
              amount: p.amount,
              method: p.method,
              date: `${p.date}T00:00:00.000Z`,
              transaction_reference: p.transactionRef?.trim() || null,
              note: p.note?.trim() || null,
            })),
          };

          const { data: rpcRes, error: rpcErr } = await supabase.rpc('create_manual_order', {
            payload: rpcPayload,
          });

          if (!rpcErr && rpcRes && rpcRes.success && rpcRes.order_id) {
            const [{ order: freshOrder }] = await Promise.all([
              this.getFreshOrderWithPayments(String(rpcRes.order_id)),
              customerService.syncFromSupabase().catch(() => []),
            ]);
            return freshOrder;
          }

          if (rpcErr) {
            if (
              rpcErr.code === 'PGRST202' ||
              rpcErr.code === '42883' ||
              String(rpcErr.message || '').includes('Could not find the function')
            ) {
              unavailableOrderRpcs.add('create_manual_order');
              console.warn('[orderService] create_manual_order RPC not yet deployed; executing compensated transactional save.');
            } else {
              console.error('[orderService] create_manual_order RPC failed:', {
                code: rpcErr.code,
                message: rpcErr.message,
                details: rpcErr.details,
                hint: rpcErr.hint,
              });
              throw formatSupabaseError('Failed to save manual order', rpcErr);
            }
          }
        } catch (rpcEx: any) {
          if (!unavailableOrderRpcs.has('create_manual_order')) {
            throw rpcEx instanceof Error ? rpcEx : new Error(String(rpcEx));
          }
        }
      }

      // 2. Compensated transactional save (Customer UUID -> Order -> Items -> Payments)
      let resolvedCustRes: { customer: ReturnType<typeof customerService.getAll>[number]; wasCreated: boolean } | null = null;
      let insertedOrderUuid: string | null = null;
      let insertedOrderItems = false;

      try {
        resolvedCustRes = await customerService.resolveCustomerForOrderAsync({
          customerId: input.customerId,
          customerName: cleanName,
          mobile: normMobile,
          alternativeMobile: input.alternativeMobile,
          address: combinedAddress || undefined,
          preferredLanguage: input.preferredLanguage || 'ta',
        });

        const localOrders = this.getAll();
        const dbNumbers = await fetchDbOrderNumbers();
        const nowIso = new Date().toISOString();
        const orderUuid = generateUuid();

        let savedOrderNumber = '';
        let createdOrderObj: Order | null = null;
        let lastOrderErr: any = null;

        for (let attempt = 0; attempt < 5; attempt++) {
          const candidateNum = computeNextOrderNumberFromPool(localOrders, dbNumbers, attempt);
          const draftOrder: Order = {
            id: orderUuid,
            orderNumber: candidateNum,
            customerId: resolvedCustRes.customer.id,
            customerName: cleanName,
            mobile: normMobile,
            alternativeMobile: input.alternativeMobile?.trim() || undefined,
            orderSource: input.orderSource || 'Phone Call',
            cateringLocation: input.cateringLocation?.trim() || undefined,
            eventAddress: input.eventAddress?.trim() || '',
            city: input.city?.trim() || undefined,
            pinCode: input.pinCode?.trim() || undefined,
            landmark: input.landmark?.trim() || undefined,
            eventType: input.eventType?.trim() || undefined,
            orderDate: input.orderDate,
            deliveryTime: input.deliveryTime?.trim() || undefined,
            guestCount: input.guestCount ?? null,
            items: normalizedItems,
            foodQuantities: input.foodQuantities,
            totalAmount: cleanTotal,
            advanceAmount: 0,
            balancePaid: 0,
            payments: [],
            paymentStatus: 'Unpaid',
            status: input.status || 'Confirmed',
            kitchenSheetStatus: 'Not Prepared',
            notes: input.notes.trim(),
            adminNotes: input.adminNotes?.trim() || undefined,
            createdAt: nowIso,
            invoiceGenerated: false,
          };

          const row = mapOrderToRow(draftOrder, orderUuid, candidateNum);
          const { data: ordData, error: ordErr } = await supabase
            .from('orders')
            .insert(row)
            .select('id, order_number')
            .single();

          if (!ordErr && ordData) {
            insertedOrderUuid = String(ordData.id);
            savedOrderNumber = String(ordData.order_number || candidateNum);
            createdOrderObj = { ...draftOrder, id: insertedOrderUuid, orderNumber: savedOrderNumber };
            lastOrderErr = null;
            break;
          }

          lastOrderErr = ordErr;
          if (isUniqueOrderNumberError(ordErr)) {
            console.warn(`[orderService] Order number ${candidateNum} conflicted (409), retrying sequence...`);
            dbNumbers.push(candidateNum);
            continue;
          }
          break;
        }

        if (lastOrderErr || !insertedOrderUuid || !createdOrderObj) {
          console.error('[orderService] Manual order insert failed:', {
            code: lastOrderErr?.code,
            message: lastOrderErr?.message,
            details: lastOrderErr?.details,
            hint: lastOrderErr?.hint,
          });
          throw formatSupabaseError('Failed to save order in Supabase', lastOrderErr);
        }

        if (input.simulateFailureAfterOrderInsert) {
          throw new Error('Simulated order_items persistence failure for atomicity check.');
        }

        // Insert order items strictly with verified schema columns
        const itemRows = buildVerifiedOrderItemRows(insertedOrderUuid, normalizedItems);
        const itemRes = await supabase.from('order_items').insert(itemRows);
        if (itemRes.error) {
          console.error('[orderService] Manual order items insert failed:', {
            code: itemRes.error.code,
            message: itemRes.error.message,
            details: itemRes.error.details,
            hint: itemRes.error.hint,
          });
          throw formatSupabaseError('Order items could not be saved in Supabase', itemRes.error);
        }
        insertedOrderItems = true;

        // Insert initial payments into public.payments and update order summary
        let latestPayments: OrderPayment[] = [];
        for (const p of paymentEntries) {
          const savedPay = await paymentService.insertPayment({
            orderUuid: insertedOrderUuid,
            totalAmount: cleanTotal,
            payment: {
              orderId: insertedOrderUuid,
              amount: p.amount,
              date: p.date,
              method: p.method,
              transactionRef: p.transactionRef,
              note: p.note,
            },
          });
          latestPayments = savedPay.payments;
        }

        const finalizedOrder = applySummaryToOrder(createdOrderObj, cleanTotal, latestPayments).order;

        // Commit both customer & order caches ONLY after full Supabase confirmation
        customerService.commitToLocalCache(resolvedCustRes.customer);
        persistOrderCounter(finalizedOrder.orderNumber);
        const updatedOrders = [
          finalizedOrder,
          ...localOrders.filter((o) => o.id !== finalizedOrder.id),
        ];
        localStorage.setItem(ORDERS_KEY, JSON.stringify(updatedOrders));

        return finalizedOrder;
      } catch (err) {
        // Compensating rollback so NO partial customer, order, item, or payment records remain
        if (insertedOrderUuid) {
          try { await supabase.from('payments').delete().eq('order_id', insertedOrderUuid); } catch {}
          if (insertedOrderItems) {
            try { await supabase.from('order_items').delete().eq('order_id', insertedOrderUuid); } catch {}
          }
          try { await supabase.from('orders').delete().eq('id', insertedOrderUuid); } catch {}
        }
        if (resolvedCustRes?.wasCreated) {
          try { await customerService.rollbackCreatedCustomerAsync(resolvedCustRes.customer.id); } catch {}
        }
        throw err;
      }
    }

    // Offline / non-Supabase fallback (e.g. unit/local mode)
    const resolvedOffline = await customerService.resolveCustomerForOrderAsync({
      customerId: input.customerId,
      customerName: cleanName,
      mobile: normMobile,
      alternativeMobile: input.alternativeMobile,
      address: combinedAddress || undefined,
      preferredLanguage: input.preferredLanguage || 'ta',
    });

    const localOrders = this.getAll();
    const orderNumber = generateOrderId(localOrders);
    const orderUuid = generateUuid();
    const savedPayments: OrderPayment[] = paymentEntries.map((p, idx) => ({
      ...p,
      id: `pay-${Date.now()}-${idx + 1}`,
      orderId: orderUuid,
      createdAt: new Date().toISOString(),
    }));

    const offlineOrder = applySummaryToOrder(
      {
        id: orderUuid,
        orderNumber,
        customerId: resolvedOffline.customer.id,
        customerName: cleanName,
        mobile: normMobile,
        alternativeMobile: input.alternativeMobile?.trim() || undefined,
        orderSource: input.orderSource || 'Phone Call',
        cateringLocation: input.cateringLocation?.trim() || undefined,
        eventAddress: input.eventAddress?.trim() || '',
        city: input.city?.trim() || undefined,
        pinCode: input.pinCode?.trim() || undefined,
        landmark: input.landmark?.trim() || undefined,
        eventType: input.eventType?.trim() || undefined,
        orderDate: input.orderDate,
        deliveryTime: input.deliveryTime?.trim() || undefined,
        guestCount: input.guestCount ?? null,
        items: normalizedItems,
        foodQuantities: input.foodQuantities,
        totalAmount: cleanTotal,
        payments: savedPayments,
        status: input.status || 'Confirmed',
        kitchenSheetStatus: 'Not Prepared',
        notes: input.notes.trim(),
        adminNotes: input.adminNotes?.trim() || undefined,
        createdAt: new Date().toISOString(),
        invoiceGenerated: false,
      },
      cleanTotal,
      savedPayments
    ).order;

    customerService.commitToLocalCache(resolvedOffline.customer);
    persistOrderCounter(offlineOrder.orderNumber);
    localOrders.unshift(offlineOrder);
    localStorage.setItem(ORDERS_KEY, JSON.stringify(localOrders));
    return offlineOrder;
  },

  async create(data: Omit<Order, 'id' | 'createdAt' | 'invoiceGenerated'>): Promise<Order> {
    const orders = this.getAll();
    const validPayments = getValidOrderPayments(data.payments || []);
    const initialSummary = calculateOrderPaymentSummary(data.totalAmount, validPayments);
    const isPublicWebsiteSubmission =
      (data.orderSource || 'Website') === 'Website' &&
      validPayments.length === 0 &&
      !(await hasAuthenticatedSession());

    const safeCustomerId =
      data.customerId && isValidUuid(data.customerId) ? data.customerId : undefined;

    const orderNumber = generateOrderId(orders);
    const orderUuid = generateUuid();

    const order: Order = {
      ...data,
      customerId: safeCustomerId,
      id: orderUuid,
      orderNumber,
      orderSource: data.orderSource || 'Website',
      createdAt: new Date().toISOString(),
      invoiceGenerated: false,
      totalAmount: initialSummary.totalAmount,
      advanceAmount: initialSummary.totalPaid,
      balancePaid: 0,
      payments: validPayments,
      paymentStatus: initialSummary.paymentStatus,
    };

    // 1. Primary permanent save to Supabase
    if (isSupabaseConfigured) {
      console.log(`[orderService] Persisting order ${orderNumber} (${orderUuid}) to Supabase...`);

      // Only use public anonymous submit_order RPC for website visitor enquiries
      if (isPublicWebsiteSubmission && !unavailableOrderRpcs.has('submit_order')) {
        try {
          const rpcPayload = {
            customer_name: data.customerName,
            mobile: data.mobile,
            alternative_mobile: data.alternativeMobile || null,
            catering_location: data.cateringLocation || null,
            event_address: data.eventAddress,
            city: data.city || null,
            pin_code: data.pinCode || null,
            landmark: data.landmark || null,
            event_type: data.eventType || 'Catering',
            order_date: data.orderDate,
            delivery_time: data.deliveryTime || null,
            guest_count: data.guestCount || null,
            notes: packOrderNotes(order, data.notes || ''),
            food_quantities: data.foodQuantities || [],
            items: (data.items || []).map((it) => ({
              dish_id: isValidUuid(it.dishId) && dishService.hasSupabaseDishId(it.dishId) ? it.dishId : null,
              dish_name: it.dishName,
              category_id: resolveDishCategoryId(it.dishId, it.dishName, it.categoryId),
              quantity:
                it.quantity !== undefined && it.quantity !== null && Number(it.quantity) > 0
                  ? Number(it.quantity)
                  : null,
              unit: it.unit || null,
              notes: it.notes || null,
              price: it.price || 0,
            })),
          };

          const { data: rpcRes, error: rpcErr } = await supabase.rpc('submit_order', { payload: rpcPayload });

          if (!rpcErr && rpcRes && rpcRes.success) {
            console.log(`[orderService] Order ${rpcRes.order_number} (${rpcRes.order_id}) created successfully via atomic RPC.`);
            const savedOrder: Order = applySummaryToOrder(
              {
                ...order,
                id: rpcRes.order_id,
                orderNumber: rpcRes.order_number,
                customerId: rpcRes.customer_id || safeCustomerId,
              },
              order.totalAmount,
              []
            ).order;
            orders.unshift(savedOrder);
            localStorage.setItem(ORDERS_KEY, JSON.stringify(orders));
            return savedOrder;
          } else if (rpcErr) {
            if (rpcErr.code === 'PGRST202' || rpcErr.code === '42883' || rpcErr.code === '42703') {
              unavailableOrderRpcs.add('submit_order');
            }
            console.warn('[orderService] RPC submit_order fallback to direct insert:', rpcErr.message);
          }
        } catch (rpcEx) {
          unavailableOrderRpcs.add('submit_order');
          console.warn('[orderService] RPC call exception, continuing with direct insert:', rpcEx);
        }
      }

      let createdFallbackCustomer: { id: string; wasCreated: boolean; customer: ReturnType<typeof customerService.getAll>[number] } | null = null;
      if (!safeCustomerId) {
        try {
          const resolved = await customerService.resolveCustomerForOrderAsync({
            customerName: data.customerName,
            mobile: data.mobile,
            alternativeMobile: data.alternativeMobile,
            address: [data.cateringLocation, data.eventAddress, data.city, data.pinCode]
              .filter(Boolean)
              .join(', '),
            preferredLanguage: 'ta',
          });
          createdFallbackCustomer = {
            id: resolved.customer.id,
            wasCreated: resolved.wasCreated,
            customer: resolved.customer,
          };
          order.customerId = resolved.customer.id;
        } catch (custErr) {
          console.warn('[orderService] Customer link warning on create():', custErr);
        }
      }

      const dbNumbers = await fetchDbOrderNumbers();
      let insertedOrderId = '';
      let insertedOrderNumber = orderNumber;
      let lastOrdErr: any = null;

      for (let attempt = 0; attempt < 5; attempt++) {
        const candidateNum =
          attempt === 0 && dbNumbers.length === 0
            ? orderNumber
            : computeNextOrderNumberFromPool(orders, dbNumbers, attempt);
        const verifiedRow = mapOrderToRow(order, orderUuid, candidateNum);
        const ordResult = await supabase.from('orders').insert(verifiedRow);

        if (!ordResult.error) {
          insertedOrderId = orderUuid;
          insertedOrderNumber = candidateNum;
          order.orderNumber = candidateNum;
          lastOrdErr = null;
          break;
        }
        lastOrdErr = ordResult.error;
        if (isUniqueOrderNumberError(ordResult.error)) {
          dbNumbers.push(candidateNum);
          continue;
        }
        break;
      }

      if (lastOrdErr || !insertedOrderId) {
        if (createdFallbackCustomer?.wasCreated) {
          try { await customerService.rollbackCreatedCustomerAsync(createdFallbackCustomer.id); } catch {}
        }
        console.error('[orderService] Supabase order insertion failed:', {
          code: lastOrdErr?.code,
          message: lastOrdErr?.message,
          details: lastOrdErr?.details,
          hint: lastOrdErr?.hint,
        });
        throw formatSupabaseError('Supabase order save failed', lastOrdErr);
      }

      // Rollback order cleanly if subsequent item or payment steps fail
      try {
        // Persist any initial payments (manual Admin Add Order) into public.payments
        if (validPayments.length > 0) {
          let latestPayments: OrderPayment[] = [];
          for (const p of validPayments) {
            const saved = await paymentService.insertPayment({
              orderUuid,
              totalAmount: initialSummary.totalAmount,
              payment: {
                orderId: orderUuid,
                amount: p.amount,
                date: p.date || data.orderDate || new Date().toISOString().split('T')[0],
                method: p.method || 'UPI',
                transactionRef: p.transactionRef,
                note: p.note,
              },
            });
            latestPayments = saved.payments;
          }
          const synced = applySummaryToOrder(order, order.totalAmount, latestPayments);
          order.payments = synced.order.payments;
          order.advanceAmount = synced.summary.totalPaid;
          order.balancePaid = 0;
          order.paymentStatus = synced.summary.paymentStatus;
        }

        console.log(`[orderService] Order ${insertedOrderNumber} created successfully in Supabase.`);

        // 2. Insert order items strictly using verified public.order_items columns
        if (Array.isArray(data.items) && data.items.length > 0) {
          const verifiedItemRows = buildVerifiedOrderItemRows(orderUuid, data.items);
          const itemResult = await supabase.from('order_items').insert(verifiedItemRows);

          if (itemResult.error) {
            console.error('[orderService] Critical: order_items insert failed:', itemResult.error);
            throw formatSupabaseError('Order items could not be saved', itemResult.error);
          }
          console.log(`[orderService] Successfully persisted ${data.items.length} items to public.order_items.`);
        }

        if (createdFallbackCustomer) {
          customerService.commitToLocalCache(createdFallbackCustomer.customer);
        }
      } catch (postInsertErr) {
        try { await supabase.from('payments').delete().eq('order_id', orderUuid); } catch {}
        try { await supabase.from('order_items').delete().eq('order_id', orderUuid); } catch {}
        try { await supabase.from('orders').delete().eq('id', orderUuid); } catch {}
        if (createdFallbackCustomer?.wasCreated) {
          try { await customerService.rollbackCreatedCustomerAsync(createdFallbackCustomer.id); } catch {}
        }
        throw postInsertErr;
      }
    }

    // 3. Update local cache ONLY after Supabase succeeds
    persistOrderCounter(order.orderNumber);
    orders.unshift(order);
    localStorage.setItem(ORDERS_KEY, JSON.stringify(orders));

    return order;
  },

  async update(id: string, changes: Partial<Order>): Promise<Order | undefined> {
    const orders = this.getAll();
    const idx = orders.findIndex((o) => o.id === id || o.orderNumber === id);
    if (idx === -1) return undefined;

    const nextPayments =
      changes.payments !== undefined
        ? getValidOrderPayments(changes.payments)
        : getValidOrderPayments(orders[idx].payments || []);
    const nextTotal =
      changes.totalAmount !== undefined ? Number(changes.totalAmount) : Number(orders[idx].totalAmount);

    const { order: nextOrder, summary } = applySummaryToOrder(
      { ...orders[idx], ...changes },
      nextTotal,
      nextPayments
    );
    orders[idx] = nextOrder;
    localStorage.setItem(ORDERS_KEY, JSON.stringify(orders));

    if (isSupabaseConfigured) {
      const orderUuid = UUID_REGEX.test(nextOrder.id) ? nextOrder.id : await this.resolveOrderUuid(id);
      const extra: Record<string, any> = {
        customer_name: nextOrder.customerName,
        phone: nextOrder.mobile,
        delivery_date: nextOrder.orderDate,
        guest_count: nextOrder.guestCount,
        order_status: nextOrder.status,
        notes: packOrderNotes(nextOrder, nextOrder.notes || ''),
      };
      await syncOrderSummaryColumns(orderUuid, summary, extra);
    }

    return orders[idx];
  },

  updateStatus(id: string, status: OrderStatus): Promise<Order | undefined> {
    return this.update(id, { status });
  },

  async resolveOrderUuid(orderId: string): Promise<string> {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(orderId);
    if (isUuid) return orderId;

    const local = this.getById(orderId);
    if (local && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(local.id)) {
      return local.id;
    }

    if (isSupabaseConfigured) {
      const { data } = await supabase
        .from('orders')
        .select('id')
        .eq('order_number', orderId)
        .maybeSingle();

      if (data?.id) return data.id;
    }

    return orderId;
  },

  /**
   * Fetches all genuine payments for a specific order directly from Supabase public.payments.
   */
  async getPaymentsForOrder(orderId: string): Promise<OrderPayment[]> {
    if (!isSupabaseConfigured) {
      const order = this.getById(orderId);
      return order ? getValidOrderPayments(order) : [];
    }

    const orderUuid = await this.resolveOrderUuid(orderId);
    const payments = await paymentService.fetchPaymentsForOrder(orderUuid);

    const all = this.getAll();
    const idx = all.findIndex((o) => o.id === orderId || o.orderNumber === orderId || o.id === orderUuid);
    if (idx !== -1) {
      all[idx] = applySummaryToOrder(all[idx], all[idx].totalAmount, payments).order;
      localStorage.setItem(ORDERS_KEY, JSON.stringify(all));
    }

    return payments;
  },

  /**
   * Queries live order + payment records before sensitive operations (e.g. Invoice PDF generation).
   * Throws an explicit error if live database retrieval fails so PDF generation aborts safely.
   */
  async getFreshOrderWithPayments(orderId: string): Promise<{ order: Order; summary: OrderPaymentSummary }> {
    if (!isSupabaseConfigured) {
      const localOrder = this.getById(orderId);
      if (!localOrder) {
        throw new Error(`Order "${orderId}" was not found.`);
      }
      const validPayments = getValidOrderPayments(localOrder.payments);
      return applySummaryToOrder(localOrder, localOrder.totalAmount, validPayments);
    }

    const isUuid = UUID_REGEX.test(orderId);
    const { data: ordRow, error: ordErr } = await supabase
      .from('orders')
      .select('*')
      .eq(isUuid ? 'id' : 'order_number', orderId)
      .maybeSingle();

    if (ordErr) {
      throw new Error(`Failed to load latest order details from Supabase: ${ordErr.message}`);
    }
    if (!ordRow) {
      throw new Error(`Order "${orderId}" was not found in Supabase.`);
    }

    const orderUuid = String(ordRow.id);
    const freshPayments = await paymentService.fetchPaymentsForOrder(orderUuid);

    const { data: itemRows } = await supabase
      .from('order_items')
      .select('*')
      .eq('order_id', orderUuid);

    const { order: mappedOrder, itemMeta } = mapRowToOrder(ordRow as SupabaseOrderRow);
    const localMatch = this.getById(orderUuid) || this.getById(mappedOrder.orderNumber || orderId);

    if (Array.isArray(itemRows) && itemRows.length > 0) {
      mappedOrder.items = mergeItemMeta(
        itemRows.map((it: any) => mapDbOrderItemRow(it)),
        itemMeta
      );
    } else if (localMatch?.items?.length) {
      mappedOrder.items = mergeItemMeta(
        localMatch.items.map((it) => ({
          ...it,
          categoryId: resolveDishCategoryId(it.dishId, it.dishName, it.categoryId),
        })),
        itemMeta
      );
    }

    const verified = applySummaryToOrder(mappedOrder, Number(ordRow.total_amount) || 0, freshPayments);

    // Sync verified summary back to orders row if DB total/status drifted from payments table
    const dbStatus = normalizePaymentStatus(ordRow.payment_status);
    const dbPaid = roundCurrency(ordRow.advance_amount ?? ordRow.paid_amount ?? 0);
    const dbBal = roundCurrency(ordRow.balance_amount ?? 0);
    if (
      dbStatus !== verified.summary.paymentStatus ||
      dbPaid !== verified.summary.totalPaid ||
      dbBal !== verified.summary.balanceDue
    ) {
      await syncOrderSummaryColumns(orderUuid, verified.summary).catch((syncErr) => {
        console.warn('[orderService] Self-heal DB summary warning:', syncErr.message);
      });
    }

    // Update localStorage cache authoritatively
    const all = this.getAll();
    const idx = all.findIndex((o) => o.id === orderUuid || o.orderNumber === verified.order.orderNumber);
    if (idx !== -1) {
      all[idx] = verified.order;
    } else {
      all.unshift(verified.order);
    }
    localStorage.setItem(ORDERS_KEY, JSON.stringify(all));

    return verified;
  },

  /**
   * Adds a verified payment into public.payments, recalculates totals, and updates public.orders
   */
  async addPayment(
    orderId: string,
    payment: Omit<OrderPayment, 'id'>,
    currentTotalAmount?: number,
    options?: { isSettlementConfirmation?: boolean }
  ): Promise<{ order: Order; payments: OrderPayment[]; payment: OrderPayment }> {
    const orderUuid = await this.resolveOrderUuid(orderId);
    const localOrder = this.getById(orderId) || this.getById(orderUuid);
    const totalAmt = roundCurrency(
      currentTotalAmount !== undefined ? currentTotalAmount : localOrder?.totalAmount || 0
    );

    let freshPayments: OrderPayment[];
    let createdPayment: OrderPayment;

    if (isSupabaseConfigured) {
      const saved = await paymentService.insertPayment({
        orderUuid,
        totalAmount: totalAmt,
        payment,
        isSettlementConfirmation: options?.isSettlementConfirmation,
      });
      freshPayments = saved.payments;
      createdPayment = saved.payment;
    } else {
      const existingPayments = getValidOrderPayments(localOrder);
      const validation = validatePaymentEntry({
        amount: Number(payment.amount),
        date: payment.date,
        method: payment.method,
        transactionRef: payment.transactionRef,
        note: payment.note,
        totalAmount: totalAmt,
        existingPayments,
        isSettlementConfirmation: options?.isSettlementConfirmation,
      });
      if (!validation.valid) {
        throw new Error(validation.errorEn || 'Invalid payment entry.');
      }
      createdPayment = {
        id: generateUuid(),
        orderId: orderUuid,
        amount: roundCurrency(payment.amount),
        date: payment.date,
        method: payment.method,
        transactionRef: payment.transactionRef?.trim() || undefined,
        note: payment.note?.trim() || undefined,
        createdAt: new Date().toISOString(),
      };
      freshPayments = [...existingPayments, createdPayment];
    }

    const baseOrder: Order =
      localOrder ||
      ({
        id: orderUuid,
        orderNumber: orderId,
        customerName: 'Customer',
        mobile: '',
        eventAddress: '',
        orderDate: payment.date,
        totalAmount: totalAmt,
        advanceAmount: 0,
        balancePaid: 0,
        payments: [],
        paymentStatus: 'Unpaid',
        status: 'Pending',
        items: [],
        notes: '',
        guestCount: null,
        invoiceGenerated: false,
        createdAt: new Date().toISOString(),
      } as Order);

    const { order: updatedOrder } = applySummaryToOrder(baseOrder, totalAmt, freshPayments);

    const all = this.getAll();
    const idx = all.findIndex((o) => o.id === orderId || o.orderNumber === orderId || o.id === orderUuid);
    if (idx !== -1) {
      all[idx] = { ...all[idx], ...updatedOrder };
    } else {
      all.unshift(updatedOrder);
    }
    localStorage.setItem(ORDERS_KEY, JSON.stringify(all));

    return { order: updatedOrder, payments: freshPayments, payment: createdPayment };
  },

  /**
   * Updates an existing payment in public.payments and recalculates order totals
   */
  async updatePayment(
    orderId: string,
    paymentId: string,
    changes: Partial<OrderPayment>,
    currentTotalAmount?: number
  ): Promise<{ order: Order; payments: OrderPayment[] }> {
    const orderUuid = await this.resolveOrderUuid(orderId);
    const localOrder = this.getById(orderId) || this.getById(orderUuid);
    const totalAmt = roundCurrency(
      currentTotalAmount !== undefined ? currentTotalAmount : localOrder?.totalAmount || 0
    );

    let freshPayments: OrderPayment[];

    if (isSupabaseConfigured) {
      const updated = await paymentService.updatePayment({
        orderUuid,
        paymentId,
        totalAmount: totalAmt,
        changes,
      });
      freshPayments = updated.payments;
    } else {
      const existingPayments = getValidOrderPayments(localOrder);
      const existingTarget = existingPayments.find((p) => p.id === paymentId);
      const nextAmount = roundCurrency(
        changes.amount !== undefined ? changes.amount : existingTarget?.amount || 0
      );
      const nextDate = changes.date !== undefined ? changes.date : existingTarget?.date || '';
      const nextMethod = changes.method !== undefined ? changes.method : existingTarget?.method || 'UPI';
      const nextRef =
        changes.transactionRef !== undefined ? changes.transactionRef : existingTarget?.transactionRef;
      const nextNote = changes.note !== undefined ? changes.note : existingTarget?.note;

      const validation = validatePaymentEntry({
        amount: nextAmount,
        date: nextDate,
        method: nextMethod,
        transactionRef: nextRef,
        note: nextNote,
        totalAmount: totalAmt,
        existingPayments,
        editingPaymentId: paymentId,
      });
      if (!validation.valid) {
        throw new Error(validation.errorEn || 'Invalid payment update.');
      }

      freshPayments = existingPayments.map((p) =>
        p.id === paymentId
          ? {
              ...p,
              amount: nextAmount,
              date: nextDate,
              method: nextMethod as PaymentMethod,
              transactionRef: nextRef?.trim() || undefined,
              note: nextNote?.trim() || undefined,
            }
          : p
      );
    }

    const { order: updatedOrder } = applySummaryToOrder(localOrder!, totalAmt, freshPayments);

    const all = this.getAll();
    const idx = all.findIndex((o) => o.id === orderId || o.orderNumber === orderId || o.id === orderUuid);
    if (idx !== -1) {
      all[idx] = { ...all[idx], ...updatedOrder };
      localStorage.setItem(ORDERS_KEY, JSON.stringify(all));
    }

    return { order: updatedOrder, payments: freshPayments };
  },

  /**
   * Deletes a payment record from public.payments and recalculates order totals
   */
  async deletePayment(
    orderId: string,
    paymentId: string,
    currentTotalAmount?: number
  ): Promise<{ order: Order; payments: OrderPayment[] }> {
    const orderUuid = await this.resolveOrderUuid(orderId);
    const localOrder = this.getById(orderId) || this.getById(orderUuid);
    const totalAmt = roundCurrency(
      currentTotalAmount !== undefined ? currentTotalAmount : localOrder?.totalAmount || 0
    );

    const freshPayments = isSupabaseConfigured
      ? (
          await paymentService.deletePayment({
            orderUuid,
            paymentId,
            totalAmount: totalAmt,
          })
        ).payments
      : getValidOrderPayments(localOrder?.payments).filter((p) => p.id !== paymentId);

    const { order: updatedOrder } = applySummaryToOrder(localOrder!, totalAmt, freshPayments);

    const all = this.getAll();
    const idx = all.findIndex((o) => o.id === orderId || o.orderNumber === orderId || o.id === orderUuid);
    if (idx !== -1) {
      all[idx] = { ...all[idx], ...updatedOrder };
      localStorage.setItem(ORDERS_KEY, JSON.stringify(all));
    }

    return { order: updatedOrder, payments: freshPayments };
  },

  /**
   * Explicitly synchronizes and persists a validated Payment Status without fabricating payments.
   */
  async syncOrderPaymentStatus(
    orderId: string,
    expectedStatus: PaymentStatus,
    currentTotalAmount?: number
  ): Promise<Order> {
    const orderUuid = await this.resolveOrderUuid(orderId);
    const payments = isSupabaseConfigured
      ? await paymentService.fetchPaymentsForOrder(orderUuid)
      : getValidOrderPayments(this.getById(orderId) || this.getById(orderUuid));

    const localOrder = this.getById(orderId) || this.getById(orderUuid);
    const totalAmt = roundCurrency(
      currentTotalAmount !== undefined ? currentTotalAmount : localOrder?.totalAmount || 0
    );
    const summary = calculateOrderPaymentSummary(totalAmt, payments);
    const requestedCanonical = normalizePaymentStatus(expectedStatus);

    if (summary.paymentStatus !== requestedCanonical) {
      throw new Error(
        `Payment status "${requestedCanonical}" does not match actual recorded payments (Paid: ₹${summary.totalPaid}, Total: ₹${summary.totalAmount}).`
      );
    }

    const updatedOrder = applySummaryToOrder(localOrder!, totalAmt, payments).order;

    if (isSupabaseConfigured) {
      await syncOrderSummaryColumns(orderUuid, summary);
    }

    const all = this.getAll();
    const idx = all.findIndex((o) => o.id === orderId || o.orderNumber === orderId || o.id === orderUuid);
    if (idx !== -1) {
      all[idx] = updatedOrder;
      localStorage.setItem(ORDERS_KEY, JSON.stringify(all));
    }

    return updatedOrder;
  },

  /**
   * Updates Total Amount, item-wise quantities/units, catering location/address, and notes
   * in Supabase while strictly preserving all existing payment history records
   */
  async updateOrderTotalAndDetails(
    orderId: string,
    data: {
      totalAmount: number;
      status?: OrderStatus;
      notes?: string;
      adminNotes?: string;
      items?: Order['items'];
      cateringLocation?: string;
      eventAddress?: string;
      city?: string;
      pinCode?: string;
      landmark?: string;
      eventType?: string;
    }
  ): Promise<Order> {
    const totalAmt = roundCurrency(data.totalAmount);
    if (isNaN(totalAmt) || totalAmt < 0) {
      throw new Error('Total amount must be ₹0 or greater.');
    }

    // Validate item-wise quantities (preserve null/undefined if unset; block negative or 0 inputs)
    if (Array.isArray(data.items)) {
      for (const item of data.items) {
        if (item.quantity !== undefined && item.quantity !== null) {
          const num = Number(item.quantity);
          if (!Number.isFinite(num) || num <= 0) {
            throw new Error(
              `Invalid quantity for "${item.dishName}". Enter a value greater than 0 or leave blank if not specified.`
            );
          }
        }
      }
    }

    const orderUuid = await this.resolveOrderUuid(orderId);
    const cleanInputNotes = (data.notes ?? '').replace(/\r\n/g, '\n').trim();
    const cleanInputAdminNotes = (data.adminNotes ?? '').replace(/\r\n/g, '\n').trim();

    let freshPayments: OrderPayment[];
    let freshOrderRow: SupabaseOrderRow | null = null;
    let existingDbItemRows: Array<{ id?: string }> = [];

    if (isSupabaseConfigured) {
      const { data: ordRow, error: ordErr } = await supabase
        .from('orders')
        .select('*')
        .eq('id', orderUuid)
        .maybeSingle();

      if (ordErr) {
        console.error('[orderService] Failed to load order before saving:', ordErr);
        throw new Error(`Unable to verify order record in Supabase: ${ordErr.message}`);
      }
      if (!ordRow) {
        throw new Error(`Order record (${orderId}) was not found in Supabase.`);
      }
      freshOrderRow = ordRow as SupabaseOrderRow;
      freshPayments = await paymentService.fetchPaymentsForOrder(orderUuid);

      const { data: dbItems } = await supabase
        .from('order_items')
        .select('*')
        .eq('order_id', orderUuid);
      if (Array.isArray(dbItems)) {
        existingDbItemRows = dbItems;
      }
    } else {
      freshPayments = await this.getPaymentsForOrder(orderUuid);
    }

    const mappedFresh = freshOrderRow
      ? mapRowToOrder(freshOrderRow)
      : null;
    const existingOrder = mappedFresh
      ? mappedFresh.order
      : this.getById(orderId) || this.getById(orderUuid);
    const existingItemMeta = mappedFresh?.itemMeta || [];

    const baseOrder: Order = existingOrder || {
      id: orderUuid,
      orderNumber: orderId,
      customerName: 'Customer',
      mobile: '',
      eventAddress: '',
      orderDate: new Date().toISOString().split('T')[0],
      totalAmount: totalAmt,
      advanceAmount: 0,
      balancePaid: 0,
      payments: [],
      paymentStatus: 'Unpaid',
      status: data.status || 'Pending',
      items: [],
      notes: cleanInputNotes,
      adminNotes: cleanInputAdminNotes || undefined,
      guestCount: null,
      invoiceGenerated: false,
      createdAt: new Date().toISOString(),
    };

    const existingLocalItems = (this.getById(orderUuid) || this.getById(orderId))?.items;
    if (existingDbItemRows.length > 0) {
      baseOrder.items = mergeItemMeta(
        existingDbItemRows.map((it) => mapDbOrderItemRow(it)),
        existingItemMeta
      );
    } else if ((!baseOrder.items || baseOrder.items.length === 0) && existingLocalItems?.length) {
      baseOrder.items = existingLocalItems;
    }

    const nextItems: Order['items'] = Array.isArray(data.items)
      ? data.items.map((it) => ({
          ...it,
          categoryId: resolveDishCategoryId(it.dishId, it.dishName, it.categoryId),
          quantity:
            it.quantity !== undefined && it.quantity !== null && Number(it.quantity) > 0
              ? Math.round(Number(it.quantity) * 1000) / 1000
              : undefined,
          unit: it.unit || undefined,
        }))
      : baseOrder.items;

    const nextCateringLocation =
      data.cateringLocation !== undefined
        ? data.cateringLocation.trim() || undefined
        : baseOrder.cateringLocation;
    const nextEventAddress =
      data.eventAddress !== undefined ? data.eventAddress.trim() : baseOrder.eventAddress;
    const nextCity =
      data.city !== undefined ? data.city.trim() || undefined : baseOrder.city;
    const nextPinCode =
      data.pinCode !== undefined ? data.pinCode.trim() || undefined : baseOrder.pinCode;
    const nextLandmark =
      data.landmark !== undefined ? data.landmark.trim() || undefined : baseOrder.landmark;
    const nextEventType =
      data.eventType !== undefined ? data.eventType.trim() || undefined : baseOrder.eventType;
    const nextAdminNotes =
      data.adminNotes !== undefined ? cleanInputAdminNotes || undefined : baseOrder.adminNotes;

    const cleanNoteText = data.notes !== undefined ? cleanInputNotes : baseOrder.notes || '';
    const combinedNotes = packOrderNotes(
      {
        cateringLocation: nextCateringLocation,
        eventAddress: nextEventAddress,
        city: nextCity,
        pinCode: nextPinCode,
        landmark: nextLandmark,
        eventType: nextEventType,
        orderSource: baseOrder.orderSource || 'Website',
        deliveryTime: baseOrder.deliveryTime,
        alternativeMobile: baseOrder.alternativeMobile,
        adminNotes: nextAdminNotes,
        kitchenSheetStatus: baseOrder.kitchenSheetStatus,
        isArchived: data.status && data.status !== 'Cancelled' ? false : baseOrder.isArchived,
        cancellationReason:
          data.status && data.status !== 'Cancelled' ? undefined : baseOrder.cancellationReason,
        items: nextItems,
      },
      cleanNoteText
    );

    const nextFoodQuantities = Array.isArray(data.items)
      ? nextItems
          .filter((it) => it.quantity !== undefined && it.quantity !== null && it.quantity > 0)
          .map((it) => ({
            dishId: it.dishId,
            dishName: it.dishName,
            quantity: Number(it.quantity),
            unit: it.unit || 'Pieces',
            note: it.notes,
          }))
      : baseOrder.foodQuantities;

    const preSave = applySummaryToOrder(
      {
        ...baseOrder,
        status: data.status ?? baseOrder.status,
        cateringLocation: nextCateringLocation,
        eventAddress: nextEventAddress,
        city: nextCity,
        pinCode: nextPinCode,
        landmark: nextLandmark,
        eventType: nextEventType,
        items: nextItems,
        foodQuantities: nextFoodQuantities,
        notes: cleanNoteText,
        adminNotes: nextAdminNotes,
      },
      totalAmt,
      freshPayments
    );

    let finalOrder = preSave.order;

    if (isSupabaseConfigured) {
      const firstQuantifiedItem = nextItems.find(
        (it) => it.quantity !== undefined && it.quantity !== null && Number(it.quantity) > 0
      );
      const extra: Record<string, any> = {
        notes: combinedNotes,
      };
      if (data.status) {
        extra.order_status = data.status;
      }
      if (Array.isArray(data.items)) {
        extra.food_quantity = firstQuantifiedItem ? Number(firstQuantifiedItem.quantity) : null;
        extra.quantity_unit = firstQuantifiedItem?.unit || null;
      }

      const savedDbRow = await syncOrderSummaryColumns(orderUuid, preSave.summary, extra);

      // Persist updated item-wise quantities/units strictly with verified public.order_items columns
      if (Array.isArray(data.items)) {
        const oldRowIds = existingDbItemRows.map((r) => r.id).filter(Boolean) as string[];
        if (nextItems.length > 0) {
          const itemRowsToInsert = buildVerifiedOrderItemRows(orderUuid, nextItems);
          const insertRes = await supabase.from('order_items').insert(itemRowsToInsert);
          if (insertRes.error) {
            throw new Error(`Failed to update ordered food items: ${insertRes.error.message}`);
          }
        }
        if (oldRowIds.length > 0) {
          const { error: delErr } = await supabase.from('order_items').delete().in('id', oldRowIds);
          if (delErr) {
            console.warn('[orderService] Cleanup of replaced order_items rows:', delErr.message);
          }
        }
      }

      if (savedDbRow) {
        const mappedSaved = mapRowToOrder(savedDbRow as SupabaseOrderRow).order;
        mappedSaved.items = nextItems;
        if (nextFoodQuantities) mappedSaved.foodQuantities = nextFoodQuantities;
        if (data.adminNotes !== undefined) {
          mappedSaved.adminNotes = cleanInputAdminNotes || undefined;
        }
        finalOrder = applySummaryToOrder(mappedSaved, mappedSaved.totalAmount, freshPayments).order;
      }
    }

    const all = this.getAll();
    const idx = all.findIndex(
      (o) => o.id === orderId || o.orderNumber === orderId || o.id === orderUuid
    );
    if (idx !== -1) {
      all[idx] = { ...all[idx], ...finalOrder };
    } else {
      all.unshift(finalOrder);
    }
    localStorage.setItem(ORDERS_KEY, JSON.stringify(all));

    return finalOrder;
  },

  async markInvoiceGenerated(id: string): Promise<Order | undefined> {
    const orders = this.getAll();
    const idx = orders.findIndex((o) => o.id === id || o.orderNumber === id);
    if (idx === -1) return undefined;
    orders[idx] = { ...orders[idx], invoiceGenerated: true };
    localStorage.setItem(ORDERS_KEY, JSON.stringify(orders));
    return orders[idx];
  },

  async inspectOrderDeletionSafety(idOrNumber: string): Promise<OrderDeletionSafety> {
    const localMatch = this.getAll().find((o) => o.id === idOrNumber || o.orderNumber === idOrNumber);
    const isUuid = UUID_REGEX.test(idOrNumber);

    const isMissingRpc = (err: { code?: string; message?: string; status?: number } | null) => {
      if (!err) return false;
      const msg = String(err.message || '').toLowerCase();
      return (
        err.code === 'PGRST202' ||
        err.status === 404 ||
        msg.includes('could not find the function') ||
        (msg.includes('function') && msg.includes('does not exist'))
      );
    };

    if (!isSupabaseConfigured) {
      if (!localMatch) {
        throw new Error('Order not found.');
      }
      const validPayments = getValidOrderPayments(localMatch.payments);
      const paidAmount = roundCurrency(
        validPayments.reduce((sum, p) => sum + (Number(p.amount) || 0), 0)
      );
      const cachedInvoices = (() => {
        try {
          const allInv = JSON.parse(localStorage.getItem('annapoorna_invoices') || '[]') as Array<{
            id?: string;
            orderId?: string;
            orderNumber?: string;
            status?: string;
          }>;
          return allInv.filter(
            (inv) =>
              inv.orderId === localMatch.id ||
              (localMatch.orderNumber &&
                (inv.orderId === localMatch.orderNumber || inv.orderNumber === localMatch.orderNumber))
          );
        } catch {
          return [];
        }
      })();
      const activeInvoiceCount =
        cachedInvoices.length > 0
          ? cachedInvoices.filter((i) => !['Draft', 'Voided', 'Cancelled'].includes(i.status || 'Active')).length
          : localMatch.invoiceGenerated
          ? 1
          : 0;
      const draftOrVoidInvoiceCount = Math.max(0, cachedInvoices.length - activeInvoiceCount);
      const invoiceCount = cachedInvoices.length || (localMatch.invoiceGenerated ? 1 : 0);
      const paymentCount = validPayments.length;
      const canHardDelete = paymentCount === 0 && activeInvoiceCount === 0 && paidAmount <= 0;
      const canTestCleanup =
        canHardDelete ||
        Boolean(localMatch.isTestOrder) ||
        localMatch.status === 'Pending' ||
        localMatch.status === 'Cancelled';
      return {
        orderId: localMatch.id,
        orderNumber: localMatch.orderNumber || localMatch.id,
        customerId: localMatch.customerId,
        customerName: localMatch.customerName,
        orderStatus: localMatch.status,
        paymentStatus: getOrderPaymentStatus(localMatch),
        isArchived: Boolean(localMatch.isArchived),
        isTestOrder: Boolean(localMatch.isTestOrder),
        itemsCount: localMatch.items?.length || 0,
        paymentCount,
        paidAmount,
        activeInvoiceCount,
        draftOrVoidInvoiceCount,
        invoiceCount,
        canHardDelete,
        canTestCleanup,
        recommendedAction: canHardDelete ? 'hard_delete' : 'cancel_or_void_first',
      };
    }

    if (!(await hasAuthenticatedSession())) {
      throw new Error('Admin login is required to inspect or manage orders in Supabase.');
    }

    let resolvedRow: SupabaseOrderRow | null = null;
    if (isUuid) {
      const { data: ordRow, error: ordErr } = await supabase
        .from('orders')
        .select('*')
        .eq('id', idOrNumber)
        .maybeSingle();
      if (ordErr) {
        throw formatSupabaseError('Failed to verify order in Supabase', ordErr);
      }
      resolvedRow = (ordRow as SupabaseOrderRow | null) || null;
    } else {
      const { data: ordRow, error: ordErr } = await supabase
        .from('orders')
        .select('*')
        .eq('order_number', idOrNumber)
        .maybeSingle();
      if (ordErr) {
        throw formatSupabaseError('Failed to look up order by number in Supabase', ordErr);
      }
      resolvedRow = (ordRow as SupabaseOrderRow | null) || null;
    }

    if (!resolvedRow?.id) {
      throw new Error(
        `Order ${localMatch?.orderNumber || idOrNumber} does not exist in Supabase (it may already have been deleted).`
      );
    }

    const orderUuid = resolvedRow.id;

    if (!unavailableOrderRpcs.has('inspect_order_deletion_safety')) {
      const { data: rpcData, error: rpcErr } = await supabase.rpc('inspect_order_deletion_safety', {
        p_order_id: orderUuid,
      });
      if (!rpcErr && rpcData && typeof rpcData === 'object') {
        const d = rpcData as Record<string, any>;
        return {
          orderId: String(d.order_id || orderUuid),
          orderNumber: String(d.order_number || resolvedRow.order_number || orderUuid),
          customerId: d.customer_id ? String(d.customer_id) : resolvedRow.customer_id || undefined,
          customerName: String(d.customer_name || resolvedRow.customer_name || 'Customer'),
          orderStatus: (d.order_status || resolvedRow.order_status || 'Pending') as OrderStatus,
          paymentStatus: String(d.payment_status || resolvedRow.payment_status || 'Unpaid'),
          isArchived: Boolean(d.is_archived),
          isTestOrder: Boolean(d.is_test_order),
          itemsCount: Number(d.items_count || 0),
          paymentCount: Number(d.payment_count || 0),
          paidAmount: roundCurrency(Number(d.paid_amount || 0)),
          activeInvoiceCount: Number(d.active_invoice_count ?? d.invoice_count ?? 0),
          draftOrVoidInvoiceCount: Number(d.draft_or_void_invoice_count || 0),
          invoiceCount: Number(d.invoice_count || 0),
          canHardDelete: Boolean(d.can_hard_delete),
          canTestCleanup: Boolean(d.can_test_cleanup ?? d.can_hard_delete),
          recommendedAction: d.can_hard_delete ? 'hard_delete' : 'cancel_or_void_first',
        };
      }
      if (rpcErr && isMissingRpc(rpcErr)) {
        unavailableOrderRpcs.add('inspect_order_deletion_safety');
      } else if (rpcErr) {
        throw formatSupabaseError('Failed to verify order financial records', rpcErr);
      }
    }

    const [itemsRes, payRes, invRes, snapRemote] = await Promise.all([
      supabase.from('order_items').select('id').eq('order_id', orderUuid),
      supabase.from('payments').select('id, amount').eq('order_id', orderUuid),
      supabase.from('invoices').select('id, invoice_number, total_amount').eq('order_id', orderUuid),
      fetchVerifiedSiteSetting<Record<string, { status?: string; isTestInvoice?: boolean }>>('kanchi_invoice_snapshots').catch(() => null),
    ]);

    if (itemsRes.error) {
      throw formatSupabaseError('Failed to verify order items', itemsRes.error);
    }
    if (payRes.error) {
      throw formatSupabaseError('Failed to verify order payment records', payRes.error);
    }
    if (invRes.error) {
      throw formatSupabaseError('Failed to verify order invoice records', invRes.error);
    }

    const itemsCount = Array.isArray(itemsRes.data) ? itemsRes.data.length : 0;
    const paymentRows = Array.isArray(payRes.data) ? payRes.data : [];
    const invoiceRows = Array.isArray(invRes.data) ? invRes.data : [];
    const paymentCount = paymentRows.length;
    const paidFromRows = roundCurrency(
      paymentRows.reduce((sum, r: any) => sum + (Number(r.amount) || 0), 0)
    );
    const legacyAdvance = roundCurrency(Number(resolvedRow.advance_amount || 0));
    const paidAmount = paidFromRows > 0 ? paidFromRows : legacyAdvance;

    let activeInvoiceCount = 0;
    let draftOrVoidInvoiceCount = 0;
    invoiceRows.forEach((inv: any) => {
      const snap = snapRemote?.[inv.invoice_number];
      const st = String(inv.status || snap?.status || 'Active');
      if (['Draft', 'Voided', 'Cancelled'].includes(st)) {
        draftOrVoidInvoiceCount++;
      } else {
        activeInvoiceCount++;
      }
    });

    const invoiceCount = invoiceRows.length;
    const parsedNotes = parsePackedNotes(resolvedRow.notes);
    const orderStatus = (resolvedRow.order_status || resolvedRow.status || 'Pending') as OrderStatus;
    const isTestOrder = Boolean(resolvedRow.is_test_order) || parsedNotes.isTestOrder;
    const canHardDelete = paymentCount === 0 && activeInvoiceCount === 0 && legacyAdvance <= 0;
    const canTestCleanup =
      canHardDelete || isTestOrder || orderStatus === 'Pending' || orderStatus === 'Cancelled';

    return {
      orderId: orderUuid,
      orderNumber: resolvedRow.order_number || localMatch?.orderNumber || orderUuid,
      customerId: resolvedRow.customer_id || undefined,
      customerName: resolvedRow.customer_name || 'Customer',
      orderStatus,
      paymentStatus: resolvedRow.payment_status || 'Unpaid',
      isArchived: Boolean(resolvedRow.is_archived) || parsedNotes.isArchived,
      isTestOrder,
      itemsCount,
      paymentCount,
      paidAmount,
      activeInvoiceCount,
      draftOrVoidInvoiceCount,
      invoiceCount,
      canHardDelete,
      canTestCleanup,
      recommendedAction: canHardDelete ? 'hard_delete' : 'cancel_or_void_first',
    };
  },

  async cancelOrderSafely(
    idOrNumber: string,
    reason?: string,
    markInvoicesCancelled = false
  ): Promise<OrderDeleteResult> {
    const cleanReason = reason?.trim() || undefined;
    const localMatch = this.getAll().find((o) => o.id === idOrNumber || o.orderNumber === idOrNumber);

    if (!isSupabaseConfigured) {
      if (!localMatch) throw new Error('Order not found.');
      const nowIso = new Date().toISOString();
      const nextOrders = this.getAll().map((o) =>
        o.id === localMatch.id || o.orderNumber === localMatch.orderNumber
          ? {
              ...o,
              status: 'Cancelled' as OrderStatus,
              cancelledAt: o.cancelledAt || nowIso,
              cancellationReason: cleanReason || o.cancellationReason,
            }
          : o
      );
      localStorage.setItem(ORDERS_KEY, JSON.stringify(nextOrders));
      emitAdminDataUpdated(['orders', 'customers', 'kitchen', 'payments', 'invoices', 'dashboard']);
      return {
        mode: 'cancel',
        orderId: localMatch.id,
        orderNumber: localMatch.orderNumber || localMatch.id,
        deleted: false,
        archived: Boolean(localMatch.isArchived),
      };
    }

    if (!(await hasAuthenticatedSession())) {
      throw new Error('Admin authentication required to cancel orders in Supabase.');
    }

    const safety = await this.inspectOrderDeletionSafety(idOrNumber);
    const orderUuid = safety.orderId;
    const isMissingRpc = (err: { code?: string; message?: string; status?: number } | null) => {
      if (!err) return false;
      const msg = String(err.message || '').toLowerCase();
      return (
        err.code === 'PGRST202' ||
        err.status === 404 ||
        msg.includes('could not find the function') ||
        (msg.includes('function') && msg.includes('does not exist'))
      );
    };

    let confirmed = false;
    if (!unavailableOrderRpcs.has('cancel_order_safely')) {
      const { data: rpcData, error: rpcErr } = await supabase.rpc('cancel_order_safely', {
        p_order_id: orderUuid,
        p_reason: cleanReason || null,
        p_mark_invoices_cancelled: markInvoicesCancelled,
      });
      if (!rpcErr && rpcData && typeof rpcData === 'object' && (rpcData as any).cancelled === true) {
        confirmed = true;
      } else if (rpcErr && isMissingRpc(rpcErr)) {
        unavailableOrderRpcs.add('cancel_order_safely');
      } else if (rpcErr) {
        throw formatSupabaseError('Failed to cancel order in Supabase', rpcErr);
      } else {
        throw new Error('Supabase did not confirm order cancellation.');
      }
    }

    if (!confirmed) {
      const { data: ordRow, error: fetchErr } = await supabase
        .from('orders')
        .select('*')
        .eq('id', orderUuid)
        .maybeSingle();
      if (fetchErr || !ordRow) {
        throw formatSupabaseError('Failed to load order before cancellation', fetchErr);
      }
      const mapped = mapRowToOrder(ordRow as SupabaseOrderRow).order;
      const updatedNotes = packOrderNotes(
        {
          ...mapped,
          cancellationReason: cleanReason || mapped.cancellationReason,
        },
        mapped.notes || ''
      );
      const { data: updatedRows, error: updErr } = await supabase
        .from('orders')
        .update({
          order_status: 'Cancelled',
          notes: updatedNotes,
        })
        .eq('id', orderUuid)
        .select('id');
      if (updErr) {
        throw formatSupabaseError('Failed to cancel order in Supabase', updErr);
      }
      if (!Array.isArray(updatedRows) || updatedRows.length === 0) {
        throw new Error('Order could not be cancelled in Supabase (0 rows updated). Verify admin permissions.');
      }
      confirmed = true;
    }

    const nowIso = new Date().toISOString();
    const nextOrders = this.getAll().map((o) =>
      o.id === orderUuid || o.id === idOrNumber || o.orderNumber === safety.orderNumber
        ? {
            ...o,
            status: 'Cancelled' as OrderStatus,
            cancelledAt: o.cancelledAt || nowIso,
            cancellationReason: cleanReason || o.cancellationReason,
          }
        : o
    );
    localStorage.setItem(ORDERS_KEY, JSON.stringify(nextOrders));
    emitAdminDataUpdated(['orders', 'customers', 'kitchen', 'payments', 'invoices', 'dashboard']);

    return {
      mode: 'cancel',
      orderId: orderUuid,
      orderNumber: safety.orderNumber,
      deleted: false,
      archived: safety.isArchived,
    };
  },

  async archiveOrderSafely(idOrNumber: string, reason?: string): Promise<OrderDeleteResult> {
    const cleanReason = reason?.trim() || undefined;
    const localMatch = this.getAll().find((o) => o.id === idOrNumber || o.orderNumber === idOrNumber);

    if (!isSupabaseConfigured) {
      if (!localMatch) throw new Error('Order not found.');
      const nextOrders = this.getAll().map((o) =>
        o.id === localMatch.id || o.orderNumber === localMatch.orderNumber
          ? {
              ...o,
              isArchived: true,
              cancellationReason: cleanReason || o.cancellationReason,
            }
          : o
      );
      localStorage.setItem(ORDERS_KEY, JSON.stringify(nextOrders));
      emitAdminDataUpdated(['orders', 'customers', 'kitchen', 'payments', 'invoices', 'dashboard']);
      return {
        mode: 'archive',
        orderId: localMatch.id,
        orderNumber: localMatch.orderNumber || localMatch.id,
        deleted: false,
        archived: true,
      };
    }

    if (!(await hasAuthenticatedSession())) {
      throw new Error('Admin authentication required to archive orders in Supabase.');
    }

    const safety = await this.inspectOrderDeletionSafety(idOrNumber);
    const orderUuid = safety.orderId;
    const isMissingRpc = (err: { code?: string; message?: string; status?: number } | null) => {
      if (!err) return false;
      const msg = String(err.message || '').toLowerCase();
      return (
        err.code === 'PGRST202' ||
        err.status === 404 ||
        msg.includes('could not find the function') ||
        (msg.includes('function') && msg.includes('does not exist'))
      );
    };

    let confirmed = false;
    if (!unavailableOrderRpcs.has('archive_order_safely')) {
      const { data: rpcData, error: rpcErr } = await supabase.rpc('archive_order_safely', {
        p_order_id: orderUuid,
        p_reason: cleanReason || null,
      });
      if (!rpcErr && rpcData && typeof rpcData === 'object' && (rpcData as any).archived === true) {
        confirmed = true;
      } else if (rpcErr && isMissingRpc(rpcErr)) {
        unavailableOrderRpcs.add('archive_order_safely');
      } else if (rpcErr) {
        throw formatSupabaseError('Failed to archive order in Supabase', rpcErr);
      } else {
        throw new Error('Supabase did not confirm order archival.');
      }
    }

    if (!confirmed) {
      const { data: ordRow, error: fetchErr } = await supabase
        .from('orders')
        .select('*')
        .eq('id', orderUuid)
        .maybeSingle();
      if (fetchErr || !ordRow) {
        throw formatSupabaseError('Failed to load order before archival', fetchErr);
      }
      const mapped = mapRowToOrder(ordRow as SupabaseOrderRow).order;
      const updatedNotes = packOrderNotes(
        {
          ...mapped,
          isArchived: true,
          cancellationReason: cleanReason || mapped.cancellationReason,
        },
        mapped.notes || ''
      );
      const { data: updatedRows, error: updErr } = await supabase
        .from('orders')
        .update({ notes: updatedNotes })
        .eq('id', orderUuid)
        .select('id');
      if (updErr) {
        throw formatSupabaseError('Failed to archive order in Supabase', updErr);
      }
      if (!Array.isArray(updatedRows) || updatedRows.length === 0) {
        throw new Error('Order could not be archived in Supabase (0 rows updated). Verify admin permissions.');
      }
      confirmed = true;
    }

    const nextOrders = this.getAll().map((o) =>
      o.id === orderUuid || o.id === idOrNumber || o.orderNumber === safety.orderNumber
        ? {
            ...o,
            isArchived: true,
            cancellationReason: cleanReason || o.cancellationReason,
          }
        : o
    );
    localStorage.setItem(ORDERS_KEY, JSON.stringify(nextOrders));
    emitAdminDataUpdated(['orders', 'customers', 'kitchen', 'payments', 'invoices', 'dashboard']);

    return {
      mode: 'archive',
      orderId: orderUuid,
      orderNumber: safety.orderNumber,
      deleted: false,
      archived: true,
    };
  },

  async restoreOrderSafely(idOrNumber: string, nextStatus?: OrderStatus): Promise<OrderDeleteResult> {
    const localMatch = this.getAll().find((o) => o.id === idOrNumber || o.orderNumber === idOrNumber);
    const computeRestoredStatus = (cur: OrderStatus): OrderStatus => {
      if (nextStatus && nextStatus !== 'Cancelled') return nextStatus;
      return cur === 'Cancelled' ? 'Pending' : cur;
    };

    if (!isSupabaseConfigured) {
      if (!localMatch) throw new Error('Order not found.');
      const targetStatus = computeRestoredStatus(localMatch.status);
      const nextOrders = this.getAll().map((o) =>
        o.id === localMatch.id || o.orderNumber === localMatch.orderNumber
          ? { ...o, isArchived: false, status: targetStatus }
          : o
      );
      localStorage.setItem(ORDERS_KEY, JSON.stringify(nextOrders));
      emitAdminDataUpdated(['orders', 'customers', 'kitchen', 'payments', 'invoices', 'dashboard']);
      return {
        mode: 'restore',
        orderId: localMatch.id,
        orderNumber: localMatch.orderNumber || localMatch.id,
        deleted: false,
        archived: false,
      };
    }

    if (!(await hasAuthenticatedSession())) {
      throw new Error('Admin authentication required to restore orders in Supabase.');
    }

    const safety = await this.inspectOrderDeletionSafety(idOrNumber);
    const orderUuid = safety.orderId;
    const targetStatus = computeRestoredStatus(safety.orderStatus);
    const isMissingRpc = (err: { code?: string; message?: string; status?: number } | null) => {
      if (!err) return false;
      const msg = String(err.message || '').toLowerCase();
      return (
        err.code === 'PGRST202' ||
        err.status === 404 ||
        msg.includes('could not find the function') ||
        (msg.includes('function') && msg.includes('does not exist'))
      );
    };

    let confirmed = false;
    if (!unavailableOrderRpcs.has('restore_order_safely')) {
      const { data: rpcData, error: rpcErr } = await supabase.rpc('restore_order_safely', {
        p_order_id: orderUuid,
        p_next_status: targetStatus,
      });
      if (!rpcErr && rpcData && typeof rpcData === 'object' && (rpcData as any).restored === true) {
        confirmed = true;
      } else if (rpcErr && isMissingRpc(rpcErr)) {
        unavailableOrderRpcs.add('restore_order_safely');
      } else if (rpcErr) {
        throw formatSupabaseError('Failed to restore order in Supabase', rpcErr);
      } else {
        throw new Error('Supabase did not confirm order restoration.');
      }
    }

    if (!confirmed) {
      const { data: ordRow, error: fetchErr } = await supabase
        .from('orders')
        .select('*')
        .eq('id', orderUuid)
        .maybeSingle();
      if (fetchErr || !ordRow) {
        throw formatSupabaseError('Failed to load order before restoration', fetchErr);
      }
      const mapped = mapRowToOrder(ordRow as SupabaseOrderRow).order;
      const updatedNotes = packOrderNotes(
        {
          ...mapped,
          isArchived: false,
        },
        mapped.notes || ''
      );
      const { data: updatedRows, error: updErr } = await supabase
        .from('orders')
        .update({
          order_status: targetStatus,
          notes: updatedNotes,
        })
        .eq('id', orderUuid)
        .select('id');
      if (updErr) {
        throw formatSupabaseError('Failed to restore order in Supabase', updErr);
      }
      if (!Array.isArray(updatedRows) || updatedRows.length === 0) {
        throw new Error('Order could not be restored in Supabase (0 rows updated).');
      }
      confirmed = true;
    }

    const nextOrders = this.getAll().map((o) =>
      o.id === orderUuid || o.id === idOrNumber || o.orderNumber === safety.orderNumber
        ? { ...o, isArchived: false, status: targetStatus }
        : o
    );
    localStorage.setItem(ORDERS_KEY, JSON.stringify(nextOrders));
    emitAdminDataUpdated(['orders', 'customers', 'kitchen', 'payments', 'invoices', 'dashboard']);

    return {
      mode: 'restore',
      orderId: orderUuid,
      orderNumber: safety.orderNumber,
      deleted: false,
      archived: false,
    };
  },

  async deleteOrderSafely(
    idOrNumber: string,
    options: { confirmTestCleanup?: boolean } = {}
  ): Promise<OrderDeleteResult> {
    const confirmTestCleanup = Boolean(options.confirmTestCleanup);
    const localMatch = this.getAll().find((o) => o.id === idOrNumber || o.orderNumber === idOrNumber);

    const cleanupLocalCaches = (orderUuid: string, orderNum: string, removeInvoicesToo: boolean) => {
      const nextOrders = this.getAll().filter(
        (o) => o.id !== orderUuid && o.id !== idOrNumber && o.orderNumber !== orderNum
      );
      localStorage.setItem(ORDERS_KEY, JSON.stringify(nextOrders));

      try {
        const rawSheets = JSON.parse(localStorage.getItem('annapoorna_kitchen_sheets') || '[]');
        if (Array.isArray(rawSheets)) {
          const filteredSheets = rawSheets.filter(
            (s: any) =>
              s?.orderId !== orderUuid &&
              s?.orderId !== idOrNumber &&
              (!orderNum || s?.orderId !== orderNum)
          );
          if (filteredSheets.length !== rawSheets.length) {
            localStorage.setItem('annapoorna_kitchen_sheets', JSON.stringify(filteredSheets));
            upsertVerifiedSiteSetting('kanchi_kitchen_sheets', filteredSheets).catch((ksErr) => {
              console.warn('[orderService] Kitchen sheet site_settings sync warning:', ksErr);
            });
          }
        }
      } catch (ksErr) {
        console.warn('[orderService] Kitchen sheet cleanup warning:', ksErr);
      }

      if (removeInvoicesToo) {
        try {
          const allInv = JSON.parse(localStorage.getItem('annapoorna_invoices') || '[]') as Array<{
            id?: string;
            orderId?: string;
            orderNumber?: string;
          }>;
          const removedNums = new Set<string>();
          const kept = allInv.filter((inv) => {
            const matches =
              inv.orderId === orderUuid ||
              inv.orderId === idOrNumber ||
              (orderNum && (inv.orderId === orderNum || inv.orderNumber === orderNum));
            if (matches && inv.id) removedNums.add(inv.id);
            return !matches;
          });
          localStorage.setItem('annapoorna_invoices', JSON.stringify(kept));
          if (removedNums.size > 0) {
            const snapRaw = JSON.parse(localStorage.getItem('kanchi_invoice_snapshots_v1') || '{}');
            removedNums.forEach((n) => delete snapRaw[n]);
            localStorage.setItem('kanchi_invoice_snapshots_v1', JSON.stringify(snapRaw));
            if (isSupabaseConfigured) {
              upsertVerifiedSiteSetting('kanchi_invoice_snapshots', snapRaw).catch(() => {});
            }
          }
        } catch {
          // ignore optional cache cleanup errors
        }
      }
    };

    if (!isSupabaseConfigured) {
      const targetId = localMatch?.id || idOrNumber;
      const safety = await this.inspectOrderDeletionSafety(targetId);
      if (!safety.canHardDelete && !confirmTestCleanup) {
        throw new Error(
          `FINANCIAL_RECORDS_EXIST: Order ${safety.orderNumber} has ${safety.paymentCount} payment(s) and ${safety.activeInvoiceCount} active invoice(s). Permanent deletion is blocked unless explicitly confirmed as a test cleanup.`
        );
      }
      if (confirmTestCleanup && safety.orderStatus === 'Completed' && !safety.isTestOrder) {
        throw new Error(
          `GENUINE_COMPLETED_ORDER_PROTECTED: Completed order ${safety.orderNumber} cannot be deleted directly. Archive or cancel it to protect accounting records.`
        );
      }
      cleanupLocalCaches(targetId, safety.orderNumber, confirmTestCleanup || safety.draftOrVoidInvoiceCount > 0);
      emitAdminDataUpdated(['orders', 'customers', 'invoices', 'kitchen', 'payments', 'dashboard']);
      return {
        mode: 'hard_delete',
        orderId: targetId,
        orderNumber: safety.orderNumber,
        deleted: true,
        archived: false,
      };
    }

    if (!(await hasAuthenticatedSession())) {
      throw new Error('Admin authentication required to permanently delete orders from Supabase.');
    }

    const safety = await this.inspectOrderDeletionSafety(idOrNumber);
    if (!safety.canHardDelete && !confirmTestCleanup) {
      throw new Error(
        `FINANCIAL_RECORDS_EXIST: Order ${safety.orderNumber} has ${safety.paymentCount} payment(s) and ${safety.activeInvoiceCount} active invoice(s). Delete draft/void invoices or cancel/archive this order, or explicitly confirm test-record cleanup.`
      );
    }
    if (confirmTestCleanup && safety.orderStatus === 'Completed' && !safety.isTestOrder) {
      throw new Error(
        `GENUINE_COMPLETED_ORDER_PROTECTED: Completed order ${safety.orderNumber} cannot be deleted directly. Archive or cancel it to preserve accounting history.`
      );
    }

    const orderUuid = safety.orderId;
    const isMissingRpc = (err: { code?: string; message?: string; status?: number } | null) => {
      if (!err) return false;
      const msg = String(err.message || '').toLowerCase();
      return (
        err.code === 'PGRST202' ||
        err.status === 404 ||
        msg.includes('could not find the function') ||
        (msg.includes('function') && msg.includes('does not exist'))
      );
    };

    let deletedItemsCount: number | undefined;
    let deletedInvoicesCount: number | undefined;
    let deletedPaymentsCount: number | undefined;
    let deletedConfirmed = false;

    if (!unavailableOrderRpcs.has('delete_order_safely')) {
      const { data: rpcData, error: rpcErr } = await supabase.rpc('delete_order_safely', {
        p_order_id: orderUuid,
        p_confirm_test_cleanup: confirmTestCleanup,
      });
      if (!rpcErr && rpcData && typeof rpcData === 'object' && (rpcData as any).deleted === true) {
        deletedConfirmed = true;
        deletedItemsCount = Number((rpcData as any).deleted_items_count ?? 0);
        deletedInvoicesCount = Number((rpcData as any).deleted_invoices_count ?? 0);
        deletedPaymentsCount = Number((rpcData as any).deleted_payments_count ?? 0);
      } else if (rpcErr && isMissingRpc(rpcErr)) {
        unavailableOrderRpcs.add('delete_order_safely');
      } else if (rpcErr) {
        throw formatSupabaseError('Failed to permanently delete order in Supabase', rpcErr);
      } else {
        throw new Error('Supabase did not confirm permanent deletion of the order.');
      }
    }

    if (!deletedConfirmed) {
      // Verified direct deletion fallback respecting dependency rules
      if (confirmTestCleanup || safety.draftOrVoidInvoiceCount > 0) {
        const { error: invErr } = await supabase
          .from('invoices')
          .delete()
          .eq('order_id', orderUuid);
        if (invErr) {
          throw formatSupabaseError('Failed to remove related test/draft invoices from Supabase', invErr);
        }
      }

      if (confirmTestCleanup && safety.paymentCount > 0) {
        const { error: payErr } = await supabase
          .from('payments')
          .delete()
          .eq('order_id', orderUuid);
        if (payErr) {
          throw formatSupabaseError('Failed to remove related test payments from Supabase', payErr);
        }
      }

      const { error: itemsErr } = await supabase
        .from('order_items')
        .delete()
        .eq('order_id', orderUuid);
      if (itemsErr) {
        throw formatSupabaseError('Failed to delete order items from Supabase', itemsErr);
      }

      const { data: deletedRows, error: ordDelErr } = await supabase
        .from('orders')
        .delete()
        .eq('id', orderUuid)
        .select('id');

      if (ordDelErr) {
        if (ordDelErr.code === '23503') {
          throw new Error(
            `Cannot delete order ${safety.orderNumber} because related financial records still exist in Supabase.`
          );
        }
        throw formatSupabaseError('Failed to delete order from Supabase', ordDelErr);
      }

      if (!Array.isArray(deletedRows) || deletedRows.length === 0) {
        throw new Error(
          'Order could not be deleted in Supabase (0 rows affected). Please verify admin privileges and RLS policies.'
        );
      }
      deletedConfirmed = true;
    }

    if (deletedConfirmed) {
      cleanupLocalCaches(
        orderUuid,
        safety.orderNumber,
        confirmTestCleanup || safety.draftOrVoidInvoiceCount > 0 || (deletedInvoicesCount || 0) > 0
      );
      emitAdminDataUpdated(['orders', 'customers', 'invoices', 'kitchen', 'payments', 'dashboard']);
    }

    return {
      mode: 'hard_delete',
      orderId: orderUuid,
      orderNumber: safety.orderNumber,
      deleted: true,
      archived: false,
      deletedItemsCount,
      deletedInvoicesCount,
      deletedPaymentsCount,
    };
  },

  async archiveCancelledOrderSafely(idOrNumber: string, reason?: string): Promise<OrderDeleteResult> {
    await this.cancelOrderSafely(idOrNumber, reason, false);
    const archivedRes = await this.archiveOrderSafely(idOrNumber, reason);
    return {
      ...archivedRes,
      mode: 'cancel_archive',
    };
  },

  async delete(id: string): Promise<OrderDeleteResult> {
    return this.deleteOrderSafely(id);
  },

  /**
   * Safe idempotent migration of local storage orders into Supabase
   */
  async migrateExistingOrdersToSupabase(): Promise<{ migrated: number; errors: string[] }> {
    if (!isSupabaseConfigured) return { migrated: 0, errors: ['Supabase not configured'] };

    const localOrders = this.getAll();
    const result = { migrated: 0, errors: [] as string[] };

    try {
      const { data: dbOrders } = await supabase.from('orders').select('id, order_number');
      const existingOrderNumbers = new Set(
        (dbOrders || []).map((o) => o.order_number).filter(Boolean)
      );
      const existingIds = new Set((dbOrders || []).map((o) => o.id));

      for (const order of localOrders) {
        const orderNum = order.orderNumber || (order.id.startsWith('ORD-') ? order.id : null);
        if (orderNum && existingOrderNumbers.has(orderNum)) {
          continue; // Already migrated
        }
        if (existingIds.has(order.id)) {
          continue; // Already migrated
        }

        try {
          const orderUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(order.id)
            ? order.id
            : generateUuid();
          const targetNum = orderNum || `ORD-${String(result.migrated + 1).padStart(4, '0')}`;

          const combinedNotes = packOrderNotes(order, order.notes || '');

          const summary = calculateOrderPaymentSummary(order.totalAmount, order.payments);
          const basePayload = {
            id: orderUuid,
            order_number: targetNum,
            customer_id: order.customerId && isValidUuid(order.customerId) ? order.customerId : null,
            customer_name: order.customerName,
            phone: order.mobile,
            delivery_date: order.orderDate,
            order_status: order.status || 'Pending',
            advance_amount: summary.totalPaid,
            balance_amount: summary.balanceDue,
            total_amount: summary.totalAmount,
            guest_count: order.guestCount,
            notes: combinedNotes,
            payment_status: summary.paymentStatus,
          };

          const { error: ordErr } = await supabase.from('orders').insert(basePayload);
          if (ordErr) {
            result.errors.push(`Order ${targetNum}: ${ordErr.message}`);
            continue;
          }

          if (Array.isArray(order.items) && order.items.length > 0) {
            const itemRows = order.items.map((it) => ({
              order_id: orderUuid,
              dish_id: null,
              dish_name: it.dishName,
              quantity: it.quantity || null,
              unit: it.unit || 'Portions',
              price: it.price || 0,
            }));
            await supabase.from('order_items').insert(itemRows);
          }

          result.migrated++;
        } catch (err: any) {
          result.errors.push(`Order ${order.id}: ${err.message}`);
        }
      }
    } catch (err: any) {
      result.errors.push(`Migration query failed: ${err.message}`);
    }

    return result;
  },
};

// Background initial sync
if (typeof window !== 'undefined' && isSupabaseConfigured) {
  setTimeout(() => {
    orderService.syncFromSupabase().catch(() => {});
  }, 1200);
}
