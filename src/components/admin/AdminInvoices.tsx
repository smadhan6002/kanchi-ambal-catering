import React, { useState, useEffect, useMemo } from 'react';
import {
  FileText,
  Download,
  AlertTriangle,
  Eye,
  Archive,
  RotateCcw,
  Ban,
  Trash2,
  Search,
  X,
  Loader2,
  Info,
} from 'lucide-react';
import { orderService } from '../../services/orderService';
import { invoiceService } from '../../services/invoiceService';
import { formatCustomerDisplayId } from '../../services/customerService';
import { generateInvoicePDF } from '../../utils/generateInvoicePDF';
import { useLanguage } from '../../context/LanguageContext';
import { AdminToast, type AdminToastMessage, type AdminToastTone } from './AdminToast';
import { subscribeAdminDataUpdated } from '../../utils/adminSync';
import {
  calculateOrderPaymentSummary,
  formatInrCurrency,
  getPaymentStatusLabel,
  PAYMENT_STATUS_BADGE_CLASSES,
  roundCurrency,
  type CanonicalPaymentStatus,
} from '../../utils/paymentCalculations';
import type { Invoice, InvoiceStatus, Order } from '../../types/admin';

type InvoiceFilterTab = 'all' | 'Active' | 'Cancelled' | 'Archived' | 'Voided';

