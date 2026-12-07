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
  isPaymentSchemaError,
  syncOrderSummaryColumns,
} from './paymentService';

const ORDERS_KEY = 'annapoorna_orders';
const ORDER_COUNTER_KEY = 'annapoorna_order_counter';
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function getCounter(): number {
  return parseInt(localStorage.getItem(ORDER_COUNTER_KEY) || '0', 10);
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

  localStorage.setItem(ORDER_COUNTER_KEY, String(next));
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
  event_address?: string | null;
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
  invoice_generated?: boolean | null;
  created_at?: string;
  updated_at?: string;
}

function parsePackedNotes(notesStr?: string | null): {
  eventAddress: string;
  eventType: string;
  orderSource: string;
  cleanNotes: string;
} {
  let eventAddress = '';
  let eventType = '';
  let orderSource = 'Website';
  let cleanNotes = notesStr || '';

  if (cleanNotes) {
    // Check bracket format: [Address: ...] [Event: ...] [Source: ...]
    const addrMatch = cleanNotes.match(/\[Address:\s*([^\]]+)\]/);
    if (addrMatch) {
      eventAddress = addrMatch[1].trim();
      cleanNotes = cleanNotes.replace(addrMatch[0], '').trim();
    }
    const eventMatch = cleanNotes.match(/\[Event:\s*([^\]]+)\]/);
    if (eventMatch) {
      eventType = eventMatch[1].trim();
      cleanNotes = cleanNotes.replace(eventMatch[0], '').trim();
    }
    const srcMatch = cleanNotes.match(/\[Source:\s*([^\]]+)\]/);
    if (srcMatch) {
      orderSource = srcMatch[1].trim();
      cleanNotes = cleanNotes.replace(srcMatch[0], '').trim();
    }

    // Check pipe format: Address: ... | Event: ... | Source: ...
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

  return { eventAddress, eventType, orderSource, cleanNotes };
}

