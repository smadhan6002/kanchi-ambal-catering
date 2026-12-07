/**
 * paymentService — Centralized Supabase Payment Data Access Layer
 *
 * Strictly aligned with actual PostgreSQL `public.payments` schema:
 * - id (UUID)
 * - order_id (UUID)
 * - amount (NUMERIC)
 * - payment_method (TEXT)
 * - payment_date (TIMESTAMPTZ)
 * - notes (TEXT, nullable)
 * - created_at (TIMESTAMPTZ, nullable on historical records, DEFAULT NOW() on new records)
 * - transaction_reference (TEXT, nullable/optional)
 *
 * Note: Never references `updated_at` on `public.payments` and safely handles NULL `created_at`
 * timestamps by sorting primarily on `payment_date`.
 */
import type { OrderPayment, PaymentMethod } from '../types/admin';
import { supabase, isSupabaseConfigured } from '../lib/supabase';
import {
  calculateOrderPaymentSummary,
  roundCurrency,
  validatePaymentEntry,
  type OrderPaymentSummary,
} from '../utils/paymentCalculations';

const PAYMENT_BASE_COLUMNS = 'id, order_id, amount, payment_method, payment_date, notes';
const PAYMENT_EXTENDED_COLUMNS =
  'id, order_id, amount, payment_method, payment_date, notes, created_at, transaction_reference';

const orderLocks = new Map<string, Promise<unknown>>();

function withOrderPaymentLock<T>(orderUuid: string, fn: () => Promise<T>): Promise<T> {
  const prev = orderLocks.get(orderUuid) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  const cleanup = next
    .catch(() => {})
    .finally(() => {
      if (orderLocks.get(orderUuid) === cleanup) {
        orderLocks.delete(orderUuid);
      }
    });
  orderLocks.set(orderUuid, cleanup);
  return next;
}

export function isPaymentSchemaError(
  err: { code?: string; message?: string; details?: string } | null | undefined
): boolean {
  if (!err) return false;
  const code = err.code || '';
  const msg = `${err.message || ''} ${err.details || ''}`.toLowerCase();
  return (
    code === '42703' ||
    code === '42883' ||
    code === 'PGRST202' ||
    code === 'PGRST204' ||
    msg.includes('does not exist') ||
    msg.includes('could not find')
  );
}

/**
 * Normalizes a Supabase `public.payments` row into `OrderPayment`.
 * Never fabricates missing `created_at` timestamps; preserves `null`/`undefined` safely.
 */
export function mapPaymentRow(row: Record<string, any>): OrderPayment {
  let noteText = row.notes !== null && row.notes !== undefined ? String(row.notes) : '';
  let txRef =
    row.transaction_reference !== null && row.transaction_reference !== undefined
      ? String(row.transaction_reference).trim()
      : row.transaction_ref !== null && row.transaction_ref !== undefined
      ? String(row.transaction_ref).trim()
      : '';

  if (!txRef && noteText) {
    const refMatch = noteText.match(/^\[Ref:\s*([^\]]+)\]\s*(.*)$/i);
    if (refMatch) {
      txRef = refMatch[1].trim();
      noteText = refMatch[2].trim();
    }
  }

  const rawDate = row.payment_date ? String(row.payment_date) : '';
  const dateOnly = rawDate.includes('T') ? rawDate.split('T')[0] : rawDate;

  return {
    id: String(row.id),
    orderId: row.order_id ? String(row.order_id) : undefined,
    amount: roundCurrency(row.amount),
    date: dateOnly || new Date().toISOString().split('T')[0],
    method: (row.payment_method || 'UPI') as PaymentMethod,
    transactionRef: txRef || undefined,
    note: noteText || undefined,
    createdAt: row.created_at ? String(row.created_at) : undefined,
  };
}

/**
 * Deterministic chronological ordering by actual customer `payment_date`, then nullable `created_at`, then `id`.
 */
export function sortPaymentsChronologically(list: OrderPayment[]): OrderPayment[] {
  return [...list].sort((a, b) => {
    const dateDiff = (a.date || '').localeCompare(b.date || '');
    if (dateDiff !== 0) return dateDiff;

    const tsA = a.createdAt ? new Date(a.createdAt).getTime() : Number.MAX_SAFE_INTEGER;
    const tsB = b.createdAt ? new Date(b.createdAt).getTime() : Number.MAX_SAFE_INTEGER;
    const validA = Number.isFinite(tsA) ? tsA : Number.MAX_SAFE_INTEGER;
    const validB = Number.isFinite(tsB) ? tsB : Number.MAX_SAFE_INTEGER;
    if (validA !== validB) return validA - validB;

    return String(a.id).localeCompare(String(b.id));
  });
}

