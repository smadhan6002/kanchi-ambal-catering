/**
 * invoiceService — Invoice persistence & historical revision tracking with Supabase & local storage.
 */
import type { Invoice, Order } from '../types/admin';
import { supabase, isSupabaseConfigured, hasAuthenticatedSession } from '../lib/supabase';
import { orderService } from './orderService';
import {
  calculateOrderPaymentSummary,
  normalizePaymentStatus,
  roundCurrency,
} from '../utils/paymentCalculations';

const INVOICES_KEY = 'annapoorna_invoices';
const INV_COUNTER_KEY = 'annapoorna_invoice_counter';

export function generateUUID(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function getCounter(existingInvoices: Invoice[] = []): number {
  let max = parseInt(localStorage.getItem(INV_COUNTER_KEY) || '0', 10);
  for (const inv of existingInvoices) {
    const match = (inv.id || '').match(/^INV-(\d+)/i);
    if (match) {
      const parsed = parseInt(match[1], 10);
      if (!isNaN(parsed) && parsed > max) max = parsed;
    }
  }
  return max;
}

function generateInvoiceNumber(existingInvoices: Invoice[] = []): string {
  const n = getCounter(existingInvoices) + 1;
  localStorage.setItem(INV_COUNTER_KEY, String(n));
  return `INV-${String(n).padStart(4, '0')}`;
}

function isMissingColumnError(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  const code = err.code || '';
  const msg = (err.message || '').toLowerCase();
  return code === '42703' || code === 'PGRST204' || msg.includes('does not exist') || msg.includes('could not find');
}

function mapRowToInvoice(row: Record<string, any>): Invoice {
  return {
    id: String(row.invoice_number || row.id),
    dbId: row.id ? String(row.id) : undefined,
    orderId: String(row.order_id),
    orderNumber: row.order_number ? String(row.order_number) : undefined,
    revisionNumber: row.revision_number ? Number(row.revision_number) : 1,
    totalAmount: row.total_amount !== null && row.total_amount !== undefined ? roundCurrency(row.total_amount) : undefined,
    paidAmount: row.paid_amount !== null && row.paid_amount !== undefined ? roundCurrency(row.paid_amount) : undefined,
    balanceAmount: row.balance_amount !== null && row.balance_amount !== undefined ? roundCurrency(row.balance_amount) : undefined,
    paymentStatus: row.payment_status ? normalizePaymentStatus(row.payment_status) : undefined,
    paymentSnapshot: Array.isArray(row.payment_snapshot) ? row.payment_snapshot : undefined,
    generatedAt: String(row.generated_at || row.created_at || row.invoice_date || new Date().toISOString()),
  };
}

function hasSnapshotChanged(latest: Invoice, order: Order): boolean {
  if (latest.totalAmount === undefined || latest.paidAmount === undefined || !latest.paymentStatus) {
    return true;
  }
  const summary = calculateOrderPaymentSummary(order.totalAmount, order.payments);
  if (roundCurrency(latest.totalAmount) !== summary.totalAmount) return true;
  if (roundCurrency(latest.paidAmount) !== summary.totalPaid) return true;
  if (roundCurrency(latest.balanceAmount) !== summary.balanceDue) return true;
  if (normalizePaymentStatus(latest.paymentStatus) !== summary.paymentStatus) return true;

  const prevCount = Array.isArray(latest.paymentSnapshot) ? latest.paymentSnapshot.length : -1;
  if (prevCount >= 0 && prevCount !== summary.payments.length) return true;

  return false;
}

export const invoiceService = {
  /**
   * Synchronize all invoices and revisions from Supabase
   */
  async syncFromSupabase(): Promise<Invoice[]> {
    if (!(await hasAuthenticatedSession())) return this.getAll();

    try {
      let { data, error } = await supabase
        .from('invoices')
        .select('*')
        .order('generated_at', { ascending: false });

      if (error) {
        const retry = await supabase.from('invoices').select('*');
        data = retry.data;
        error = retry.error;
      }

      if (!error && Array.isArray(data)) {
        const mapped: Invoice[] = data
          .map(mapRowToInvoice)
          .sort((a, b) => new Date(b.generatedAt).getTime() - new Date(a.generatedAt).getTime());
        localStorage.setItem(INVOICES_KEY, JSON.stringify(mapped));
        return mapped;
      }
    } catch (err) {
      console.warn('Invoices sync error:', err);
    }
    return this.getAll();
  },

  getAll(): Invoice[] {
    try {
      return JSON.parse(localStorage.getItem(INVOICES_KEY) || '[]') as Invoice[];
    } catch {
      return [];
    }
  },

  getRevisionsForOrder(orderId: string): Invoice[] {
    return this.getAll()
      .filter((i) => i.orderId === orderId || i.orderNumber === orderId)
      .sort((a, b) => {
        const revDiff = (b.revisionNumber || 1) - (a.revisionNumber || 1);
        if (revDiff !== 0) return revDiff;
        return new Date(b.generatedAt).getTime() - new Date(a.generatedAt).getTime();
      });
  },

  getByOrderId(orderId: string): Invoice | undefined {
    return this.getRevisionsForOrder(orderId)[0];
  },

  /**
   * Preserves historical invoice snapshots and issues a new revision only when
   * financials/payments change or no invoice exists yet for the order.
   */
  async issueOrGetLatestInvoice(order: Order): Promise<Invoice> {
    const orderUuid = await orderService.resolveOrderUuid(order.id);
    const summary = calculateOrderPaymentSummary(order.totalAmount, order.payments);

    // Fetch existing revisions directly from Supabase if connected
    let existingRevisions: Invoice[] = [];
    if (isSupabaseConfigured) {
      let { data, error } = await supabase
        .from('invoices')
        .select('*')
        .eq('order_id', orderUuid)
        .order('generated_at', { ascending: false });

      if (error) {
        const retry = await supabase.from('invoices').select('*').eq('order_id', orderUuid);
        data = retry.data;
        error = retry.error;
      }

      if (!error && Array.isArray(data)) {
        existingRevisions = data.map(mapRowToInvoice).sort((a, b) => {
          const revDiff = (b.revisionNumber || 1) - (a.revisionNumber || 1);
          if (revDiff !== 0) return revDiff;
          return new Date(b.generatedAt).getTime() - new Date(a.generatedAt).getTime();
        });
      }
    }
    if (existingRevisions.length === 0) {
      existingRevisions = this.getRevisionsForOrder(orderUuid);
    }

    const latest = existingRevisions[0];
    if (latest && !hasSnapshotChanged(latest, order)) {
      return latest;
    }

    const allInvoices = this.getAll();
    const baseInvMatch = existingRevisions.find((r) => r.id)?.id?.replace(/-R\d+$/i, '');
    const nextRevision = latest ? (latest.revisionNumber || existingRevisions.length) + 1 : 1;
    const baseNumber = baseInvMatch || generateInvoiceNumber(allInvoices);
    const invoiceNum = nextRevision === 1 ? baseNumber : `${baseNumber}-R${nextRevision}`;
    const now = new Date().toISOString();
    const uuid = generateUUID();

    const invoice: Invoice = {
      id: invoiceNum,
      dbId: uuid,
      orderId: orderUuid,
      orderNumber: order.orderNumber || undefined,
      revisionNumber: nextRevision,
      totalAmount: summary.totalAmount,
      paidAmount: summary.totalPaid,
      balanceAmount: summary.balanceDue,
      paymentStatus: summary.paymentStatus,
      paymentSnapshot: summary.payments,
      generatedAt: now,
    };

    if (isSupabaseConfigured) {
      const fullInsert = {
        id: uuid,
        invoice_number: invoiceNum,
        order_id: orderUuid,
        order_number: order.orderNumber || null,
        revision_number: nextRevision,
        invoice_date: now.split('T')[0],
        total_amount: summary.totalAmount,
        paid_amount: summary.totalPaid,
        balance_amount: summary.balanceDue,
        payment_status: summary.paymentStatus,
        payment_snapshot: summary.payments,
        generated_at: now,
      };

      let { error } = await supabase.from('invoices').insert(fullInsert);
      if (error && isMissingColumnError(error)) {
        const retry = await supabase.from('invoices').insert({
          id: uuid,
          invoice_number: invoiceNum,
          order_id: orderUuid,
          invoice_date: now.split('T')[0],
          total_amount: summary.totalAmount,
          paid_amount: summary.totalPaid,
          balance_amount: summary.balanceDue,
          payment_status: summary.paymentStatus,
        });
        error = retry.error;

        if (error && isMissingColumnError(error)) {
          const minimalRetry = await supabase.from('invoices').insert({
            id: uuid,
            invoice_number: invoiceNum,
            order_id: orderUuid,
            total_amount: summary.totalAmount,
          });
          error = minimalRetry.error;
        }
      }

      if (error) {
        console.error('Failed to persist invoice revision in Supabase:', error);
      }
    }

    const updatedLocal = [invoice, ...allInvoices.filter((inv) => inv.id !== invoice.id)];
    localStorage.setItem(INVOICES_KEY, JSON.stringify(updatedLocal));

    if (!order.invoiceGenerated) {
      await orderService.markInvoiceGenerated(orderUuid).catch(() => {});
    }

    return invoice;
  },

  async create(orderId: string): Promise<Invoice> {
    const { order } = await orderService.getFreshOrderWithPayments(orderId).catch(() => {
      const fallback = orderService.getById(orderId);
      if (!fallback) throw new Error(`Order "${orderId}" was not found.`);
      return { order: fallback, summary: calculateOrderPaymentSummary(fallback.totalAmount, fallback.payments) };
    });
    return this.issueOrGetLatestInvoice(order);
  },
};

// Initial background sync
if (typeof window !== 'undefined' && isSupabaseConfigured) {
  setTimeout(() => {
    invoiceService.syncFromSupabase().catch(() => {});
  }, 2400);
}
