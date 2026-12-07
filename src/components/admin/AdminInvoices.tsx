import React, { useState, useEffect, useMemo } from 'react';
import { FileText, Download, AlertTriangle } from 'lucide-react';
import { orderService } from '../../services/orderService';
import { invoiceService } from '../../services/invoiceService';
import { generateInvoicePDF } from '../../utils/generateInvoicePDF';
import { useLanguage } from '../../context/LanguageContext';
import {
  calculateOrderPaymentSummary,
  formatInrCurrency,
  getPaymentStatusLabel,
  PAYMENT_STATUS_BADGE_CLASSES,
  type CanonicalPaymentStatus,
} from '../../utils/paymentCalculations';
import type { Invoice, Order } from '../../types/admin';

function formatDate(d: string) {
  if (!d) return '';
  return new Date(d.includes('T') ? d : d + 'T00:00:00').toLocaleDateString('en-IN', {
    day: 'numeric', month: 'short', year: 'numeric',
  });
}

interface InvoiceDisplayRow {
  rowKey: string;
  invoice: Invoice;
  order: Order;
  isLatestForOrder: boolean;
  totalAmount: number;
  paidAmount: number;
  balanceDue: number;
  paymentStatus: CanonicalPaymentStatus;
}

export const AdminInvoices: React.FC = () => {
  const { lang } = useLanguage();
  const isTa = lang === 'ta';

  const [orders, setOrders] = useState<Order[]>([]);
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [downloading, setDownloading] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState('');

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
    loadAll();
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

    invoices.forEach((inv) => {
      const order = orderByUuid.get(inv.orderId) || orderByNumber.get(inv.orderNumber || inv.orderId);
      if (!order) return;
      seenOrderWithoutInv.add(order.id);
      const isLatest = (inv.revisionNumber || 1) >= (latestByOrderUuid.get(order.id) || 1);

      const useSnapshot = !isLatest && inv.totalAmount !== undefined && inv.paidAmount !== undefined;
      const summary = useSnapshot
        ? calculateOrderPaymentSummary(inv.totalAmount, inv.paymentSnapshot || [])
        : calculateOrderPaymentSummary(order.totalAmount, order.payments);

      list.push({
        rowKey: inv.dbId || inv.id,
        invoice: inv,
        order,
        isLatestForOrder: isLatest,
        totalAmount: useSnapshot ? (inv.totalAmount ?? summary.totalAmount) : summary.totalAmount,
        paidAmount: useSnapshot ? (inv.paidAmount ?? summary.totalPaid) : summary.totalPaid,
        balanceDue: useSnapshot ? (inv.balanceAmount ?? summary.balanceDue) : summary.balanceDue,
        paymentStatus: useSnapshot && inv.paymentStatus ? inv.paymentStatus as CanonicalPaymentStatus : summary.paymentStatus,
      });
    });

    // Include orders flagged invoiceGenerated whose invoice metadata only exists locally/pending
    orders
      .filter((o) => o.invoiceGenerated && !seenOrderWithoutInv.has(o.id))
      .forEach((order) => {
        const summary = calculateOrderPaymentSummary(order.totalAmount, order.payments);
        const inv: Invoice = {
          id: `INV-${order.orderNumber || order.id}`,
          orderId: order.id,
          orderNumber: order.orderNumber,
          revisionNumber: 1,
          generatedAt: order.createdAt,
        };
        list.push({
          rowKey: `order-${order.id}`,
          invoice: inv,
          order,
          isLatestForOrder: true,
          totalAmount: summary.totalAmount,
          paidAmount: summary.totalPaid,
          balanceDue: summary.balanceDue,
          paymentStatus: summary.paymentStatus,
        });
      });

    return list.sort(
      (a, b) => new Date(b.invoice.generatedAt).getTime() - new Date(a.invoice.generatedAt).getTime()
    );
  }, [orders, invoices]);

  async function handleDownload(row: InvoiceDisplayRow) {
    setErrorMsg('');
    setDownloading(row.rowKey);
    try {
      const { order: freshOrder } = await orderService.getFreshOrderWithPayments(row.order.id);

      if (!row.isLatestForOrder && row.invoice.paymentSnapshot !== undefined) {
        // Render frozen archived revision accurately without altering live order data
        const archivedOrderView: Order = {
          ...freshOrder,
          totalAmount: row.invoice.totalAmount ?? freshOrder.totalAmount,
          payments: row.invoice.paymentSnapshot,
        };
        await generateInvoicePDF(archivedOrderView, row.invoice, lang);
      } else {
        const latestInv = await invoiceService.issueOrGetLatestInvoice(freshOrder);
        await generateInvoicePDF(freshOrder, latestInv, lang);
        await loadAll();
      }
    } catch (err: any) {
      console.error('Invoice PDF error:', err);
      setErrorMsg(
        err?.message ||
          (isTa
            ? 'நேரடி கட்டணத் தகவல்களை உறுதிப்படுத்த முடியவில்லை.'
            : 'Failed to verify live payment data from Supabase.')
      );
    } finally {
      setTimeout(() => setDownloading(null), 800);
    }
  }

  return (
    <div className="p-4 md:p-6">
      <div className="mb-6">
        <h2 className="text-xl font-bold text-slate-900">
          {isTa ? 'ரசீதுகள் (Invoices)' : 'Invoices'}
        </h2>
        <p className="text-sm text-slate-500 mt-0.5">
          {isTa
            ? 'உருவாக்கப்பட்ட அனைத்து ரசீதுகள் மற்றும் திருத்தப் பதிவுகள். எப்போது வேண்டுமானாலும் பதிவிறக்கலாம்.'
            : 'All generated invoices and historical revisions synced with live payment records.'}
        </p>
      </div>

      {errorMsg && (
        <div
          role="alert"
          className="mb-4 bg-red-50 border border-red-200 text-red-700 rounded-xl px-4 py-3 text-xs flex items-center gap-2"
        >
          <AlertTriangle size={15} className="flex-shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {rows.length === 0 ? (
        <div className="bg-white rounded-xl border border-slate-100 py-12 text-center text-slate-400">
          <FileText size={40} className="mx-auto mb-3 text-slate-200" />
          <p className="text-sm">No invoices generated yet.</p>
          <p className="text-xs mt-1">Generate invoices from the Orders section.</p>
        </div>
      ) : (
        <>
          {/* Desktop */}
          <div className="hidden md:block bg-white rounded-xl shadow-sm border border-slate-100 overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-slate-50 border-b border-slate-100">
                  <tr>
                    <th className="px-5 py-3 text-left font-semibold text-slate-600">Invoice No</th>
                    <th className="px-5 py-3 text-left font-semibold text-slate-600">Order ID</th>
                    <th className="px-5 py-3 text-left font-semibold text-slate-600">Customer</th>
                    <th className="px-5 py-3 text-left font-semibold text-slate-600">Order Date</th>
                    <th className="px-5 py-3 text-left font-semibold text-slate-600">Paid / Total</th>
                    <th className="px-5 py-3 text-left font-semibold text-slate-600">Payment Status</th>
                    <th className="px-5 py-3 text-left font-semibold text-slate-600">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {rows.map((row) => (
                    <tr key={row.rowKey} className="hover:bg-slate-50">
                      <td className="px-5 py-3 font-mono text-primary font-semibold">
                        {row.invoice.id}
                        {!row.isLatestForOrder && (
                          <span className="ml-2 text-[10px] font-sans bg-slate-100 text-slate-600 px-1.5 py-0.5 rounded">
                            Archive
                          </span>
                        )}
                      </td>
                      <td className="px-5 py-3 font-mono text-slate-700 font-semibold">
                        {row.order.orderNumber || row.order.id}
                      </td>
                      <td className="px-5 py-3 font-medium text-slate-900">{row.order.customerName}</td>
                      <td className="px-5 py-3 text-slate-600">{formatDate(row.order.orderDate)}</td>
                      <td className="px-5 py-3 text-slate-700 font-medium">
                        <span className="font-bold text-slate-900">{formatInrCurrency(row.paidAmount)}</span>
                        <span className="text-slate-400"> / {formatInrCurrency(row.totalAmount)}</span>
                        <span className="block text-[11px] text-slate-500">
                          Bal: {formatInrCurrency(row.balanceDue)}
                        </span>
                      </td>
                      <td className="px-5 py-3">
                        <span
                          className={`inline-flex px-2.5 py-0.5 rounded-full text-xs font-semibold ${PAYMENT_STATUS_BADGE_CLASSES[row.paymentStatus]}`}
                        >
                          {getPaymentStatusLabel(row.paymentStatus, lang)}
                        </span>
                      </td>
                      <td className="px-5 py-3">
                        <button
                          onClick={() => handleDownload(row)}
                          disabled={downloading === row.rowKey}
                          className="flex items-center gap-1.5 text-primary hover:text-primary/80 text-xs font-medium disabled:opacity-50 cursor-pointer"
                        >
                          <Download size={14} />
                          {downloading === row.rowKey ? 'Downloading…' : 'Download PDF'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Mobile */}
          <div className="md:hidden space-y-3">
            {rows.map((row) => (
              <div key={row.rowKey} className="bg-white rounded-xl shadow-sm border border-slate-100 p-4">
                <div className="flex items-center justify-between mb-2">
                  <span className="font-mono text-primary font-semibold text-sm">{row.invoice.id}</span>
                  <span
                    className={`inline-flex px-2 py-0.5 rounded-full text-xs font-semibold ${PAYMENT_STATUS_BADGE_CLASSES[row.paymentStatus]}`}
                  >
                    {getPaymentStatusLabel(row.paymentStatus, lang)}
                  </span>
                </div>
                <p className="text-sm font-medium text-slate-900">{row.order.customerName}</p>
                <p className="text-xs text-slate-500 mt-0.5">
                  {row.order.orderNumber || row.order.id} · {formatDate(row.order.orderDate)}
                </p>
                <p className="text-sm font-medium text-slate-700 mt-1">
                  Paid: {formatInrCurrency(row.paidAmount)} / {formatInrCurrency(row.totalAmount)} (Bal:{' '}
                  {formatInrCurrency(row.balanceDue)})
                </p>
                <button
                  onClick={() => handleDownload(row)}
                  disabled={downloading === row.rowKey}
                  className="mt-3 w-full flex items-center justify-center gap-2 bg-primary/10 text-primary py-2 rounded-lg text-sm font-medium disabled:opacity-50 cursor-pointer"
                >
                  <Download size={14} />
                  {downloading === row.rowKey ? 'Downloading…' : 'Download PDF'}
                </button>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
};