function formatDate(d?: string) {
  if (!d) return '—';
  return new Date(d.includes('T') ? d : d + 'T00:00:00').toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

interface InvoiceDisplayRow {
  rowKey: string;
  invoice: Invoice;
  order: Order;
  isLatestForOrder: boolean;
  effectiveStatus: InvoiceStatus;
  totalAmount: number;
  paidAmount: number;
  balanceDue: number;
  originalBalanceDue: number;
  paymentStatus: CanonicalPaymentStatus;
  hasMissingPaymentRowWarning: boolean;
}

const INVOICE_STATUS_BADGES: Record<InvoiceStatus, string> = {
  Active: 'bg-emerald-100 text-emerald-800',
  Cancelled: 'bg-red-100 text-red-800',
  Archived: 'bg-slate-200 text-slate-700',
  Voided: 'bg-rose-100 text-rose-900',
  Draft: 'bg-amber-100 text-amber-800',
};

export const AdminInvoices: React.FC = () => {
  const { lang } = useLanguage();
  const isTa = lang === 'ta';

  const [orders, setOrders] = useState<Order[]>([]);
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [filterTab, setFilterTab] = useState<InvoiceFilterTab>('all');
  const [search, setSearch] = useState('');
  const [downloading, setDownloading] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState('');
  const [toast, setToast] = useState<AdminToastMessage | null>(null);

  // Modals
  const [detailRow, setDetailRow] = useState<InvoiceDisplayRow | null>(null);
  const [archiveTarget, setArchiveTarget] = useState<{ row: InvoiceDisplayRow; mode: 'archive' | 'restore' } | null>(null);
  const [voidTarget, setVoidTarget] = useState<InvoiceDisplayRow | null>(null);
  const [voidReason, setVoidReason] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<InvoiceDisplayRow | null>(null);
  const [confirmTestDelete, setConfirmTestDelete] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [modalError, setModalError] = useState('');

  function showToast(text: string, type: AdminToastTone = 'success') {
    setToast({ text, type });
    setTimeout(() => setToast(null), 4000);
  }

  async function loadAll() {
    setOrders(orderService.getAll());
    setInvoices(invoiceService.getAll());
    try {
      const [syncedOrders, syncedInvoices] = await Promise.all([
        orderService.syncFromSupabase(),
        invoiceService.syncFromSupabase(),
      ]);
      if (Array.isArray(syncedOrders)) setOrders(syncedOrders);
      if (Array.isArray(syncedInvoices)) setInvoices(syncedInvoices);
    } catch {
      // Keep local snapshot if offline
    }
  }

  useEffect(() => {
    void loadAll();
    return subscribeAdminDataUpdated(['invoices', 'orders', 'payments', 'customers'], () => {
      void loadAll();
    });
  }, []);

  const rows = useMemo<InvoiceDisplayRow[]>(() => {
    const orderByUuid = new Map<string, Order>();
    const orderByNumber = new Map<string, Order>();
    orders.forEach((o) => {
      orderByUuid.set(o.id, o);
      if (o.orderNumber) orderByNumber.set(o.orderNumber, o);
    });

    const latestByOrderUuid = new Map<string, number>();
    invoices.forEach((inv) => {
      const matchedOrder = orderByUuid.get(inv.orderId) || orderByNumber.get(inv.orderNumber || inv.orderId);
      const oid = matchedOrder?.id || inv.orderId;
      const rev = inv.revisionNumber || 1;
      latestByOrderUuid.set(oid, Math.max(latestByOrderUuid.get(oid) || 0, rev));
    });

    const list: InvoiceDisplayRow[] = [];
    const seenOrderWithoutInv = new Set<string>();

    const buildRow = (inv: Invoice, order: Order, isLatest: boolean, rowKey: string): InvoiceDisplayRow => {
      let effectiveStatus: InvoiceStatus = inv.status || 'Active';
      if (inv.status === 'Voided') effectiveStatus = 'Voided';
      else if (inv.isArchived || inv.status === 'Archived' || order.isArchived) effectiveStatus = 'Archived';
      else if (inv.status === 'Cancelled' || order.status === 'Cancelled') effectiveStatus = 'Cancelled';

      const liveSummary = calculateOrderPaymentSummary(order.totalAmount, order.payments);
      const snapshotPayments = Array.isArray(inv.paymentSnapshot) ? inv.paymentSnapshot : [];
      const snapshotPaidFromRows = roundCurrency(
        snapshotPayments.reduce((s, p) => s + (Number(p.amount) || 0), 0)
      );
      const snapshotPaid = roundCurrency(
        inv.paidAmount !== undefined ? inv.paidAmount : snapshotPaidFromRows
      );
      const advanceFallback = roundCurrency(order.recordedAdvanceFallback || 0);

      const useFrozenRevisionSnapshot =
        !isLatest && inv.totalAmount !== undefined && inv.paidAmount !== undefined;

      // Never allow cancellation/archival or a lost payments row to falsely wipe out historical paid amount to ₹0
      const hasMissingPaymentRowWarning =
        !useFrozenRevisionSnapshot &&
        liveSummary.totalPaid === 0 &&
        (snapshotPaid > 0 || advanceFallback > 0);

      let totalAmount = useFrozenRevisionSnapshot
        ? roundCurrency(inv.totalAmount ?? liveSummary.totalAmount)
        : liveSummary.totalAmount;
      let paidAmount = useFrozenRevisionSnapshot
        ? roundCurrency(inv.paidAmount ?? snapshotPaidFromRows)
        : liveSummary.totalPaid;
      let paymentStatus = useFrozenRevisionSnapshot && inv.paymentStatus
        ? (inv.paymentStatus as CanonicalPaymentStatus)
        : liveSummary.paymentStatus;

      if (hasMissingPaymentRowWarning) {
        paidAmount = snapshotPaid > 0 ? snapshotPaid : advanceFallback;
        const reconstructedTotal = totalAmount > 0 ? totalAmount : roundCurrency(inv.totalAmount || 0);
        totalAmount = reconstructedTotal;
        if (paidAmount >= reconstructedTotal && reconstructedTotal > 0) paymentStatus = 'Paid';
        else if (paidAmount > 0) paymentStatus = 'Partially Paid';
      }

      const originalBalanceDue = roundCurrency(Math.max(0, totalAmount - paidAmount));
      const isExcludedFromReceivables =
        effectiveStatus === 'Cancelled' || effectiveStatus === 'Voided';
      const balanceDue = isExcludedFromReceivables ? 0 : originalBalanceDue;

      return {
        rowKey,
        invoice: inv,
        order,
        isLatestForOrder: isLatest,
        effectiveStatus,
        totalAmount,
        paidAmount,
        balanceDue,
        originalBalanceDue,
        paymentStatus,
        hasMissingPaymentRowWarning,
      };
    };

    invoices.forEach((inv) => {
      const order = orderByUuid.get(inv.orderId) || orderByNumber.get(inv.orderNumber || inv.orderId);
      if (!order) return;
      seenOrderWithoutInv.add(order.id);
      const isLatest = (inv.revisionNumber || 1) >= (latestByOrderUuid.get(order.id) || 1);
      list.push(buildRow(inv, order, isLatest, inv.dbId || inv.id));
    });

    orders
      .filter((o) => o.invoiceGenerated && !seenOrderWithoutInv.has(o.id))
      .forEach((order) => {
        const inv: Invoice = {
          id: `INV-${order.orderNumber || order.id}`,
          orderId: order.id,
          orderNumber: order.orderNumber,
          revisionNumber: 1,
          status: order.status === 'Cancelled' ? 'Cancelled' : order.isArchived ? 'Archived' : 'Active',
          generatedAt: order.createdAt,
        };
        list.push(buildRow(inv, order, true, `order-${order.id}`));
      });

    return list.sort(
      (a, b) => new Date(b.invoice.generatedAt).getTime() - new Date(a.invoice.generatedAt).getTime()
    );
  }, [orders, invoices]);

  // Unique-order metrics (never double-counting superseded revisions)
  const metrics = useMemo(() => {
    const uniqueLatest = rows.filter((r) => r.isLatestForOrder);
    const activeLatest = uniqueLatest.filter((r) => r.effectiveStatus === 'Active');
    const cancelledCount = uniqueLatest.filter((r) => r.effectiveStatus === 'Cancelled').length;
    const archivedCount = uniqueLatest.filter((r) => r.effectiveStatus === 'Archived').length;
    const voidedCount = uniqueLatest.filter((r) => r.effectiveStatus === 'Voided').length;
    const activeBalanceDue = roundCurrency(activeLatest.reduce((s, r) => s + r.balanceDue, 0));
    const activeBilledTotal = roundCurrency(activeLatest.reduce((s, r) => s + r.totalAmount, 0));
    return {
      totalUnique: uniqueLatest.length,
      activeCount: activeLatest.length,
      cancelledCount,
      archivedCount,
      voidedCount,
      activeBalanceDue,
      activeBilledTotal,
    };
  }, [rows]);

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter((r) => {
      if (filterTab !== 'all' && r.effectiveStatus !== filterTab) return false;
      if (!q) return true;
      return (
        r.invoice.id.toLowerCase().includes(q) ||
        (r.order.orderNumber || '').toLowerCase().includes(q) ||
        r.order.customerName.toLowerCase().includes(q) ||
        r.order.mobile.includes(q)
      );
    });
  }, [rows, filterTab, search]);

  async function handleDownload(row: InvoiceDisplayRow) {
    setErrorMsg('');
    setDownloading(row.rowKey);
    try {
      const { order: freshOrder } = await orderService.getFreshOrderWithPayments(row.order.id);
      const preservedPayments =
        row.hasMissingPaymentRowWarning && Array.isArray(row.invoice.paymentSnapshot) && row.invoice.paymentSnapshot.length > 0
          ? row.invoice.paymentSnapshot
          : freshOrder.payments;

      if ((!row.isLatestForOrder && row.invoice.paymentSnapshot !== undefined) || row.hasMissingPaymentRowWarning) {
        const archivedOrderView: Order = {
          ...freshOrder,
          totalAmount: row.totalAmount,
          payments: preservedPayments,
        };
        await generateInvoicePDF(archivedOrderView, row.invoice, lang);
      } else {
        const latestInv = await invoiceService.issueOrGetLatestInvoice(freshOrder);
        await generateInvoicePDF(freshOrder, latestInv, lang);
        await loadAll();
      }
      showToast(isTa ? `ரசீது ${row.invoice.id} பதிவிறக்கப்பட்டது.` : `Invoice ${row.invoice.id} downloaded.`, 'success');
    } catch (err: any) {
      console.error('Invoice PDF error:', err);
      const msg =
        err?.message ||
        (isTa ? 'நேரடி கட்டணத் தகவல்களை உறுதிப்படுத்த முடியவில்லை.' : 'Failed to verify live payment data from Supabase.');
      setErrorMsg(msg);
      showToast(msg, 'error');
    } finally {
      setTimeout(() => setDownloading(null), 600);
    }
  }

  async function confirmArchiveOrRestore() {
    if (!archiveTarget || actionBusy) return;
    setActionBusy(true);
    setModalError('');
    try {
      const invId = archiveTarget.row.invoice.id;
      if (archiveTarget.mode === 'archive') {
        await invoiceService.archiveInvoiceSafely(invId);
        showToast(
          isTa ? `ரசீது ${invId} காப்பகப்படுத்தப்பட்டது.` : `Invoice ${invId} archived (financial records preserved).`,
          'success'
        );
      } else {
        await invoiceService.restoreInvoiceSafely(invId);
        showToast(
          isTa ? `ரசீது ${invId} மீட்டெடுக்கப்பட்டது.` : `Invoice ${invId} restored to active invoices.`,
          'success'
        );
      }
      await loadAll();
      setArchiveTarget(null);
    } catch (err: any) {
      const msg = err?.message || 'Invoice archival update failed.';
      setModalError(msg);
      showToast(msg, 'error');
    } finally {
      setActionBusy(false);
    }
  }

  async function confirmVoidInvoice() {
    if (!voidTarget || actionBusy) return;
    setActionBusy(true);
    setModalError('');
    try {
      const invId = voidTarget.invoice.id;
      await invoiceService.voidInvoiceSafely(invId, voidReason);
      await loadAll();
      setVoidTarget(null);
      setVoidReason('');
      showToast(
        isTa
          ? `ரசீது ${invId} ரத்து செய்யப்பட்டது (கட்டண வரலாறு பாதுகாக்கப்பட்டது).`
          : `Invoice ${invId} voided. Payment records remain preserved.`,
        'success'
      );
    } catch (err: any) {
      const msg = err?.message || 'Failed to void invoice.';
      setModalError(msg);
      showToast(msg, 'error');
    } finally {
      setActionBusy(false);
    }
  }

  async function confirmDeleteInvoice() {
    if (!deleteTarget || actionBusy) return;
    setActionBusy(true);
    setModalError('');
    try {
      const invId = deleteTarget.invoice.id;
      await invoiceService.deleteInvoiceSafely(invId, { confirmTestCleanup: confirmTestDelete });
      await loadAll();
      if (detailRow?.invoice.id === invId) setDetailRow(null);
      setDeleteTarget(null);
      setConfirmTestDelete(false);
      showToast(
        isTa ? `ரசீது ${invId} நிரந்தரமாக நீக்கப்பட்டது.` : `Invoice ${invId} permanently deleted.`,
        'success'
      );
    } catch (err: any) {
      const msg = err?.message || 'Failed to delete invoice.';
      setModalError(msg);
      showToast(msg, msg.includes('ISSUED_INVOICE_PROTECTED') ? 'warning' : 'error');
    } finally {
      setActionBusy(false);
    }
  }

  const filterTabs: Array<{ id: InvoiceFilterTab; en: string; ta: string; count: number }> = [
    { id: 'all', en: 'All', ta: 'அனைத்தும்', count: rows.length },
    { id: 'Active', en: 'Active', ta: 'செயலில் உள்ளவை', count: rows.filter((r) => r.effectiveStatus === 'Active').length },
    { id: 'Cancelled', en: 'Cancelled', ta: 'ரத்து செய்யப்பட்டவை', count: rows.filter((r) => r.effectiveStatus === 'Cancelled').length },
    { id: 'Archived', en: 'Archived', ta: 'காப்பகப்படுத்தப்பட்டவை', count: rows.filter((r) => r.effectiveStatus === 'Archived').length },
    { id: 'Voided', en: 'Voided', ta: 'ரத்து (Void)', count: rows.filter((r) => r.effectiveStatus === 'Voided').length },
  ];

  return (
    <div className="p-4 md:p-6 space-y-5">
      <AdminToast toast={toast} onDismiss={() => setToast(null)} />

      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold text-slate-900">
            {isTa ? 'ரசீதுகள் மேலாண்மை (Invoices)' : 'Invoices'}
          </h2>
          <p className="text-sm text-slate-500 mt-0.5">
            {isTa
              ? 'உருவாக்கப்பட்ட ரசீதுகள், காப்பகம், ரத்து (Void) மற்றும் கட்டணப் பதிவுகளின் துல்லியமான மேலாண்மை.'
              : 'Manage active, cancelled, archived, and voided invoices without double-counting revisions.'}
          </p>
        </div>
      </div>

      {/* Summary Cards (Unique Orders / Revisions Never Double-Counted) */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-white rounded-xl border border-slate-100 p-4 shadow-xs">
          <p className="text-xs text-slate-500 font-medium">{isTa ? 'தனிப்பட்ட ரசீதுகள்' : 'Unique Invoices'}</p>
          <p className="text-2xl font-bold text-slate-900 mt-1">{metrics.totalUnique}</p>
          <p className="text-[11px] text-slate-400 mt-0.5">{metrics.activeCount} active</p>
        </div>
        <div className="bg-white rounded-xl border border-slate-100 p-4 shadow-xs">
          <p className="text-xs text-slate-500 font-medium">{isTa ? 'செயலில் உள்ள மொத்த மதிப்பு' : 'Active Billed Value'}</p>
          <p className="text-2xl font-bold text-slate-900 mt-1">{formatInrCurrency(metrics.activeBilledTotal)}</p>
          <p className="text-[11px] text-slate-400 mt-0.5">{isTa ? 'திருத்தங்கள் இருமுறை கணக்கிடப்படாது' : 'Excludes duplicate revisions'}</p>
        </div>
        <div className="bg-white rounded-xl border border-slate-100 p-4 shadow-xs">
          <p className="text-xs text-slate-500 font-medium">{isTa ? 'செயலில் உள்ள நிலுவை' : 'Active Receivables Balance'}</p>
          <p className="text-2xl font-bold text-primary mt-1">{formatInrCurrency(metrics.activeBalanceDue)}</p>
          <p className="text-[11px] text-slate-400 mt-0.5">{isTa ? 'ரத்து/Void நீக்கப்பட்டது' : 'Cancelled & Voided excluded'}</p>
        </div>
        <div className="bg-white rounded-xl border border-slate-100 p-4 shadow-xs">
          <p className="text-xs text-slate-500 font-medium">{isTa ? 'ரத்து / காப்பகம் / Void' : 'Cancelled / Archived / Voided'}</p>
          <p className="text-2xl font-bold text-slate-700 mt-1">
            {metrics.cancelledCount + metrics.archivedCount + metrics.voidedCount}
          </p>
          <p className="text-[11px] text-slate-400 mt-0.5">
            {metrics.cancelledCount} Canc · {metrics.archivedCount} Arch · {metrics.voidedCount} Void
          </p>
        </div>
      </div>

      {/* Filters + Search */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="flex flex-wrap gap-1.5">
          {filterTabs.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setFilterTab(t.id)}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
                filterTab === t.id
                  ? 'bg-primary text-white shadow-xs'
                  : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-50'
              }`}
            >
              {isTa ? t.ta : t.en} ({t.count})
            </button>
          ))}
        </div>

        <div className="relative w-full lg:w-72">
          <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={isTa ? 'ரசீது / ஆர்டர் / பெயர் தேடுக…' : 'Search invoice, order, customer…'}
            className="w-full pl-9 pr-3 py-2 bg-white border border-slate-300 rounded-xl text-xs sm:text-sm focus:outline-none focus:ring-2 focus:ring-primary/30"
          />
        </div>
      </div>

      {errorMsg && (
        <div
          role="alert"
          className="bg-red-50 border border-red-200 text-red-700 rounded-xl px-4 py-3 text-xs flex items-center gap-2"
        >
          <AlertTriangle size={15} className="flex-shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {filteredRows.length === 0 ? (
        <div className="bg-white rounded-xl border border-slate-100 py-12 text-center text-slate-400">
          <FileText size={40} className="mx-auto mb-3 text-slate-200" />
          <p className="text-sm">{isTa ? 'ரசீதுகள் எதுவும் கிடைக்கவில்லை.' : 'No invoices match the current filter.'}</p>
        </div>
      ) : (
        <>
          {/* Desktop */}
          <div className="hidden md:block bg-white rounded-xl shadow-sm border border-slate-100 overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-slate-50 border-b border-slate-100">
                  <tr>
                    <th className="px-4 py-3 text-left font-semibold text-slate-600">Invoice No</th>
                    <th className="px-4 py-3 text-left font-semibold text-slate-600">Order ID</th>
                    <th className="px-4 py-3 text-left font-semibold text-slate-600">Customer</th>
                    <th className="px-4 py-3 text-left font-semibold text-slate-600">Status</th>
                    <th className="px-4 py-3 text-left font-semibold text-slate-600">Paid / Total</th>
                    <th className="px-4 py-3 text-left font-semibold text-slate-600">Payment</th>
                    <th className="px-4 py-3 text-right font-semibold text-slate-600">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredRows.map((row) => (
                    <tr key={row.rowKey} className="hover:bg-slate-50">
                      <td className="px-4 py-3 font-mono text-primary font-semibold">
                        <div>{row.invoice.id}</div>
                        <div className="flex flex-wrap gap-1 mt-0.5 font-sans">
                          {!row.isLatestForOrder && (
                            <span className="text-[10px] bg-slate-100 text-slate-600 px-1.5 py-0.5 rounded font-medium">
                              Superseded Rev
                            </span>
                          )}
                          <span className="text-[10px] text-slate-400">{formatDate(row.order.orderDate)}</span>
                        </div>
                      </td>
                      <td className="px-4 py-3 font-mono text-slate-700 font-semibold">
                        {row.order.orderNumber || row.order.id}
                        {row.order.status === 'Cancelled' && (
                          <span className="block w-max mt-0.5 text-[10px] font-sans bg-red-100 text-red-700 px-1.5 py-0.5 rounded font-semibold">
                            {row.order.isArchived ? 'Cancelled / Archived' : 'Order Cancelled'}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 font-medium text-slate-900">
                        <div>{row.order.customerName}</div>
                        {row.order.customerId && (
                          <span className="text-[10px] font-mono text-slate-400">
                            {formatCustomerDisplayId(row.order.customerId)}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={`inline-flex px-2 py-0.5 rounded-full text-[11px] font-semibold ${INVOICE_STATUS_BADGES[row.effectiveStatus]}`}
                        >
                          {row.effectiveStatus}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-slate-700 font-medium">
                        <span className="font-bold text-slate-900">{formatInrCurrency(row.paidAmount)}</span>
                        <span className="text-slate-400"> / {formatInrCurrency(row.totalAmount)}</span>
                        <span className="block text-[11px] text-slate-500">
                          {row.effectiveStatus === 'Cancelled' || row.effectiveStatus === 'Voided'
                            ? 'Bal: ₹0 (Excluded)'
                            : `Bal: ${formatInrCurrency(row.balanceDue)}`}
                        </span>
                        {row.hasMissingPaymentRowWarning && (
                          <span className="inline-flex items-center gap-1 text-[10px] text-amber-800 bg-amber-50 border border-amber-200 px-1.5 py-0.5 rounded mt-0.5 font-semibold">
                            <Info size={10} /> Snapshot Paid Preserved
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={`inline-flex px-2.5 py-0.5 rounded-full text-xs font-semibold ${PAYMENT_STATUS_BADGE_CLASSES[row.paymentStatus]}`}
                        >
                          {getPaymentStatusLabel(row.paymentStatus, lang)}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center justify-end gap-1">
                          <button
                            type="button"
                            onClick={() => handleDownload(row)}
                            disabled={downloading === row.rowKey}
                            className="p-1.5 text-primary hover:bg-blue-50 rounded-lg disabled:opacity-50 cursor-pointer"
                            title={isTa ? 'PDF பதிவிறக்கு' : 'Download PDF'}
                          >
                            {downloading === row.rowKey ? <Loader2 size={15} className="animate-spin" /> : <Download size={15} />}
                          </button>
                          <button
                            type="button"
                            onClick={() => setDetailRow(row)}
                            className="p-1.5 text-slate-500 hover:text-primary hover:bg-slate-100 rounded-lg cursor-pointer"
                            title={isTa ? 'விவரங்கள் காண்க' : 'View Details'}
                          >
                            <Eye size={15} />
                          </button>
                          {row.effectiveStatus === 'Archived' ? (
                            <button
                              type="button"
                              onClick={() => {
                                setModalError('');
                                setArchiveTarget({ row, mode: 'restore' });
                              }}
                              className="p-1.5 text-emerald-700 hover:bg-emerald-50 rounded-lg cursor-pointer"
                              title={isTa ? 'மீட்டெடு' : 'Restore Invoice'}
                            >
                              <RotateCcw size={15} />
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => {
                                setModalError('');
                                setArchiveTarget({ row, mode: 'archive' });
                              }}
                              className="p-1.5 text-slate-500 hover:text-slate-800 hover:bg-slate-100 rounded-lg cursor-pointer"
                              title={isTa ? 'காப்பகப்படுத்து' : 'Archive Invoice'}
                            >
                              <Archive size={15} />
                            </button>
                          )}
                          {row.effectiveStatus !== 'Voided' && (
                            <button
                              type="button"
                              onClick={() => {
                                setModalError('');
                                setVoidReason('');
                                setVoidTarget(row);
                              }}
                              className="p-1.5 text-amber-700 hover:bg-amber-50 rounded-lg cursor-pointer"
                              title={isTa ? 'ரசீதை Void செய்' : 'Void Invoice'}
                            >
                              <Ban size={15} />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => {
                              setModalError('');
                              setConfirmTestDelete(false);
                              setDeleteTarget(row);
                            }}
                            className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-lg cursor-pointer"
                            title={isTa ? 'சோதனை/வரைவு ரசீதை நீக்கு' : 'Delete Draft / Test Invoice'}
                          >
                            <Trash2 size={15} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Mobile Cards */}
          <div className="md:hidden space-y-3">
            {filteredRows.map((row) => (
              <div key={row.rowKey} className="bg-white rounded-xl shadow-sm border border-slate-100 p-4 space-y-2">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="font-mono text-primary font-semibold text-sm">{row.invoice.id}</span>
                    <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full ${INVOICE_STATUS_BADGES[row.effectiveStatus]}`}>
                      {row.effectiveStatus}
                    </span>
                  </div>
                  <span
                    className={`inline-flex px-2 py-0.5 rounded-full text-xs font-semibold ${PAYMENT_STATUS_BADGE_CLASSES[row.paymentStatus]}`}
                  >
                    {getPaymentStatusLabel(row.paymentStatus, lang)}
                  </span>
                </div>
                <p className="text-sm font-medium text-slate-900">{row.order.customerName}</p>
                <p className="text-xs text-slate-500">
                  {row.order.orderNumber || row.order.id} · {formatDate(row.order.orderDate)}
                </p>
                <p className="text-sm font-medium text-slate-700">
                  Paid: {formatInrCurrency(row.paidAmount)} / {formatInrCurrency(row.totalAmount)} (
                  {row.effectiveStatus === 'Cancelled' || row.effectiveStatus === 'Voided'
                    ? 'Bal: ₹0 Excluded'
                    : `Bal: ${formatInrCurrency(row.balanceDue)}`}
                  )
                </p>
                {row.hasMissingPaymentRowWarning && (
                  <p className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 px-2 py-1 rounded">
                    Payment snapshot preserved ({formatInrCurrency(row.paidAmount)})
                  </p>
                )}
                <div className="grid grid-cols-3 gap-1.5 pt-1">
                  <button
                    type="button"
                    onClick={() => handleDownload(row)}
                    disabled={downloading === row.rowKey}
                    className="flex items-center justify-center gap-1 bg-primary/10 text-primary py-2 rounded-lg text-xs font-medium cursor-pointer"
                  >
                    <Download size={13} /> PDF
                  </button>
                  <button
                    type="button"
                    onClick={() => setDetailRow(row)}
                    className="flex items-center justify-center gap-1 bg-slate-100 text-slate-700 py-2 rounded-lg text-xs font-medium cursor-pointer"
                  >
                    <Eye size={13} /> Details
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setModalError('');
                      setConfirmTestDelete(false);
                      setDeleteTarget(row);
                    }}
                    className="flex items-center justify-center gap-1 bg-red-50 text-red-600 py-2 rounded-lg text-xs font-medium cursor-pointer"
                  >
                    <Trash2 size={13} /> Delete
                  </button>
                </div>
              </div>
            ))}
          </div>
        </>
      )}

      {/* View Invoice Details Modal */}
      {detailRow && (
        <div className="fixed inset-0 z-[120] flex items-center justify-center p-4" role="dialog" aria-modal="true">
          <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm" onClick={() => setDetailRow(null)} />
          <div className="relative bg-white rounded-2xl shadow-2xl w-full max-w-lg max-h-[90vh] flex flex-col overflow-hidden z-10">
            <div className="px-6 py-4 bg-slate-50 border-b border-slate-100 flex items-center justify-between">
              <div>
                <h3 className="font-bold text-slate-900 text-base font-mono">{detailRow.invoice.id}</h3>
                <p className="text-xs text-slate-500">
                  Order {detailRow.order.orderNumber || detailRow.order.id} · Revision R{detailRow.invoice.revisionNumber || 1}
                </p>
              </div>
              <button onClick={() => setDetailRow(null)} className="text-slate-400 hover:text-slate-700 p-1">
                <X size={18} />
              </button>
            </div>
            <div className="p-6 space-y-4 overflow-y-auto text-sm">
              <div className="grid grid-cols-2 gap-3 bg-slate-50 p-3.5 rounded-xl border border-slate-100 text-xs">
                <div>
                  <span className="text-slate-500 block">Customer</span>
                  <strong className="text-slate-900">{detailRow.order.customerName}</strong>
                  {detailRow.order.customerId && (
                    <span className="block font-mono text-slate-400">
                      {formatCustomerDisplayId(detailRow.order.customerId)}
                    </span>
                  )}
                </div>
                <div>
                  <span className="text-slate-500 block">Invoice / Order Status</span>
                  <span className={`inline-flex px-2 py-0.5 rounded-full text-[11px] font-semibold mt-0.5 ${INVOICE_STATUS_BADGES[detailRow.effectiveStatus]}`}>
                    Invoice: {detailRow.effectiveStatus}
                  </span>
                  <span className="block text-slate-600 mt-0.5">Order: {detailRow.order.status}</span>
                </div>
                <div>
                  <span className="text-slate-500 block">Total Amount</span>
                  <strong className="text-slate-900 text-sm">{formatInrCurrency(detailRow.totalAmount)}</strong>
                </div>
                <div>
                  <span className="text-slate-500 block">Paid / Balance Due</span>
                  <strong className="text-emerald-700">{formatInrCurrency(detailRow.paidAmount)}</strong> paid ·{' '}
                  <strong>{formatInrCurrency(detailRow.balanceDue)}</strong> due
                  {detailRow.originalBalanceDue !== detailRow.balanceDue && (
                    <span className="block text-[10px] text-slate-500">
                      Excluded balance (Cancelled/Voided): {formatInrCurrency(detailRow.originalBalanceDue)}
                    </span>
                  )}
                </div>
              </div>

              {detailRow.hasMissingPaymentRowWarning && (
                <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900">
                  Historical payment of <strong>{formatInrCurrency(detailRow.paidAmount)}</strong> was preserved from the
                  invoice snapshot/order advance record, even though no matching row was found in `payments`.
                </div>
              )}

              {detailRow.invoice.voidReason && (
                <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-900">
                  <strong>Void Reason:</strong> {detailRow.invoice.voidReason}
                </div>
              )}

              <div>
                <h4 className="text-xs font-bold uppercase text-slate-500 mb-2">Preserved Payment History</h4>
                {(() => {
                  const txList =
                    detailRow.order.payments && detailRow.order.payments.length > 0
                      ? detailRow.order.payments
                      : detailRow.invoice.paymentSnapshot || [];
                  if (txList.length === 0) {
                    return <p className="text-xs text-slate-400">No individual payment transactions recorded.</p>;
                  }
                  return (
                    <div className="space-y-1.5">
                      {txList.map((p, i) => (
                        <div key={p.id || i} className="flex justify-between items-center text-xs bg-slate-50 px-3 py-2 rounded-lg border border-slate-100">
                          <span>
                            {formatDate(p.date)} · <strong>{p.method}</strong> {p.transactionRef ? `(${p.transactionRef})` : ''}
                          </span>
                          <strong className="text-emerald-700">{formatInrCurrency(p.amount)}</strong>
                        </div>
                      ))}
                    </div>
                  );
                })()}
              </div>
            </div>
            <div className="px-6 py-3 bg-slate-50 border-t border-slate-100 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => handleDownload(detailRow)}
                className="px-4 py-2 bg-primary text-white rounded-xl text-xs font-semibold cursor-pointer inline-flex items-center gap-1.5"
              >
                <Download size={14} /> Download PDF
              </button>
              <button
                type="button"
                onClick={() => setDetailRow(null)}
                className="px-4 py-2 border border-slate-300 rounded-xl text-xs font-medium text-slate-700"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Archive / Restore Invoice Modal */}
      {archiveTarget && (
        <div className="fixed inset-0 z-[130] flex items-center justify-center p-4" role="dialog" aria-modal="true">
          <div className="fixed inset-0 bg-slate-900/50 backdrop-blur-sm" onClick={() => !actionBusy && setArchiveTarget(null)} />
          <div className="relative bg-white rounded-2xl shadow-2xl w-full max-w-md p-6 z-10 space-y-4">
            <h3 className="font-bold text-slate-900 text-base">
              {archiveTarget.mode === 'archive'
                ? isTa ? 'ரசீதை காப்பகப்படுத்து' : 'Archive Invoice'
                : isTa ? 'ரசீதை மீட்டெடு' : 'Restore Invoice'}
            </h3>
            <p className="text-sm text-slate-600">
              {archiveTarget.mode === 'archive'
                ? `Archive invoice ${archiveTarget.row.invoice.id} (Order ${archiveTarget.row.order.orderNumber || archiveTarget.row.order.id})? All payment records and revisions remain preserved.`
                : `Restore invoice ${archiveTarget.row.invoice.id} back to Active invoices?`}
            </p>
            {modalError && <div role="alert" className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-800">{modalError}</div>}
            <div className="flex gap-3">
              <button type="button" disabled={actionBusy} onClick={() => setArchiveTarget(null)} className="flex-1 py-2.5 border border-slate-300 rounded-xl text-sm text-slate-700">
                Cancel
              </button>
              <button
                type="button"
                disabled={actionBusy}
                onClick={confirmArchiveOrRestore}
                className="flex-1 py-2.5 bg-slate-800 hover:bg-slate-900 text-white rounded-xl text-sm font-semibold inline-flex items-center justify-center gap-2 cursor-pointer"
              >
                {actionBusy && <Loader2 size={14} className="animate-spin" />}
                {archiveTarget.mode === 'archive' ? 'Archive Invoice' : 'Restore Invoice'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Void Invoice Modal */}
      {voidTarget && (
        <div className="fixed inset-0 z-[130] flex items-center justify-center p-4" role="dialog" aria-modal="true">
          <div className="fixed inset-0 bg-slate-900/50 backdrop-blur-sm" onClick={() => !actionBusy && setVoidTarget(null)} />
          <div className="relative bg-white rounded-2xl shadow-2xl w-full max-w-md p-6 z-10 space-y-4">
            <h3 className="font-bold text-slate-900 text-base">
              {isTa ? `ரசீது ${voidTarget.invoice.id}-ஐ Void செய்` : `Void Invoice ${voidTarget.invoice.id}`}
            </h3>
            <p className="text-sm text-slate-600">
              Voiding marks invoice <strong className="font-mono">{voidTarget.invoice.id}</strong> (Order{' '}
              <strong>{voidTarget.order.orderNumber || voidTarget.order.id}</strong>) as Voided, removes its balance due from
              active receivables, and preserves all payment & revision history.
            </p>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Void Reason (optional)</label>
              <input
                type="text"
                value={voidReason}
                disabled={actionBusy}
                onChange={(e) => setVoidReason(e.target.value)}
                placeholder="e.g. Revised billing / Cancelled event"
                className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs"
              />
            </div>
            {modalError && <div role="alert" className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-800">{modalError}</div>}
            <div className="flex gap-3">
              <button type="button" disabled={actionBusy} onClick={() => setVoidTarget(null)} className="flex-1 py-2.5 border border-slate-300 rounded-xl text-sm text-slate-700">
                Cancel
              </button>
              <button
                type="button"
                disabled={actionBusy}
                onClick={confirmVoidInvoice}
                className="flex-1 py-2.5 bg-amber-600 hover:bg-amber-700 text-white rounded-xl text-sm font-semibold inline-flex items-center justify-center gap-2 cursor-pointer"
              >
                {actionBusy && <Loader2 size={14} className="animate-spin" />}
                Void Invoice
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Draft/Test Invoice Modal */}
      {deleteTarget && (
        <div className="fixed inset-0 z-[130] flex items-center justify-center p-4" role="dialog" aria-modal="true">
          <div className="fixed inset-0 bg-slate-900/50 backdrop-blur-sm" onClick={() => !actionBusy && setDeleteTarget(null)} />
          <div className="relative bg-white rounded-2xl shadow-2xl w-full max-w-md p-6 z-10 space-y-4">
            <h3 className="font-bold text-slate-900 text-base">
              {isTa ? 'ரசீதை நிரந்தரமாக நீக்கவும்' : 'Permanently Delete Invoice'}
            </h3>
            <div className="text-sm text-slate-600 space-y-2">
              <p>
                Invoice: <strong className="font-mono text-slate-900">{deleteTarget.invoice.id}</strong> (Order{' '}
                <strong className="font-mono">{deleteTarget.order.orderNumber || deleteTarget.order.id}</strong>)
              </p>
              <p className="text-xs text-slate-600">
                Customer: <strong>{deleteTarget.order.customerName}</strong> · Paid:{' '}
                <strong>{formatInrCurrency(deleteTarget.paidAmount)}</strong> · Status:{' '}
                <strong>{deleteTarget.effectiveStatus}</strong>
              </p>
            </div>

            {!['Draft', 'Voided', 'Cancelled'].includes(deleteTarget.effectiveStatus) && !deleteTarget.invoice.isTestInvoice && (
              <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900 space-y-2">
                <p className="font-semibold">
                  Genuine issued invoices should normally be Voided or Archived to preserve accounting history.
                </p>
                <label className="flex items-start gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={confirmTestDelete}
                    disabled={actionBusy}
                    onChange={(e) => setConfirmTestDelete(e.target.checked)}
                    className="mt-0.5 rounded border-amber-400"
                  />
                  <span>Confirm this is an eligible test/draft invoice and permanently remove this invoice record (payment records will remain untouched).</span>
                </label>
              </div>
            )}

            {modalError && <div role="alert" className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-800">{modalError}</div>}

            <div className="flex gap-3">
              <button type="button" disabled={actionBusy} onClick={() => setDeleteTarget(null)} className="flex-1 py-2.5 border border-slate-300 rounded-xl text-sm text-slate-700">
                Cancel
              </button>
              <button
                type="button"
                disabled={
                  actionBusy ||
                  (!['Draft', 'Voided', 'Cancelled'].includes(deleteTarget.effectiveStatus) &&
                    !deleteTarget.invoice.isTestInvoice &&
                    !confirmTestDelete)
                }
                onClick={confirmDeleteInvoice}
                className="flex-1 py-2.5 bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white rounded-xl text-sm font-semibold inline-flex items-center justify-center gap-2 cursor-pointer"
              >
                {actionBusy && <Loader2 size={14} className="animate-spin" />}
                {actionBusy ? 'Deleting...' : 'Delete Invoice'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