function mapRowToOrder(row: SupabaseOrderRow): Order {
  const rawPayments = Array.isArray(row.payments) ? (row.payments as OrderPayment[]) : [];
  const validPayments = getValidOrderPayments(rawPayments);
  const summary = calculateOrderPaymentSummary(Number(row.total_amount) || 0, validPayments);
  const parsed = parsePackedNotes(row.notes);

  const eventAddress = row.event_address || parsed.eventAddress || 'Not specified';
  const eventType = row.event_type || parsed.eventType || undefined;
  const orderSource = (row.order_source || parsed.orderSource || 'Website') as Order['orderSource'];
  const notes = parsed.cleanNotes;

  const orderNum =
    row.order_number ||
    (row.id && row.id.startsWith('ORD-') ? row.id : `ORD-${String(row.id).slice(0, 4).toUpperCase()}`);

  return {
    id: row.id,
    orderNumber: orderNum,
    customerId: row.customer_id || undefined,
    customerName: row.customer_name || 'Customer',
    mobile: row.mobile || row.phone || '',
    alternativeMobile: row.alternative_mobile || undefined,
    orderSource,
    eventAddress,
    eventType,
    orderDate: row.order_date || row.delivery_date || new Date().toISOString().split('T')[0],
    deliveryTime: row.delivery_time || undefined,
    guestCount: row.guest_count !== null && row.guest_count !== undefined ? Number(row.guest_count) : null,
    items: [], // Will be filled from order_items
    foodQuantities: Array.isArray(row.food_quantities) ? row.food_quantities : undefined,
    totalAmount: summary.totalAmount,
    advanceAmount: summary.totalPaid,
    balancePaid: 0,
    payments: summary.payments,
    paymentStatus: summary.paymentStatus,
    status: (row.status || row.order_status || 'Pending') as OrderStatus,
    kitchenSheetStatus: (row.kitchen_sheet_status as Order['kitchenSheetStatus']) || 'Not Prepared',
    notes,
    adminNotes: row.admin_notes || undefined,
    invoiceGenerated: Boolean(row.invoice_generated),
    createdAt: row.created_at || new Date().toISOString(),
    updatedAt: row.updated_at || undefined,
  };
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

function mapOrderToRow(order: Order, orderUuid: string, orderNumber: string): Record<string, any> {
  const combinedNotes = `[Address: ${order.eventAddress || 'Not specified'}] [Event: ${order.eventType || 'Catering'}] [Source: ${order.orderSource || 'Website'}] ${order.notes || ''}`.trim();
  const summary = calculateOrderPaymentSummary(order.totalAmount, order.payments);

  return {
    id: orderUuid,
    order_number: orderNumber,
    customer_id: order.customerId || null,
    customer_name: order.customerName,
    mobile: order.mobile,
    phone: order.mobile,
    alternative_mobile: order.alternativeMobile || null,
    order_source: order.orderSource || 'Website',
    event_address: order.eventAddress,
    event_type: order.eventType || null,
    order_date: order.orderDate,
    delivery_date: order.orderDate,
    delivery_time: order.deliveryTime || null,
    guest_count: order.guestCount,
    food_quantities: order.foodQuantities || [],
    total_amount: summary.totalAmount,
    advance_amount: summary.totalPaid,
    paid_amount: summary.totalPaid,
    balance_paid: 0,
    balance_amount: summary.balanceDue,
    payment_status: summary.paymentStatus,
    payments: summary.payments,
    status: order.status || 'Pending',
    order_status: order.status || 'Pending',
    kitchen_sheet_status: order.kitchenSheetStatus || 'Not Prepared',
    notes: combinedNotes,
    admin_notes: order.adminNotes || null,
    invoice_generated: Boolean(order.invoiceGenerated),
    created_at: order.createdAt,
  };
}

export const orderService = {
  /**
   * Synchronizes orders and items directly from Supabase
   */
  async syncFromSupabase(): Promise<Order[]> {
    if (!(await hasAuthenticatedSession())) return this.getAll();

    try {
      const { data: orderRows, error: ordErr } = await supabase
        .from('orders')
        .select('*')
        .order('created_at', { ascending: false });

      if (ordErr) {
        console.warn('Failed to load orders from Supabase:', ordErr.message);
        return this.getAll();
      }

      if (Array.isArray(orderRows)) {
        const itemsByOrderId: Record<string, Order['items']> = {};
        let paymentsByOrderId: Record<string, OrderPayment[]> = {};
        let paymentsQuerySucceeded = false;

        if (orderRows.length > 0) {
          const orderIds = orderRows.map((r) => r.id);

          // Fetch items
          const { data: itemRows } = await supabase
            .from('order_items')
            .select('*')
            .in('order_id', orderIds);

          if (Array.isArray(itemRows)) {
            itemRows.forEach((it) => {
              if (!itemsByOrderId[it.order_id]) itemsByOrderId[it.order_id] = [];
              itemsByOrderId[it.order_id].push({
                dishId: it.dish_id || it.dish_name,
                dishName: it.dish_name,
                categoryId: it.category_id || 'starters',
                quantity: it.quantity ? Number(it.quantity) : undefined,
                unit: it.unit || undefined,
                notes: it.notes || undefined,
              });
            });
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
          const ord = mapRowToOrder(row);
          const dbItems = itemsByOrderId[ord.id] || (ord.orderNumber ? itemsByOrderId[ord.orderNumber] : null);
          const localMatch = localMap.get(ord.orderNumber || ord.id);
          ord.items = (dbItems && dbItems.length > 0) ? dbItems : (localMatch?.items || []);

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

  async create(data: Omit<Order, 'id' | 'createdAt' | 'invoiceGenerated'>): Promise<Order> {
    const orders = this.getAll();
    const validPayments = getValidOrderPayments(data.payments || []);
    const initialSummary = calculateOrderPaymentSummary(data.totalAmount, validPayments);

    const orderNumber = generateOrderId(orders);
    const orderUuid = generateUuid();

    const order: Order = {
      ...data,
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

      // Only use public anonymous submit_order RPC when there are no admin-recorded payments
      if (validPayments.length === 0) {
        try {
          const rpcPayload = {
            customer_name: data.customerName,
            mobile: data.mobile,
            alternative_mobile: data.alternativeMobile || null,
            event_address: data.eventAddress,
            event_type: data.eventType || 'Catering',
            order_date: data.orderDate,
            delivery_time: data.deliveryTime || null,
            guest_count: data.guestCount || null,
            notes: data.notes || '',
            food_quantities: data.foodQuantities || [],
            items: (data.items || []).map((it) => ({
              dish_id: it.dishId,
              dish_name: it.dishName,
              category_id: it.categoryId,
              quantity: it.quantity || null,
              unit: it.unit || 'Portions',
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
              },
              order.totalAmount,
              []
            ).order;
            orders.unshift(savedOrder);
            localStorage.setItem(ORDERS_KEY, JSON.stringify(orders));
            return savedOrder;
          } else if (rpcErr) {
            console.warn('[orderService] RPC submit_order fallback to direct insert:', rpcErr.message);
          }
        } catch (rpcEx) {
          console.warn('[orderService] RPC call exception, continuing with direct insert:', rpcEx);
        }
      }

      const fullRow = mapOrderToRow(order, orderUuid, orderNumber);
      let ordResult = await supabase.from('orders').insert(fullRow);

      // If full row fails due to missing schema columns, fallback to base table schema
      if (ordResult.error && isPaymentSchemaError(ordResult.error)) {
        console.warn('[orderService] Full row insert failed, attempting base schema fallback:', ordResult.error.message);
        const combinedNotes = `[Address: ${order.eventAddress || 'Not specified'}] [Event: ${order.eventType || 'Catering'}] [Source: ${order.orderSource || 'Website'}] ${order.notes || ''}`.trim();

        const baseRow = {
          id: orderUuid,
          order_number: orderNumber,
          customer_name: data.customerName,
          phone: data.mobile,
          delivery_date: data.orderDate,
          order_status: data.status || 'Pending',
          total_amount: initialSummary.totalAmount,
          advance_amount: initialSummary.totalPaid,
          balance_amount: initialSummary.balanceDue,
          guest_count: data.guestCount,
          notes: combinedNotes,
          payment_status: initialSummary.paymentStatus,
        };

        ordResult = await supabase.from('orders').insert(baseRow);
      }

      if (ordResult.error) {
        console.error('[orderService] Supabase order insertion failed:', {
          code: ordResult.error.code,
          message: ordResult.error.message,
          details: ordResult.error.details,
          hint: ordResult.error.hint,
        });
        throw new Error(
          `Supabase Error (${ordResult.error.code || 'UNKNOWN'}): ${ordResult.error.message}`
        );
      }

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

      console.log(`[orderService] Order ${orderNumber} created successfully in Supabase.`);

      // 2. Insert order items
      if (Array.isArray(data.items) && data.items.length > 0) {
        const fullItemRows = data.items.map((it) => ({
          order_id: orderUuid,
          dish_id: it.dishId,
          dish_name: it.dishName,
          category_id: it.categoryId,
          quantity: it.quantity || null,
          unit: it.unit || 'Portions',
          price: it.price || 0,
          notes: it.notes || null,
        }));

        let itemResult = await supabase.from('order_items').insert(fullItemRows);

        if (itemResult.error) {
          console.warn('[orderService] Dish item insert with dish_id failed, attempting with dish_id: null:', itemResult.error.message);
          const baseItemRows = data.items.map((it) => ({
            order_id: orderUuid,
            dish_id: null,
            dish_name: it.dishName,
            quantity: it.quantity || null,
            unit: it.unit || 'Portions',
            price: it.price || 0,
          }));

          const fallbackItemResult = await supabase.from('order_items').insert(baseItemRows);
          if (fallbackItemResult.error) {
            console.error('[orderService] Critical: order_items insert failed:', fallbackItemResult.error);
            throw new Error(`Order created, but items could not be saved: ${fallbackItemResult.error.message}`);
          }
        }
        console.log(`[orderService] Successfully persisted ${data.items.length} items to public.order_items.`);
      }
    }

    // 3. Update local cache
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
        status: nextOrder.status,
        invoice_generated: Boolean(nextOrder.invoiceGenerated),
      };
      if (changes.notes !== undefined) {
        extra.notes = nextOrder.notes;
      }
      if (changes.adminNotes !== undefined) {
        extra.admin_notes = nextOrder.adminNotes || null;
      }
      await syncOrderSummaryColumns(orderUuid, summary, extra).catch((err) => {
        console.warn('[orderService] Supabase update warning:', err.message);
      });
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

    const mappedOrder = mapRowToOrder(ordRow as SupabaseOrderRow);
    const localMatch = this.getById(orderUuid) || this.getById(mappedOrder.orderNumber || orderId);

    if (Array.isArray(itemRows) && itemRows.length > 0) {
      mappedOrder.items = itemRows.map((it: any) => ({
        dishId: it.dish_id || it.dish_name,
        dishName: it.dish_name,
        categoryId: it.category_id || 'starters',
        quantity: it.quantity ? Number(it.quantity) : undefined,
        unit: it.unit || undefined,
        notes: it.notes || undefined,
      }));
    } else if (localMatch?.items?.length) {
      mappedOrder.items = localMatch.items;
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
   * Updates Total Amount and order details in Supabase, recalculating balance & payment_status
   * while strictly preserving all existing payment history records
   */
  async updateOrderTotalAndDetails(
    orderId: string,
    data: {
      totalAmount: number;
      status?: OrderStatus;
      notes?: string;
      adminNotes?: string;
    }
  ): Promise<Order> {
    const totalAmt = roundCurrency(data.totalAmount);
    if (isNaN(totalAmt) || totalAmt < 0) {
      throw new Error('Total amount must be ₹0 or greater.');
    }

    const orderUuid = await this.resolveOrderUuid(orderId);
    const cleanInputNotes = (data.notes ?? '').replace(/\r\n/g, '\n').trim();
    const cleanInputAdminNotes = (data.adminNotes ?? '').replace(/\r\n/g, '\n').trim();

    let freshPayments: OrderPayment[];
    let freshOrderRow: SupabaseOrderRow | null = null;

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
    } else {
      freshPayments = await this.getPaymentsForOrder(orderUuid);
    }

    const existingOrder = freshOrderRow
      ? mapRowToOrder(freshOrderRow)
      : this.getById(orderId) || this.getById(orderUuid);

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
    if ((!baseOrder.items || baseOrder.items.length === 0) && existingLocalItems?.length) {
      baseOrder.items = existingLocalItems;
    }

    const combinedNotes = `[Address: ${baseOrder.eventAddress || 'Not specified'}] [Event: ${baseOrder.eventType || 'Catering'}] [Source: ${baseOrder.orderSource || 'Website'}] ${data.notes !== undefined ? cleanInputNotes : (baseOrder.notes || '')}`.trim();

    const preSave = applySummaryToOrder(
      {
        ...baseOrder,
        status: data.status ?? baseOrder.status,
        notes: data.notes !== undefined ? cleanInputNotes : baseOrder.notes,
        adminNotes: data.adminNotes !== undefined ? (cleanInputAdminNotes || undefined) : baseOrder.adminNotes,
      },
      totalAmt,
      freshPayments
    );

    let finalOrder = preSave.order;

    if (isSupabaseConfigured) {
      const extra: Record<string, any> = {};
      if (data.status) {
        extra.order_status = data.status;
        extra.status = data.status;
      }
      if (data.notes !== undefined) {
        extra.notes = combinedNotes;
      }
      if (data.adminNotes !== undefined) {
        extra.admin_notes = cleanInputAdminNotes || null;
      }

      const savedDbRow = await syncOrderSummaryColumns(orderUuid, preSave.summary, extra);
      if (savedDbRow) {
        const mappedSaved = mapRowToOrder(savedDbRow as SupabaseOrderRow);
        mappedSaved.items = baseOrder.items;
        // Preserve normalized adminNotes/notes consistent with saved values cleanly
        if (savedDbRow.admin_notes === undefined && data.adminNotes !== undefined) {
          mappedSaved.adminNotes = cleanInputAdminNotes || undefined;
        }
        finalOrder = applySummaryToOrder(mappedSaved, mappedSaved.totalAmount, freshPayments).order;
      }
    }

    const all = this.getAll();
    const idx = all.findIndex((o) => o.id === orderId || o.orderNumber === orderId || o.id === orderUuid);
    if (idx !== -1) {
      all[idx] = { ...all[idx], ...finalOrder };
    } else {
      all.unshift(finalOrder);
    }
    localStorage.setItem(ORDERS_KEY, JSON.stringify(all));

    return finalOrder;
  },

  markInvoiceGenerated(id: string): Promise<Order | undefined> {
    return this.update(id, { invoiceGenerated: true });
  },

  async delete(id: string): Promise<void> {
    const orders = this.getAll().filter((o) => o.id !== id && o.orderNumber !== id);
    localStorage.setItem(ORDERS_KEY, JSON.stringify(orders));

    if (isSupabaseConfigured) {
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
      if (isUuid) {
        await supabase.from('payments').delete().eq('order_id', id);
        await supabase.from('order_items').delete().eq('order_id', id);
        await supabase.from('orders').delete().eq('id', id);
      } else {
        const { data } = await supabase.from('orders').select('id').eq('order_number', id).maybeSingle();
        if (data && data.id) {
          await supabase.from('payments').delete().eq('order_id', data.id);
          await supabase.from('order_items').delete().eq('order_id', data.id);
          await supabase.from('orders').delete().eq('id', data.id);
        } else {
          await supabase.from('orders').delete().eq('order_number', id);
        }
      }
    }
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

          const combinedNotes = `[Address: ${order.eventAddress || 'Not specified'}] [Event: ${order.eventType || 'Catering'}] [Source: ${order.orderSource || 'Website'}] ${order.notes || ''}`.trim();

          const summary = calculateOrderPaymentSummary(order.totalAmount, order.payments);
          const basePayload = {
            id: orderUuid,
            order_number: targetNum,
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
