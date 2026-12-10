/**
 * revenueService — Authoritative Asia/Kolkata financial calculations, date filtering,
 * purchase/expense aggregation, and CSV/export support for Kanchi Ambal Catering.
 *
 * Financial definitions enforced strictly:
 * - Total Sales Value: Sum of `totalAmount` for unique eligible (non-cancelled) orders created within [fromDate, toDate] (IST).
 * - Total Revenue Collected: Sum of valid positive payments received within [fromDate, toDate] by `payment_date` (even if order was created earlier).
 * - Total Costing / Expenses: Actual recorded `purchase_documents` (priced documents/items without double-counting) + `business_expenses`. Excludes customer rental income (`rental_documents`).
 * - Net Cash Surplus / Deficit: Actual Revenue Collected − Actual Expenses Paid/Recorded (labeled transparently when expenses include incurred purchase docs).
 * - Outstanding Balance (Order Cohort): Sum of `max(0, totalAmount − validPaymentsUpToEndDate)` across eligible non-cancelled orders created within the selected period.
 */

import { supabase, isSupabaseConfigured, hasAuthenticatedSession } from '../lib/supabase';
import { inventoryService } from './inventoryService';
import { fetchVerifiedSiteSetting, upsertVerifiedSiteSetting } from './settingsService';
import {
  calculateOrderPaymentSummary,
  getValidOrderPayments,
  roundCurrency,
  type CanonicalPaymentStatus,
} from '../utils/paymentCalculations';
import type { Order } from '../types/admin';
import type {
  BusinessExpense,
  DateFilterPreset,
  DateRangeFilter,
  ExpenseCategory,
  MethodBreakdownItem,
  PaymentTransactionRow,
  RevenueStatementReport,
  RevenueTrendPoint,
  SalesCohortRow,
  StatusDistributionItem,
} from '../types/revenue';

const BUSINESS_EXPENSES_KEY = 'kanchi_business_expenses_v1';
const SITE_SETTING_EXPENSES_KEY = 'kanchi_business_expenses';
const SITE_SETTING_SCHEMA_CAPS_KEY = 'kanchi_schema_capabilities';

let cachedBusinessExpensesTableReady: boolean | null = null;

async function isBusinessExpensesTableReady(): Promise<boolean> {
  if (!isSupabaseConfigured) return false;
  if (cachedBusinessExpensesTableReady !== null) return cachedBusinessExpensesTableReady;
  try {
    const caps = await fetchVerifiedSiteSetting<{ business_expenses?: boolean }>(
      SITE_SETTING_SCHEMA_CAPS_KEY
    );
    cachedBusinessExpensesTableReady = Boolean(caps && caps.business_expenses === true);
  } catch {
    cachedBusinessExpensesTableReady = false;
  }
  return cachedBusinessExpensesTableReady;
}

function generateUUID(): string {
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
 * Returns current calendar date `YYYY-MM-DD` in `Asia/Kolkata` timezone.
 */
export function getTodayKolkata(): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
  } catch {
    const now = new Date();
    const ist = new Date(now.getTime() + 5.5 * 3600 * 1000);
    return ist.toISOString().split('T')[0];
  }
}

/**
 * Normalizes an ISO timestamp or date string into `YYYY-MM-DD` in `Asia/Kolkata`.
 * Date-only strings (`YYYY-MM-DD`) are returned directly without UTC timezone shifting.
 */
export function toKolkataDateString(input?: string | null): string {
  if (!input) return '';
  const trimmed = String(input).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return trimmed;
  }
  const dt = new Date(trimmed);
  if (isNaN(dt.getTime())) {
    const prefixMatch = trimmed.match(/^(\d{4}-\d{2}-\d{2})/);
    return prefixMatch ? prefixMatch[1] : '';
  }
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(dt);
  } catch {
    const ist = new Date(dt.getTime() + 5.5 * 3600 * 1000);
    return ist.toISOString().split('T')[0];
  }
}

export function formatDisplayDateDDMMYYYY(yyyyMmDd?: string | null): string {
  if (!yyyyMmDd) return '—';
  const normalized = toKolkataDateString(yyyyMmDd);
  const parts = normalized.split('-');
  if (parts.length !== 3) return yyyyMmDd;
  return `${parts[2]}-${parts[1]}-${parts[0]}`;
}

export function formatDisplayTimeKolkata(isoStr?: string): string {
  try {
    const dt = isoStr ? new Date(isoStr) : new Date();
    return dt.toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    });
  } catch {
    return new Date().toLocaleString('en-IN');
  }
}