function toFriendlyLoadError(err: unknown, context: string): Error {
  console.error(`[paymentService] ${context}:`, err);
  return new Error('Unable to load payment history. Please retry.');
}

function toFriendlyMutationError(err: unknown, context: string, fallbackMessage: string): Error {
  console.error(`[paymentService] ${context}:`, err);
  if (err instanceof Error) {
    const msg = err.message;
    // Preserve actionable domain validation errors directly for the admin user
    if (
      msg.includes('exceeds') ||
      msg.includes('Duplicate') ||
      msg.includes('Total Amount') ||
      msg.includes('Payment amount') ||
      msg.includes('Payment method') ||
      msg.includes('payment date') ||
      msg.includes('Unable to load') ||
      msg.includes('not found') ||
      msg.includes('Unauthorized')
    ) {
      return err;
    }
  }
  return new Error(fallbackMessage);
}

function extractMissingColumnName(err: { message?: string; details?: string } | null | undefined): string | null {
  const text = `${err?.message || ''} ${err?.details || ''}`;
  // PostgREST format: Could not find the 'admin_notes' column of 'orders' in the schema cache
  const pgrstMatch = text.match(/Could not find the ['"]([a-zA-Z0-9_]+)['"] column/i);
  if (pgrstMatch) return pgrstMatch[1];
  // Postgres format: column "admin_notes" of relation "orders" does not exist
  const pgMatch = text.match(/column\s+(?:[a-zA-Z0-9_]+\.)?["']?([a-zA-Z0-9_]+)["']?\s+(?:of relation\s+["'][a-zA-Z0-9_]+["']\s+)?does not exist/i);
  if (pgMatch) return pgMatch[1];
  return null;
}

/**
 * Synchronizes order payment summary and editable order fields in `public.orders`.
 * Dynamically strips missing optional schema columns if older DB migrations haven't run yet,
 * verifies via `.select('*').maybeSingle()` that an actual row was updated, and returns the saved DB row.
 */
export async function syncOrderSummaryColumns(
  orderUuid: string,
  summary: OrderPaymentSummary,
  extraFields: Record<string, any> = {}
): Promise<Record<string, any> | null> {
  if (!isSupabaseConfigured) return null;

  const workingPayload: Record<string, any> = {
    total_amount: summary.totalAmount,
    advance_amount: summary.totalPaid,
    paid_amount: summary.totalPaid,
    balance_paid: 0,
    balance_amount: summary.balanceDue,
    payment_status: summary.paymentStatus,
    payments: summary.payments,
    ...extraFields,
  };

  const optionalOrderCols = new Set([
    'paid_amount',
    'balance_paid',
    'payments',
    'status',
    'admin_notes',
    'updated_at',
  ]);

  let updatedRow: Record<string, any> | null = null;
  let lastError: any = null;

  for (let attempt = 0; attempt < 6; attempt++) {
    const { data, error } = await supabase
      .from('orders')
      .update(workingPayload)
      .eq('id', orderUuid)
      .select('*')
      .maybeSingle();

    if (!error) {
      updatedRow = data as Record<string, any> | null;
      lastError = null;
      break;
    }

    lastError = error;
    if (!isPaymentSchemaError(error)) {
      break;
    }

    const missingCol = extractMissingColumnName(error);
    console.warn('[paymentService] Optional orders column unavailable, adapting payload:', missingCol || error.message);

    if (missingCol && Object.prototype.hasOwnProperty.call(workingPayload, missingCol)) {
      delete workingPayload[missingCol];
      continue;
    }

    // Fallback bulk strip of optional columns if missing column name couldn't be parsed
    let removedAny = false;
    for (const optCol of optionalOrderCols) {
      if (Object.prototype.hasOwnProperty.call(workingPayload, optCol)) {
        delete workingPayload[optCol];
        removedAny = true;
      }
    }
    if (!removedAny) break;
  }

  if (lastError) {
    console.error('[paymentService] syncOrderSummaryColumns failed:', lastError);
    throw new Error(`Order details could not be saved in Supabase: ${lastError.message}`);
  }

  if (!updatedRow) {
    console.error('[paymentService] Orders update returned 0 rows for id:', orderUuid);
    throw new Error(
      'Order update did not modify any database row. Please refresh, verify admin permissions, and retry.'
    );
  }

  return updatedRow;
}

export const paymentService = {
  /**
   * Fetches all valid payment rows for one order directly from `public.payments`.
   * Orders by `payment_date` in SQL (safe when `created_at` is NULL) and retries base columns
   * if `transaction_reference` / `created_at` are unavailable in schema cache.
   * Throws on DB/network errors — NEVER returns an empty array on failure.
   */
  async fetchPaymentsForOrder(orderUuid: string): Promise<OrderPayment[]> {
    if (!isSupabaseConfigured) return [];

    let { data, error } = await supabase
      .from('payments')
      .select(PAYMENT_EXTENDED_COLUMNS)
      .eq('order_id', orderUuid)
      .order('payment_date', { ascending: true });

    if (error && isPaymentSchemaError(error)) {
      console.warn('[paymentService] Retrying payment fetch with base schema columns:', error.message);
      const retry = await supabase
        .from('payments')
        .select(PAYMENT_BASE_COLUMNS)
        .eq('order_id', orderUuid)
        .order('payment_date', { ascending: true });
      data = retry.data as typeof data;
      error = retry.error;
    }

    if (error) {
      throw toFriendlyLoadError(error, `fetchPaymentsForOrder(${orderUuid})`);
    }

    const mapped = (Array.isArray(data) ? data : [])
      .map((r) => mapPaymentRow(r as Record<string, any>))
      .filter((p) => roundCurrency(p.amount) > 0);

    return sortPaymentsChronologically(mapped);
  },

  /**
   * Batch-fetches genuine payments for multiple orders cleanly from `public.payments`.
   */
  async fetchPaymentsForOrders(orderUuids: string[]): Promise<Record<string, OrderPayment[]>> {
    const map: Record<string, OrderPayment[]> = {};
    if (!isSupabaseConfigured || orderUuids.length === 0) return map;

    let { data, error } = await supabase
      .from('payments')
      .select(PAYMENT_EXTENDED_COLUMNS)
      .in('order_id', orderUuids)
      .order('payment_date', { ascending: true });

    if (error && isPaymentSchemaError(error)) {
      console.warn('[paymentService] Retrying batch payment fetch with base schema columns:', error.message);
      const retry = await supabase
        .from('payments')
        .select(PAYMENT_BASE_COLUMNS)
        .in('order_id', orderUuids)
        .order('payment_date', { ascending: true });
      data = retry.data as typeof data;
      error = retry.error;
    }

    if (error) {
      throw toFriendlyLoadError(error, 'fetchPaymentsForOrders');
    }

    (Array.isArray(data) ? data : []).forEach((row) => {
      const payment = mapPaymentRow(row as Record<string, any>);
      if (roundCurrency(payment.amount) <= 0 || !payment.orderId) return;
      if (!map[payment.orderId]) map[payment.orderId] = [];
      map[payment.orderId].push(payment);
    });

    Object.keys(map).forEach((oid) => {
      map[oid] = sortPaymentsChronologically(map[oid]);
    });

    return map;
  },

  /**
   * Serialized, validated insertion into `public.payments` with atomic recalculation of `public.orders`.
   */
  async insertPayment(input: {
    orderUuid: string;
    totalAmount: number;
    payment: Omit<OrderPayment, 'id'>;
    isSettlementConfirmation?: boolean;
  }): Promise<{ payments: OrderPayment[]; payment: OrderPayment; summary: OrderPaymentSummary }> {
    return withOrderPaymentLock(input.orderUuid, async () => {
      try {
        // 1. Retrieve authoritative live payments BEFORE validating balance due
        const livePayments = await this.fetchPaymentsForOrder(input.orderUuid);

        // Fetch authoritative order total_amount if caller passed undefined/0 mismatch
        const { data: ordRow, error: ordErr } = await supabase
          .from('orders')
          .select('id, total_amount')
          .eq('id', input.orderUuid)
          .maybeSingle();

        if (ordErr) {
          throw toFriendlyLoadError(ordErr, `verifyOrderTotal(${input.orderUuid})`);
        }
        if (!ordRow) {
          throw new Error('Order record was not found in Supabase.');
        }

        const effectiveTotal = roundCurrency(
          input.totalAmount > 0 ? input.totalAmount : Number(ordRow.total_amount) || 0
        );

        const validation = validatePaymentEntry({
          amount: Number(input.payment.amount),
          date: input.payment.date,
          method: input.payment.method,
          transactionRef: input.payment.transactionRef,
          note: input.payment.note,
          totalAmount: effectiveTotal,
          existingPayments: livePayments,
          isSettlementConfirmation: input.isSettlementConfirmation,
        });
        if (!validation.valid) {
          throw new Error(validation.errorEn || 'Payment validation failed.');
        }

        const cleanAmount = roundCurrency(input.payment.amount);
        const cleanMethod = input.payment.method;
        const isoDate = `${input.payment.date}T00:00:00.000Z`;
        const cleanRef = input.payment.transactionRef?.trim() || null;
        const cleanNote = input.payment.note?.trim() || null;

        let createdId: string | undefined;
        let rpcDone = false;

        // If caller edited Total Amount concurrently in UI, ensure orders.total_amount matches before RPC check
        if (roundCurrency(ordRow.total_amount) !== effectiveTotal) {
          const { data: totRow, error: totErr } = await supabase
            .from('orders')
            .update({ total_amount: effectiveTotal })
            .eq('id', input.orderUuid)
            .select('id')
            .maybeSingle();
          if (totErr) {
            throw new Error(`Unable to update order total amount: ${totErr.message}`);
          }
          if (!totRow) {
            throw new Error('Unable to verify order total update in database (0 rows modified).');
          }
        }

        // 2. Try atomic PostgreSQL RPC using exact `p_transaction_reference` parameter
        try {
          const { data: rpcRes, error: rpcErr } = await supabase.rpc('record_order_payment', {
            p_order_id: input.orderUuid,
            p_amount: cleanAmount,
            p_payment_method: cleanMethod,
            p_payment_date: isoDate,
            p_notes: cleanNote,
            p_transaction_reference: cleanRef,
          });

          if (!rpcErr && rpcRes && rpcRes.payment_id) {
            createdId = String(rpcRes.payment_id);
            rpcDone = true;
          } else if (rpcErr && !isPaymentSchemaError(rpcErr)) {
            throw new Error(rpcErr.message);
          }
        } catch (rpcEx: any) {
          if (rpcEx instanceof Error && !isPaymentSchemaError({ message: rpcEx.message })) {
            throw rpcEx;
          }
        }

        // 3. Direct insert against confirmed `public.payments` schema columns (zero `updated_at`)
        if (!rpcDone) {
          let { data: insRows, error: insErr } = await supabase
            .from('payments')
            .insert({
              order_id: input.orderUuid,
              amount: cleanAmount,
              payment_method: cleanMethod,
              payment_date: isoDate,
              transaction_reference: cleanRef,
              notes: cleanNote,
            })
            .select(PAYMENT_EXTENDED_COLUMNS);

          if (insErr && isPaymentSchemaError(insErr)) {
            console.warn('[paymentService] Falling back to base payment insert:', insErr.message);
            const fallbackNotes = cleanRef
              ? `[Ref: ${cleanRef}] ${cleanNote || ''}`.trim()
              : cleanNote;
            const retry = await supabase
              .from('payments')
              .insert({
                order_id: input.orderUuid,
                amount: cleanAmount,
                payment_method: cleanMethod,
                payment_date: isoDate,
                notes: fallbackNotes,
              })
              .select(PAYMENT_BASE_COLUMNS);
            insRows = retry.data as typeof insRows;
            insErr = retry.error;
          }

          if (insErr) {
            throw insErr;
          }
          if (!insRows || insRows.length === 0) {
            throw new Error('Database did not return the saved payment record.');
          }
          createdId = String(insRows[0].id);
        }

        // 4. Re-query authoritative payment history and update `public.orders` summary columns
        const freshPayments = await this.fetchPaymentsForOrder(input.orderUuid);
        const summary = calculateOrderPaymentSummary(effectiveTotal, freshPayments);
        await syncOrderSummaryColumns(input.orderUuid, summary);

        const created =
          freshPayments.find((p) => p.id === createdId) ||
          freshPayments[freshPayments.length - 1];

        return { payments: freshPayments, payment: created, summary };
      } catch (err) {
        throw toFriendlyMutationError(
          err,
          `insertPayment(${input.orderUuid})`,
          'Payment could not be saved. Please try again.'
        );
      }
    });
  },

  /**
   * Serialized, validated update of an existing `public.payments` row.
   */
  async updatePayment(input: {
    orderUuid: string;
    paymentId: string;
    totalAmount: number;
    changes: Partial<OrderPayment>;
  }): Promise<{ payments: OrderPayment[]; summary: OrderPaymentSummary }> {
    return withOrderPaymentLock(input.orderUuid, async () => {
      try {
        const livePayments = await this.fetchPaymentsForOrder(input.orderUuid);
        const target = livePayments.find((p) => p.id === input.paymentId);
        if (!target) {
          throw new Error('Payment record not found.');
        }

        const effectiveTotal = roundCurrency(input.totalAmount);
        const nextAmount = roundCurrency(
          input.changes.amount !== undefined ? input.changes.amount : target.amount
        );
        const nextDate = input.changes.date !== undefined ? input.changes.date : target.date;
        const nextMethod =
          input.changes.method !== undefined ? input.changes.method : target.method;
        const nextRef =
          input.changes.transactionRef !== undefined
            ? input.changes.transactionRef
            : target.transactionRef;
        const nextNote =
          input.changes.note !== undefined ? input.changes.note : target.note;

        const validation = validatePaymentEntry({
          amount: nextAmount,
          date: nextDate,
          method: nextMethod,
          transactionRef: nextRef,
          note: nextNote,
          totalAmount: effectiveTotal,
          existingPayments: livePayments,
          editingPaymentId: input.paymentId,
        });
        if (!validation.valid) {
          throw new Error(validation.errorEn || 'Invalid payment details.');
        }

        const cleanRef = nextRef?.trim() || null;
        const cleanNote = nextNote?.trim() || null;
        const isoDate = `${nextDate}T00:00:00.000Z`;
        let rpcDone = false;

        try {
          const { error: rpcErr } = await supabase.rpc('update_order_payment', {
            p_payment_id: input.paymentId,
            p_amount: nextAmount,
            p_payment_method: nextMethod,
            p_payment_date: isoDate,
            p_notes: cleanNote,
            p_transaction_reference: cleanRef,
          });
          if (!rpcErr) {
            rpcDone = true;
          } else if (!isPaymentSchemaError(rpcErr)) {
            throw new Error(rpcErr.message);
          }
        } catch (rpcEx: any) {
          if (rpcEx instanceof Error && !isPaymentSchemaError({ message: rpcEx.message })) {
            throw rpcEx;
          }
        }

        if (!rpcDone) {
          let { error: updErr } = await supabase
            .from('payments')
            .update({
              amount: nextAmount,
              payment_method: nextMethod,
              payment_date: isoDate,
              transaction_reference: cleanRef,
              notes: cleanNote,
            })
            .eq('id', input.paymentId)
            .eq('order_id', input.orderUuid);

          if (updErr && isPaymentSchemaError(updErr)) {
            console.warn('[paymentService] Falling back to base payment update:', updErr.message);
            const fallbackNotes = cleanRef
              ? `[Ref: ${cleanRef}] ${cleanNote || ''}`.trim()
              : cleanNote;
            const retry = await supabase
              .from('payments')
              .update({
                amount: nextAmount,
                payment_method: nextMethod,
                payment_date: isoDate,
                notes: fallbackNotes,
              })
              .eq('id', input.paymentId)
              .eq('order_id', input.orderUuid);
            updErr = retry.error;
          }

          if (updErr) {
            throw updErr;
          }
        }

        const freshPayments = await this.fetchPaymentsForOrder(input.orderUuid);
        const summary = calculateOrderPaymentSummary(effectiveTotal, freshPayments);
        await syncOrderSummaryColumns(input.orderUuid, summary);

        return { payments: freshPayments, summary };
      } catch (err) {
        throw toFriendlyMutationError(
          err,
          `updatePayment(${input.orderUuid}, ${input.paymentId})`,
          'Payment could not be updated. Please try again.'
        );
      }
    });
  },

  /**
   * Serialized deletion from `public.payments` and atomic order recalculation.
   */
  async deletePayment(input: {
    orderUuid: string;
    paymentId: string;
    totalAmount: number;
  }): Promise<{ payments: OrderPayment[]; summary: OrderPaymentSummary }> {
    return withOrderPaymentLock(input.orderUuid, async () => {
      try {
        let rpcDone = false;

        try {
          const { error: rpcErr } = await supabase.rpc('delete_order_payment', {
            p_payment_id: input.paymentId,
          });
          if (!rpcErr) {
            rpcDone = true;
          } else if (!isPaymentSchemaError(rpcErr)) {
            throw new Error(rpcErr.message);
          }
        } catch (rpcEx: any) {
          if (rpcEx instanceof Error && !isPaymentSchemaError({ message: rpcEx.message })) {
            throw rpcEx;
          }
        }

        if (!rpcDone) {
          const { error: delErr } = await supabase
            .from('payments')
            .delete()
            .eq('id', input.paymentId)
            .eq('order_id', input.orderUuid);

          if (delErr) {
            throw delErr;
          }
        }

        const freshPayments = await this.fetchPaymentsForOrder(input.orderUuid);
        const summary = calculateOrderPaymentSummary(input.totalAmount, freshPayments);
        await syncOrderSummaryColumns(input.orderUuid, summary);

        return { payments: freshPayments, summary };
      } catch (err) {
        throw toFriendlyMutationError(
          err,
          `deletePayment(${input.orderUuid}, ${input.paymentId})`,
          'Payment could not be deleted. Please try again.'
        );
      }
    });
  },
};