function addDaysYmd(yyyyMmDd: string, deltaDays: number): string {
  const [y, m, d] = yyyyMmDd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(
    dt.getUTCDate()
  ).padStart(2, '0')}`;
}

function getDaysInMonth(year: number, month1to12: number): number {
  return new Date(Date.UTC(year, month1to12, 0)).getUTCDate();
}

const MONTH_NAMES_EN = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

const MONTH_NAMES_TA = [
  'ஜனவரி', 'பிப்ரவரி', 'மார்ச்', 'ஏப்ரல்', 'மே', 'ஜூன்',
  'ஜூலை', 'ஆகஸ்ட்', 'செப்டம்பர்', 'அக்டோபர்', 'நவம்பர்', 'டிசம்பர்',
];

export function computePresetDateRange(
  preset: DateFilterPreset,
  month?: number,
  year?: number
): DateRangeFilter {
  const today = getTodayKolkata();
  const [curYear, curMonth] = today.split('-').map(Number);

  switch (preset) {
    case 'today':
      return { preset, fromDate: today, toDate: today };
    case 'yesterday': {
      const yest = addDaysYmd(today, -1);
      return { preset, fromDate: yest, toDate: yest };
    }
    case 'thisWeek': {
      const [y, m, d] = today.split('-').map(Number);
      const dayOfWeek = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0=Sun..6=Sat
      const daysSinceMonday = (dayOfWeek + 6) % 7;
      return { preset, fromDate: addDaysYmd(today, -daysSinceMonday), toDate: today };
    }
    case 'last7days':
      return { preset, fromDate: addDaysYmd(today, -6), toDate: today };
    case 'last30days':
      return { preset, fromDate: addDaysYmd(today, -29), toDate: today };
    case 'thisMonth': {
      const firstDay = `${curYear}-${String(curMonth).padStart(2, '0')}-01`;
      return { preset, fromDate: firstDay, toDate: today };
    }
    case 'lastMonth': {
      const targetMonth = curMonth === 1 ? 12 : curMonth - 1;
      const targetYear = curMonth === 1 ? curYear - 1 : curYear;
      const mStr = String(targetMonth).padStart(2, '0');
      const lastDay = String(getDaysInMonth(targetYear, targetMonth)).padStart(2, '0');
      return {
        preset,
        fromDate: `${targetYear}-${mStr}-01`,
        toDate: `${targetYear}-${mStr}-${lastDay}`,
        selectedMonth: targetMonth,
        selectedYear: targetYear,
      };
    }
    case 'thisYear':
      return { preset, fromDate: `${curYear}-01-01`, toDate: today };
    case 'selectMonth': {
      const m = month && month >= 1 && month <= 12 ? month : curMonth;
      const y = year && year >= 2000 ? year : curYear;
      const mStr = String(m).padStart(2, '0');
      const lastDay = String(getDaysInMonth(y, m)).padStart(2, '0');
      return {
        preset,
        fromDate: `${y}-${mStr}-01`,
        toDate: `${y}-${mStr}-${lastDay}`,
        selectedMonth: m,
        selectedYear: y,
      };
    }
    case 'custom':
      return { preset, fromDate: `${curYear}-${String(curMonth).padStart(2, '0')}-01`, toDate: today };
    case 'allTime':
    default:
      return { preset: 'allTime', fromDate: null, toDate: null };
  }
}

export function validateDateRange(fromDate: string | null, toDate: string | null): string | null {
  if (!fromDate && !toDate) return null;
  if ((fromDate && !toDate) || (!fromDate && toDate)) {
    return 'Please select both From Date and To Date.';
  }
  if (fromDate && toDate && fromDate > toDate) {
    return 'From Date cannot be later than To Date.';
  }
  return null;
}

export function isDateInRange(
  dateStr: string | null | undefined,
  fromDate: string | null,
  toDate: string | null
): boolean {
  if (!fromDate && !toDate) return true;
  const normalized = toKolkataDateString(dateStr);
  if (!normalized) return false;
  if (fromDate && normalized < fromDate) return false;
  if (toDate && normalized > toDate) return false;
  return true;
}

export function describeDateFilter(filter: DateRangeFilter): { en: string; ta: string } {
  if (filter.preset === 'allTime' || (!filter.fromDate && !filter.toDate)) {
    return { en: 'All Time', ta: 'முழு காலம் (All Time)' };
  }
  if (filter.preset === 'selectMonth' && filter.selectedMonth && filter.selectedYear) {
    const mIdx = filter.selectedMonth - 1;
    return {
      en: `${MONTH_NAMES_EN[mIdx]} ${filter.selectedYear} (${formatDisplayDateDDMMYYYY(
        filter.fromDate
      )} to ${formatDisplayDateDDMMYYYY(filter.toDate)})`,
      ta: `${MONTH_NAMES_TA[mIdx]} ${filter.selectedYear} (${formatDisplayDateDDMMYYYY(
        filter.fromDate
      )} முதல் ${formatDisplayDateDDMMYYYY(filter.toDate)} வரை)`,
    };
  }
  return {
    en: `${formatDisplayDateDDMMYYYY(filter.fromDate)} to ${formatDisplayDateDDMMYYYY(filter.toDate)}`,
    ta: `${formatDisplayDateDDMMYYYY(filter.fromDate)} முதல் ${formatDisplayDateDDMMYYYY(filter.toDate)} வரை`,
  };
}

function getLocalManualExpenses(): BusinessExpense[] {
  try {
    const raw = localStorage.getItem(BUSINESS_EXPENSES_KEY);
    return raw ? (JSON.parse(raw) as BusinessExpense[]) : [];
  } catch {
    return [];
  }
}

function saveLocalManualExpenses(list: BusinessExpense[]) {
  localStorage.setItem(BUSINESS_EXPENSES_KEY, JSON.stringify(list));
}

export const revenueService = {
  /**
   * Fetches all recorded actual purchase expenses and business expenses cleanly
   * without double-counting document totals & line items, and without counting
   * customer rental charges or inventory stock quantities alone.
   */
  async loadRecordedExpenses(): Promise<{
    expenses: BusinessExpense[];
    unpricedPurchaseDocsCount: number;
  }> {
    const expenseMap = new Map<string, BusinessExpense>();
    let unpricedDocs = 0;

    // 1. Load purchase documents from local cache first
    const localDocs = inventoryService.getDocuments();
    localDocs.forEach((doc) => {
      const itemsTotal = (doc.items || []).reduce((sum, it) => {
        if (typeof it.totalPrice === 'number' && it.totalPrice > 0) return sum + it.totalPrice;
        if (typeof it.unitPrice === 'number' && it.unitPrice > 0) {
          return sum + (Number(it.quantity) || 0) * it.unitPrice;
        }
        return sum;
      }, 0);
      const effectiveTotal =
        typeof doc.totalAmount === 'number' && doc.totalAmount > 0
          ? roundCurrency(doc.totalAmount)
          : roundCurrency(itemsTotal);

      if (effectiveTotal > 0) {
        expenseMap.set(`pdoc-${doc.id}`, {
          id: `pdoc-${doc.id}`,
          expenseDate: toKolkataDateString(doc.documentDate || doc.createdAt),
          category: 'Grocery',
          title: `${doc.title}${doc.eventName ? ` — ${doc.eventName}` : ''}`,
          vendorName: doc.customerName || undefined,
          amount: effectiveTotal,
          paymentStatus: 'Incurred',
          source: 'purchase_doc',
          documentNumber: doc.docNumber,
          notes: doc.notes,
          createdAt: doc.createdAt,
        });
      } else {
        unpricedDocs++;
      }
    });

    // 2. Load manual expenses from local storage
    getLocalManualExpenses().forEach((exp) => {
      expenseMap.set(exp.id, { ...exp, expenseDate: toKolkataDateString(exp.expenseDate) });
    });

    // 3. Synchronize authoritatively from Supabase when authenticated
    if (isSupabaseConfigured && (await hasAuthenticatedSession())) {
      try {
        // 3a. Paginated purchase_documents & purchase_items
        const PAGE_SIZE = 500;
        const dbDocs: any[] = [];
        let from = 0;
        while (true) {
          const { data, error } = await supabase
            .from('purchase_documents')
            .select('*')
            .order('created_at', { ascending: false })
            .range(from, from + PAGE_SIZE - 1);
          if (error || !data || data.length === 0) break;
          dbDocs.push(...data);
          if (data.length < PAGE_SIZE) break;
          from += PAGE_SIZE;
        }

        if (dbDocs.length > 0) {
          const docIds = dbDocs.map((d) => d.id);
          const itemsTotalByDocId = new Map<string, number>();

          for (let i = 0; i < docIds.length; i += 200) {
            const slice = docIds.slice(i, i + 200);
            const { data: pItems } = await supabase
              .from('purchase_items')
              .select('document_id, quantity, price')
              .in('document_id', slice);
            if (Array.isArray(pItems)) {
              pItems.forEach((pi) => {
                const lineAmt =
                  pi.price && Number(pi.price) > 0
                    ? Number(pi.price) * (Number(pi.quantity) || 0)
                    : 0;
                if (lineAmt > 0) {
                  itemsTotalByDocId.set(
                    pi.document_id,
                    (itemsTotalByDocId.get(pi.document_id) || 0) + lineAmt
                  );
                }
              });
            }
          }

          unpricedDocs = 0;
          // Replace local purchase docs with authoritative Supabase purchase docs
          for (const k of Array.from(expenseMap.keys())) {
            if (k.startsWith('pdoc-')) expenseMap.delete(k);
          }

          dbDocs.forEach((row) => {
            const docTotal = Number(row.total_amount) || 0;
            const computedTotal = docTotal > 0 ? roundCurrency(docTotal) : roundCurrency(itemsTotalByDocId.get(row.id) || 0);
            const docDate = toKolkataDateString(row.document_date || row.event_date || row.created_at);
            if (computedTotal > 0) {
              expenseMap.set(`pdoc-${row.id}`, {
                id: `pdoc-${row.id}`,
                expenseDate: docDate,
                category: 'Grocery',
                title: row.title || row.event_name || `Purchase ${row.doc_number || ''}`.trim(),
                vendorName: row.supplier_name || row.customer_name || undefined,
                amount: computedTotal,
                paymentStatus: 'Incurred',
                source: 'purchase_doc',
                documentNumber: row.doc_number || undefined,
                notes: row.notes || undefined,
                createdAt: row.created_at || new Date().toISOString(),
              });
            } else {
              unpricedDocs++;
            }
          });
        }

        // 3b. Dedicated business_expenses table (only queried after schema migration marker exists, preventing 404)
        const tableReady = await isBusinessExpensesTableReady();
        if (tableReady) {
          const { data: expRows, error: expErr } = await supabase
            .from('business_expenses')
            .select('*')
            .order('expense_date', { ascending: false });

          if (!expErr && Array.isArray(expRows)) {
            const syncedManual: BusinessExpense[] = expRows.map((r) => ({
              id: r.id,
              expenseDate: toKolkataDateString(r.expense_date),
              category: (r.category || 'Other') as ExpenseCategory,
              title: r.title,
              vendorName: r.vendor_name || undefined,
              orderId: r.order_id || undefined,
              orderNumber: r.order_number || undefined,
              amount: roundCurrency(r.amount),
              paymentStatus: r.payment_status === 'Incurred' ? 'Incurred' : 'Paid',
              paymentMethod: r.payment_method || undefined,
              notes: r.notes || undefined,
              source: 'manual',
              documentNumber: r.reference_no || undefined,
              createdAt: r.created_at || new Date().toISOString(),
            }));
            syncedManual.forEach((m) => expenseMap.set(m.id, m));
            saveLocalManualExpenses(syncedManual);
          }
        }

        // Also sync verified site_settings expenses store cleanly (`setting_key` / `setting_value`)
        const settingVal = await fetchVerifiedSiteSetting<BusinessExpense[]>(SITE_SETTING_EXPENSES_KEY);
        if (Array.isArray(settingVal)) {
          settingVal.forEach((m) => {
            if (m && m.id && !expenseMap.has(m.id)) {
              expenseMap.set(m.id, { ...m, expenseDate: toKolkataDateString(m.expenseDate) });
            }
          });
          if (!tableReady) {
            saveLocalManualExpenses(settingVal);
          }
        }
      } catch (err) {
        console.warn('[revenueService] Expense sync fallback:', err);
      }
    }

    // Deduplicate: if a manual expense explicitly references an existing purchase document number,
    // remove the inferred `pdoc-` entry so the same purchase is never counted twice.
    const manualDocRefs = new Set(
      Array.from(expenseMap.values())
        .filter((e) => e.source === 'manual' && e.documentNumber)
        .map((e) => e.documentNumber!.trim().toLowerCase())
    );
    if (manualDocRefs.size > 0) {
      for (const [k, exp] of Array.from(expenseMap.entries())) {
        if (
          exp.source === 'purchase_doc' &&
          exp.documentNumber &&
          manualDocRefs.has(exp.documentNumber.trim().toLowerCase())
        ) {
          expenseMap.delete(k);
        }
      }
    }

    const expenses = Array.from(expenseMap.values()).sort((a, b) =>
      (b.expenseDate || '').localeCompare(a.expenseDate || '')
    );

    return { expenses, unpricedPurchaseDocsCount: unpricedDocs };
  },

  async addManualExpense(
    input: Omit<BusinessExpense, 'id' | 'source' | 'createdAt'>
  ): Promise<BusinessExpense> {
    const cleanAmt = roundCurrency(input.amount);
    if (!Number.isFinite(cleanAmt) || cleanAmt <= 0) {
      throw new Error('Expense amount must be greater than ₹0.');
    }
    if (!input.title.trim()) {
      throw new Error('Expense description is required.');
    }
    if (!input.expenseDate) {
      throw new Error('Expense date is required.');
    }

    const newExp: BusinessExpense = {
      ...input,
      id: generateUUID(),
      expenseDate: toKolkataDateString(input.expenseDate),
      amount: cleanAmt,
      title: input.title.trim(),
      vendorName: input.vendorName?.trim() || undefined,
      source: 'manual',
      createdAt: new Date().toISOString(),
    };

    const existing = getLocalManualExpenses();
    const updated = [newExp, ...existing];
    saveLocalManualExpenses(updated);

    if (isSupabaseConfigured && (await hasAuthenticatedSession())) {
      const tableReady = await isBusinessExpensesTableReady();
      if (tableReady) {
        const { error } = await supabase.from('business_expenses').insert({
          id: newExp.id,
          expense_date: newExp.expenseDate,
          category: newExp.category,
          title: newExp.title,
          vendor_name: newExp.vendorName || null,
          order_id: newExp.orderId || null,
          order_number: newExp.orderNumber || null,
          amount: newExp.amount,
          payment_status: newExp.paymentStatus,
          payment_method: newExp.paymentMethod || null,
          notes: newExp.notes || null,
          reference_no: newExp.documentNumber || null,
        });
        if (error) {
          const fallbackRes = await upsertVerifiedSiteSetting(SITE_SETTING_EXPENSES_KEY, updated);
          if (fallbackRes.error) {
            throw new Error(`Failed to save business expense: ${error.message}`);
          }
        }
      } else {
        const { error } = await upsertVerifiedSiteSetting(SITE_SETTING_EXPENSES_KEY, updated);
        if (error) {
          throw new Error(`Failed to save business expense: ${error.message}`);
        }
      }
    }

    return newExp;
  },

  async deleteManualExpense(id: string): Promise<void> {
    const updated = getLocalManualExpenses().filter((e) => e.id !== id);
    saveLocalManualExpenses(updated);

    if (isSupabaseConfigured && (await hasAuthenticatedSession())) {
      const tableReady = await isBusinessExpensesTableReady();
      if (tableReady) {
        await supabase.from('business_expenses').delete().eq('id', id);
      }
      await upsertVerifiedSiteSetting(SITE_SETTING_EXPENSES_KEY, updated);
    }
  },

  /**
   * Computes complete financial metrics, sales cohort, payment ledger, expense ledger,
   * chart series, and distributions for the chosen date range in Asia/Kolkata.
   */
  calculateReport(
    orders: Order[],
    allExpenses: BusinessExpense[],
    unpricedPurchaseDocsCount: number,
    filter: DateRangeFilter
  ): RevenueStatementReport {
    const { fromDate, toDate } = filter;
    const labels = describeDateFilter(filter);

    const eligibleOrders = orders.filter((o) => o.status !== 'Cancelled');
    const cancelledOrdersInPeriod = orders.filter(
      (o) =>
        o.status === 'Cancelled' &&
        isDateInRange(toKolkataDateString(o.createdAt || o.orderDate), fromDate, toDate)
    );

    // 1. Order Cohort created in period (unique orders only; exclude Cancelled by default)
    const periodExpenses = allExpenses.filter((exp) =>
      isDateInRange(exp.expenseDate, fromDate, toDate)
    );
    const expensesByOrderId = new Map<string, number>();
    periodExpenses.forEach((exp) => {
      if (exp.orderId) {
        expensesByOrderId.set(
          exp.orderId,
          roundCurrency((expensesByOrderId.get(exp.orderId) || 0) + exp.amount)
        );
      }
    });

    const salesRows: SalesCohortRow[] = [];
    let totalSalesValue = 0;
    let outstandingBalanceCohort = 0;
    let fullyPaidOrders = 0;
    let partiallyPaidOrders = 0;
    let unpaidOrders = 0;
    let grossProfitAccumulator = 0;
    let costedOrdersCount = 0;

    eligibleOrders.forEach((order) => {
      const createdDate = toKolkataDateString(order.createdAt || order.orderDate);
      if (!isDateInRange(createdDate, fromDate, toDate)) return;

      const validPayments = getValidOrderPayments(order);
      const totalVal = roundCurrency(order.totalAmount);

      // Payments up to selected end date determine cohort outstanding balance as of endDate
      const paymentsUpToEndDate = toDate
        ? validPayments.filter((p) => toKolkataDateString(p.date) <= toDate)
        : validPayments;
      const summaryAsOfEnd = calculateOrderPaymentSummary(totalVal, paymentsUpToEndDate);

      const paidInPeriod = roundCurrency(
        validPayments
          .filter((p) => isDateInRange(p.date, fromDate, toDate))
          .reduce((s, p) => s + p.amount, 0)
      );

      const methodsSet = Array.from(
        new Set(paymentsUpToEndDate.map((p) => p.method).filter(Boolean))
      );

      const linkedCost = expensesByOrderId.has(order.id)
        ? expensesByOrderId.get(order.id)!
        : order.orderNumber && expensesByOrderId.has(order.orderNumber)
        ? expensesByOrderId.get(order.orderNumber)!
        : null;

      if (linkedCost !== null) {
        costedOrdersCount++;
        grossProfitAccumulator = roundCurrency(grossProfitAccumulator + (totalVal - linkedCost));
      }

      totalSalesValue = roundCurrency(totalSalesValue + totalVal);
      outstandingBalanceCohort = roundCurrency(
        outstandingBalanceCohort + summaryAsOfEnd.balanceDue
      );

      if (summaryAsOfEnd.paymentStatus === 'Paid') fullyPaidOrders++;
      else if (summaryAsOfEnd.paymentStatus === 'Partially Paid') partiallyPaidOrders++;
      else unpaidOrders++;

      salesRows.push({
        orderId: order.id,
        orderNumber: order.orderNumber || order.id,
        createdDate,
        eventDate: toKolkataDateString(order.orderDate),
        customerName: order.customerName,
        mobile: order.mobile,
        orderValue: totalVal,
        paidInPeriod,
        paidUpToEndDate: summaryAsOfEnd.totalPaid,
        linkedCost,
        balanceDueAsOfEndDate: summaryAsOfEnd.balanceDue,
        paymentStatusAsOfEndDate: summaryAsOfEnd.paymentStatus,
        orderStatus: order.status,
        paymentMethodsSummary: methodsSet.length > 0 ? methodsSet.join(', ') : '—',
      });
    });

    salesRows.sort((a, b) => b.createdDate.localeCompare(a.createdDate));

    // 2. Collected Revenue by actual payment_date (across all valid non-cancelled orders, including advances for earlier orders!)
    const paymentRows: PaymentTransactionRow[] = [];
    let totalRevenueCollected = 0;
    const methodMap = new Map<string, { amount: number; count: number }>();

    eligibleOrders.forEach((order) => {
      const orderCreatedDate = toKolkataDateString(order.createdAt || order.orderDate);
      const summary = calculateOrderPaymentSummary(order.totalAmount, order.payments);

      summary.payments.forEach((p) => {
        const payDate = toKolkataDateString(p.date);
        if (!isDateInRange(payDate, fromDate, toDate)) return;
        if (p.amount <= 0) return;

        totalRevenueCollected = roundCurrency(totalRevenueCollected + p.amount);
        const mKey = p.method || 'Other';
        const curM = methodMap.get(mKey) || { amount: 0, count: 0 };
        methodMap.set(mKey, {
          amount: roundCurrency(curM.amount + p.amount),
          count: curM.count + 1,
        });

        paymentRows.push({
          paymentId: p.id,
          orderId: order.id,
          orderNumber: order.orderNumber || order.id,
          paymentDate: payDate,
          orderCreatedDate,
          customerName: order.customerName,
          mobile: order.mobile,
          amount: p.amount,
          method: mKey,
          transactionRef: p.transactionRef,
          note: p.note,
          orderValue: summary.totalAmount,
          orderBalanceDue: summary.balanceDue,
          orderStatus: order.status,
          isFromEarlierOrder: Boolean(fromDate && orderCreatedDate && orderCreatedDate < fromDate),
        });
      });
    });

    paymentRows.sort((a, b) => b.paymentDate.localeCompare(a.paymentDate));

    // 3. Costing & Expenses
    const totalExpenses = roundCurrency(periodExpenses.reduce((s, e) => s + e.amount, 0));
    const paidManualExpenses = periodExpenses.filter((e) => e.paymentStatus === 'Paid');
    const totalExpensesPaid = roundCurrency(paidManualExpenses.reduce((s, e) => s + e.amount, 0));
    const hasPaidEntries = paidManualExpenses.length > 0;
    const hasIncurredOnlyDocs = periodExpenses.some((e) => e.source === 'purchase_doc');
    const expensesArePaidSplitAvailable = hasPaidEntries && !hasIncurredOnlyDocs;

    // Net Cash Surplus / Deficit = Revenue Collected - Actual Expenses (prefer paid expenses if tracked purely, else recorded expenses)
    const expenseDeductionForCash = expensesArePaidSplitAvailable ? totalExpensesPaid : totalExpenses;
    const netCashSurplusOrDeficit = roundCurrency(totalRevenueCollected - expenseDeductionForCash);

    // 4. Incomplete costing disclosure checks
    const presentCats = new Set(periodExpenses.map((e) => e.category));
    const expectedCoreCats: ExpenseCategory[] = ['Grocery', 'Vegetables', 'Labour', 'Transport'];
    const missingCats = expectedCoreCats.filter((c) => !presentCats.has(c));
    const missingCostingNotes: string[] = [];
    if (periodExpenses.length === 0) {
      missingCostingNotes.push('No priced purchase documents or expense records found for this period.');
    } else if (missingCats.length > 0) {
      missingCostingNotes.push(`No recorded expenses in period for: ${missingCats.join(', ')}.`);
    }
    if (unpricedPurchaseDocsCount > 0) {
      missingCostingNotes.push(
        `${unpricedPurchaseDocsCount} inventory purchase document(s) have no unit prices recorded and are excluded from costing.`
      );
    }

    // 5. Method Breakdown & Status Distribution
    const methodBreakdown: MethodBreakdownItem[] = Array.from(methodMap.entries())
      .map(([method, data]) => ({
        method,
        amount: data.amount,
        count: data.count,
        percentage: totalRevenueCollected > 0 ? Math.round((data.amount / totalRevenueCollected) * 1000) / 10 : 0,
      }))
      .sort((a, b) => b.amount - a.amount);

    const statusCounts: Record<CanonicalPaymentStatus, StatusDistributionItem> = {
      Paid: { status: 'Paid', count: 0, orderValueTotal: 0, balanceDueTotal: 0 },
      'Partially Paid': { status: 'Partially Paid', count: 0, orderValueTotal: 0, balanceDueTotal: 0 },
      Unpaid: { status: 'Unpaid', count: 0, orderValueTotal: 0, balanceDueTotal: 0 },
    };
    salesRows.forEach((r) => {
      const bucket = statusCounts[r.paymentStatusAsOfEndDate];
      bucket.count++;
      bucket.orderValueTotal = roundCurrency(bucket.orderValueTotal + r.orderValue);
      bucket.balanceDueTotal = roundCurrency(bucket.balanceDueTotal + r.balanceDueAsOfEndDate);
    });
    const statusDistribution: StatusDistributionItem[] = [
      statusCounts.Paid,
      statusCounts['Partially Paid'],
      statusCounts.Unpaid,
    ];

    // 6. Responsive Chart Trend Series (daily if <= 45 days span, monthly otherwise)
    const trendSeries = buildTrendSeries(salesRows, paymentRows, periodExpenses, fromDate, toDate);

    return {
      fromDate,
      toDate,
      periodLabelEn: labels.en,
      periodLabelTa: labels.ta,
      generatedAtIso: new Date().toISOString(),
      summary: {
        totalSalesValue,
        totalRevenueCollected,
        totalExpenses,
        totalExpensesPaid: expensesArePaidSplitAvailable ? totalExpensesPaid : totalExpenses,
        expensesArePaidSplitAvailable,
        netCashSurplusOrDeficit,
        grossProfitOnCostedOrders: costedOrdersCount > 0 ? grossProfitAccumulator : null,
        costedOrdersCount,
        outstandingBalanceCohort,
        totalOrders: salesRows.length,
        cancelledOrdersCount: cancelledOrdersInPeriod.length,
        fullyPaidOrders,
        partiallyPaidOrders,
        unpaidOrders,
        totalPaymentTransactions: paymentRows.length,
        unpricedPurchaseDocsCount,
        costingIsIncomplete: missingCostingNotes.length > 0,
        missingCostingNotes,
      },
      salesRows,
      paymentRows,
      expenseRows: periodExpenses,
      trendSeries,
      methodBreakdown,
      statusDistribution,
    };
  },

  exportReportToCsv(report: RevenueStatementReport, lang: 'en' | 'ta' = 'en'): void {
    const isTa = lang === 'ta';
    const s = report.summary;
    const esc = (v: string | number | null | undefined) => {
      const str = v === null || v === undefined ? '' : String(v);
      return `"${str.replace(/"/g, '""')}"`;
    };

    const lines: string[] = [
      esc(`Kanchi Ambal Catering — ${isTa ? 'வருவாய் & நிதி அறிக்கை' : 'Revenue & Financial Statement'}`),
      esc(`${isTa ? 'கால அளவு' : 'Reporting Period'}: ${isTa ? report.periodLabelTa : report.periodLabelEn}`),
      esc(`${isTa ? 'உருவாக்கப்பட்ட நேரம் (IST)' : 'Generated On (IST)'}: ${formatDisplayTimeKolkata(report.generatedAtIso)}`),
      '',
      esc(isTa ? 'நிதி சுருக்கம்' : 'FINANCIAL SUMMARY'),
      [esc(isTa ? 'விவரம்' : 'Metric'), esc(isTa ? 'மதிப்பு' : 'Value')].join(','),
      [esc('Total Sales Value (Eligible Orders Created in Period)'), s.totalSalesValue].join(','),
      [esc('Total Revenue Collected (By Payment Date)'), s.totalRevenueCollected].join(','),
      [esc('Total Costing / Expenses (Recorded Costs Only)'), s.totalExpenses].join(','),
      [esc('Net Cash Surplus / Deficit (Collected - Expenses)'), s.netCashSurplusOrDeficit].join(','),
      [esc('Outstanding Balance (Order Cohort as of End Date)'), s.outstandingBalanceCohort].join(','),
      [esc('Total Eligible Orders'), s.totalOrders].join(','),
      [esc('Fully Paid Orders'), s.fullyPaidOrders].join(','),
      [esc('Partially Paid Orders'), s.partiallyPaidOrders].join(','),
      [esc('Unpaid Orders'), s.unpaidOrders].join(','),
      [esc('Total Payment Transactions'), s.totalPaymentTransactions].join(','),
      '',
      esc(isTa ? 'ஆர்டர் & விற்பனை அறிக்கை (வரிசையாக)' : 'ORDER COHORT STATEMENT'),
      [
        esc('Created Date'),
        esc('Event Date'),
        esc('Order No'),
        esc('Customer Name'),
        esc('Order Value (INR)'),
        esc('Paid in Period (INR)'),
        esc('Paid up to End Date (INR)'),
        esc('Costing (INR)'),
        esc('Balance Due (INR)'),
        esc('Payment Status'),
        esc('Order Status'),
      ].join(','),
      ...report.salesRows.map((r) =>
        [
          esc(formatDisplayDateDDMMYYYY(r.createdDate)),
          esc(formatDisplayDateDDMMYYYY(r.eventDate)),
          esc(r.orderNumber),
          esc(r.customerName),
          r.orderValue,
          r.paidInPeriod,
          r.paidUpToEndDate,
          r.linkedCost !== null ? r.linkedCost : esc('N/A'),
          r.balanceDueAsOfEndDate,
          esc(r.paymentStatusAsOfEndDate),
          esc(r.orderStatus),
        ].join(',')
      ),
      '',
      esc(isTa ? 'கட்டணப் பரிவர்த்தனைகள் (Receipt Date Basis)' : 'PAYMENT TRANSACTIONS LEDGER'),
      [
        esc('Payment Date'),
        esc('Order No'),
        esc('Customer Name'),
        esc('Payment Method'),
        esc('Reference'),
        esc('Amount Received (INR)'),
        esc('Order Value (INR)'),
        esc('Current Balance Due (INR)'),
      ].join(','),
      ...report.paymentRows.map((p) =>
        [
          esc(formatDisplayDateDDMMYYYY(p.paymentDate)),
          esc(p.orderNumber),
          esc(p.customerName),
          esc(p.method),
          esc(p.transactionRef || '-'),
          p.amount,
          p.orderValue,
          p.orderBalanceDue,
        ].join(',')
      ),
      '',
      esc(isTa ? 'செலவுகள் & கொள்முதல் விவரங்கள்' : 'RECORDED COSTING & EXPENSES'),
      [esc('Expense Date'), esc('Category'), esc('Title / Description'), esc('Vendor'), esc('Status'), esc('Amount (INR)')].join(','),
      ...report.expenseRows.map((e) =>
        [
          esc(formatDisplayDateDDMMYYYY(e.expenseDate)),
          esc(e.category),
          esc(e.title),
          esc(e.vendorName || '-'),
          esc(e.paymentStatus),
          e.amount,
        ].join(',')
      ),
    ];

    const csvContent = '\uFEFF' + lines.join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const slugRange =
      report.fromDate && report.toDate
        ? `${formatDisplayDateDDMMYYYY(report.fromDate)}-to-${formatDisplayDateDDMMYYYY(report.toDate)}`
        : 'All-Time';
    a.href = url;
    a.download = `Kanchi-Ambal-Revenue-Statement-${slugRange}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  },
};

function buildTrendSeries(
  salesRows: SalesCohortRow[],
  paymentRows: PaymentTransactionRow[],
  expenses: BusinessExpense[],
  fromDate: string | null,
  toDate: string | null
): RevenueTrendPoint[] {
  const allDates: string[] = [
    ...salesRows.map((s) => s.createdDate),
    ...paymentRows.map((p) => p.paymentDate),
    ...expenses.map((e) => e.expenseDate),
  ].filter(Boolean);

  const effectiveFrom = fromDate || (allDates.length > 0 ? allDates.slice().sort()[0] : getTodayKolkata());
  const effectiveTo = toDate || (allDates.length > 0 ? allDates.slice().sort().reverse()[0] : getTodayKolkata());

  const diffDays =
    Math.round(
      (new Date(`${effectiveTo}T00:00:00Z`).getTime() -
        new Date(`${effectiveFrom}T00:00:00Z`).getTime()) /
        86400000
    ) + 1;

  const useDaily = diffDays > 0 && diffDays <= 35;
  const bucketMap = new Map<string, RevenueTrendPoint>();

  if (useDaily) {
    for (let i = 0; i < diffDays; i++) {
      const ymd = addDaysYmd(effectiveFrom, i);
      const parts = ymd.split('-');
      bucketMap.set(ymd, {
        key: ymd,
        label: `${parts[2]}/${parts[1]}`,
        sales: 0,
        revenueCollected: 0,
        expenses: 0,
        cashSurplus: 0,
      });
    }
  } else {
    // Monthly buckets across range or data points
    const keys = new Set<string>();
    [effectiveFrom, effectiveTo, ...allDates].forEach((d) => {
      if (d && d.length >= 7) keys.add(d.slice(0, 7));
    });
    Array.from(keys)
      .sort()
      .forEach((ym) => {
        const [yr, mo] = ym.split('-').map(Number);
        const label = `${MONTH_NAMES_EN[(mo || 1) - 1]?.slice(0, 3)} ${String(yr).slice(2)}`;
        bucketMap.set(ym, {
          key: ym,
          label,
          sales: 0,
          revenueCollected: 0,
          expenses: 0,
          cashSurplus: 0,
        });
      });
  }

  const getKey = (ymd: string) => (useDaily ? ymd : ymd.slice(0, 7));

  salesRows.forEach((s) => {
    const pt = bucketMap.get(getKey(s.createdDate));
    if (pt) pt.sales = roundCurrency(pt.sales + s.orderValue);
  });
  paymentRows.forEach((p) => {
    const pt = bucketMap.get(getKey(p.paymentDate));
    if (pt) pt.revenueCollected = roundCurrency(pt.revenueCollected + p.amount);
  });
  expenses.forEach((e) => {
    const pt = bucketMap.get(getKey(e.expenseDate));
    if (pt) pt.expenses = roundCurrency(pt.expenses + e.amount);
  });

  const list = Array.from(bucketMap.values()).sort((a, b) => a.key.localeCompare(b.key));
  list.forEach((pt) => {
    pt.cashSurplus = roundCurrency(pt.revenueCollected - pt.expenses);
  });
  return list;
}
