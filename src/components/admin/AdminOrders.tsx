import React, { useState, useEffect, useCallback } from 'react';
import {
  Search,
  ChevronDown,
  ChevronUp,
  Eye,
  Trash2,
  X,
  Check,
  AlertTriangle,
  IndianRupee,
  Plus,
  Pencil,
  Download,
  Phone,
  MessageSquare,
  Globe,
  Store,
  FileText,
  ChefHat,
  Loader2,
  Archive,
  RotateCcw,
  Ban,
} from 'lucide-react';
import { orderService, type OrderDeletionSafety } from '../../services/orderService';
import { customerService, formatCustomerDisplayId } from '../../services/customerService';
import { invoiceService } from '../../services/invoiceService';
import { kitchenSheetService } from '../../services/kitchenSheetService';
import { AdminToast, type AdminToastMessage, type AdminToastTone } from './AdminToast';
import { subscribeAdminDataUpdated } from '../../utils/adminSync';
import { generateInvoicePDF } from '../../utils/generateInvoicePDF';
import {
  calculateOrderPaymentSummary,
  formatInrCurrency,
  getOrderBalanceDue,
  getOrderPaymentStatus,
  getOrderTotalPaid,
  getPaymentStatusLabel,
  getValidOrderPayments,
  PAYMENT_STATUS_BADGE_CLASSES,
  PAYMENT_STATUS_OPTIONS,
  roundCurrency,
  SUPPORTED_PAYMENT_METHODS,
  validatePaymentEntry,
  validatePaymentStatusSelection,
  type CanonicalPaymentStatus,
} from '../../utils/paymentCalculations';
import { AdminAddOrderModal } from './AdminAddOrderModal';
import { KitchenOrderSheetModal } from './KitchenOrderSheetModal';
import { useLanguage } from '../../context/LanguageContext';
import type { Order, OrderItem, OrderStatus, OrderPayment, PaymentMethod, OrderSource } from '../../types/admin';
import { MEASUREMENT_UNITS, normalizeUnitId } from '../../data/units';
import {
  getLocalizedDishName,
  getLocalizedCategoryName,
  localizeOrderItemNotes,
  resolveDishCategoryId,
} from '../../utils/foodLocalization';

const ORDER_STATUSES: OrderStatus[] = [
  'Pending', 'Confirmed', 'In Preparation', 'Ready', 'Completed', 'Cancelled',
];

const ORDER_SOURCES: OrderSource[] = [
  'Phone Call', 'WhatsApp', 'Website', 'Direct / Walk-in', 'Other',
];

const statusColor: Record<string, string> = {
  Pending: 'bg-yellow-100 text-yellow-800',
  Confirmed: 'bg-blue-100 text-blue-800',
  'In Preparation': 'bg-purple-100 text-purple-800',
  Ready: 'bg-cyan-100 text-cyan-800',
  Completed: 'bg-green-100 text-green-800',
  Cancelled: 'bg-red-100 text-red-800',
};

const sourceBadgeStyles: Record<string, { bg: string; text: string; border: string }> = {
  'Phone Call': { bg: 'bg-emerald-50', text: 'text-emerald-800', border: 'border-emerald-200' },
  'WhatsApp': { bg: 'bg-green-50', text: 'text-green-800', border: 'border-green-200' },
  'Website': { bg: 'bg-blue-50', text: 'text-blue-800', border: 'border-blue-200' },
  'Direct / Walk-in': { bg: 'bg-purple-50', text: 'text-purple-800', border: 'border-purple-200' },
  'Other': { bg: 'bg-slate-50', text: 'text-slate-800', border: 'border-slate-200' },
};

function formatDate(d: string) {
  if (!d) return '';
  return new Date(d.includes('T') ? d : d + 'T00:00:00').toLocaleDateString('en-IN', {
    day: 'numeric', month: 'short', year: 'numeric',
  });
}

function getSourceIcon(src?: string) {
  switch (src) {
    case 'Phone Call':
      return <Phone size={12} className="text-emerald-600" />;
    case 'WhatsApp':
      return <MessageSquare size={12} className="text-green-600" />;
    case 'Direct / Walk-in':
      return <Store size={12} className="text-purple-600" />;
    case 'Website':
      return <Globe size={12} className="text-blue-600" />;
    default:
      return <FileText size={12} className="text-slate-500" />;
  }
}

// ─── ORDER DETAIL MODAL ────────────────────────────────────────────────
interface OrderDetailProps {
  order: Order;
  onClose: () => void;
  onUpdated: () => void;
  onOpenKitchenSheet: (order: Order) => void;
  onRequestAction?: (action: 'cancel' | 'archive' | 'restore' | 'delete', order: Order) => void;
}

interface OrderFormSnapshot {
  totalAmount: number;
  status: OrderStatus;
  notes: string;
  adminNotes: string;
  cateringLocation: string;
  eventAddress: string;
  city: string;
  pinCode: string;
  landmark: string;
  eventType: string;
  itemsSignature: string;
}

const normalizeFormText = (value?: string | null): string =>
  (value ?? '').replace(/\r\n/g, '\n').trim();

function buildInitialEditableItems(ord: Order): OrderItem[] {
  return (ord.items || []).map((item) => {
    const matchedFq = ord.foodQuantities?.find(
      (fq) => (item.dishId && fq.dishId === item.dishId) || fq.dishName === item.dishName
    );
    const effectiveQty =
      item.quantity !== undefined && item.quantity !== null && Number(item.quantity) > 0
        ? Number(item.quantity)
        : matchedFq?.quantity && matchedFq.quantity > 0
        ? Number(matchedFq.quantity)
        : undefined;
    const effectiveUnit = item.unit || matchedFq?.unit || undefined;
    return {
      ...item,
      categoryId: resolveDishCategoryId(item.dishId, item.dishName, item.categoryId),
      quantity: effectiveQty,
      unit: effectiveUnit,
    };
  });
}

function buildItemsSignature(items: OrderItem[], qtyDrafts?: Record<number, string>): string {
  return JSON.stringify(
    items.map((it, idx) => ({
      dishId: it.dishId,
      dishName: it.dishName,
      qty: qtyDrafts ? (qtyDrafts[idx] ?? '').trim() : (it.quantity ?? ''),
      unit: normalizeUnitId(it.unit || ''),
    }))
  );
}

const createOrderSnapshot = (ord: Order): OrderFormSnapshot => {
  const initialItems = buildInitialEditableItems(ord);
  const draftMap: Record<number, string> = {};
  initialItems.forEach((it, idx) => {
    draftMap[idx] = it.quantity !== undefined && it.quantity !== null ? String(it.quantity) : '';
  });
  return {
    totalAmount: roundCurrency(ord.totalAmount),
    status: ord.status,
    notes: normalizeFormText(ord.notes),
    adminNotes: normalizeFormText(ord.adminNotes),
    cateringLocation: normalizeFormText(ord.cateringLocation),
    eventAddress: normalizeFormText(ord.eventAddress),
    city: normalizeFormText(ord.city),
    pinCode: normalizeFormText(ord.pinCode),
    landmark: normalizeFormText(ord.landmark),
    eventType: normalizeFormText(ord.eventType),
    itemsSignature: buildItemsSignature(initialItems, draftMap),
  };
};

const OrderDetail: React.FC<OrderDetailProps> = ({
  order: initialOrder,
  onClose,
  onUpdated,
  onOpenKitchenSheet,
  onRequestAction,
}) => {
  const { lang } = useLanguage();
  const isTa = lang === 'ta';

  const [order, setOrder] = useState<Order>(initialOrder);
  const [savedSnapshot, setSavedSnapshot] = useState<OrderFormSnapshot>(() =>
    createOrderSnapshot(initialOrder)
  );
  const [totalAmt, setTotalAmt] = useState(
    initialOrder.totalAmount ? String(initialOrder.totalAmount) : ''
  );
  const [payments, setPayments] = useState<OrderPayment[]>(getValidOrderPayments(initialOrder));
  const [notes, setNotes] = useState(initialOrder.notes || '');
  const [adminNotes, setAdminNotes] = useState(initialOrder.adminNotes || '');
  const [status, setStatus] = useState<OrderStatus>(initialOrder.status);
  const [cateringLocation, setCateringLocation] = useState(initialOrder.cateringLocation || '');
  const [eventAddress, setEventAddress] = useState(
    initialOrder.eventAddress && initialOrder.eventAddress.toLowerCase() !== 'not specified'
      ? initialOrder.eventAddress
      : ''
  );
  const [city, setCity] = useState(initialOrder.city || '');
  const [pinCode, setPinCode] = useState(initialOrder.pinCode || '');
  const [landmark, setLandmark] = useState(initialOrder.landmark || '');
  const [eventType, setEventType] = useState(initialOrder.eventType || '');
  const [editableItems, setEditableItems] = useState<OrderItem[]>(() =>
    buildInitialEditableItems(initialOrder)
  );
  const [qtyDrafts, setQtyDrafts] = useState<Record<number, string>>(() => {
    const initial = buildInitialEditableItems(initialOrder);
    const map: Record<number, string> = {};
    initial.forEach((it, idx) => {
      map[idx] = it.quantity !== undefined && it.quantity !== null ? String(it.quantity) : '';
    });
    return map;
  });
  const [itemErrors, setItemErrors] = useState<Record<number, string>>({});
  const [payError, setPayError] = useState('');
  const [saveError, setSaveError] = useState('');
  const [saveSuccess, setSaveSuccess] = useState('');
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState('');
  const [downloadingInvoice, setDownloadingInvoice] = useState(false);
  const [loadingPayments, setLoadingPayments] = useState(false);
  const [paymentsLoadError, setPaymentsLoadError] = useState('');
  const [isSubmittingPayment, setIsSubmittingPayment] = useState(false);
  const [isDeletingPayment, setIsDeletingPayment] = useState(false);

  // Payment Add / Edit Modal state
  const [isPaymentModalOpen, setIsPaymentModalOpen] = useState(false);
  const [paymentModalMode, setPaymentModalMode] = useState<'standard' | 'partial_status' | 'full_confirm'>('standard');
  const [editingPaymentId, setEditingPaymentId] = useState<string | null>(null);
  const [payAmountInput, setPayAmountInput] = useState('');
  const [payDateInput, setPayDateInput] = useState('');
  const [payMethodInput, setPayMethodInput] = useState<PaymentMethod>('UPI');
  const [payRefInput, setPayRefInput] = useState('');
  const [payNoteInput, setPayNoteInput] = useState('');
  const [fullPayConfirmed, setFullPayConfirmed] = useState(false);
  const [modalError, setModalError] = useState('');

  // Delete Payment Confirmation Modal state
  const [deletingPaymentId, setDeletingPaymentId] = useState<string | null>(null);

  function showToast(msg: string) {
    setToast(msg);
    setTimeout(() => setToast(''), 3000);
  }

  const fetchLivePayments = useCallback(
    async (isCancelledCheck?: () => boolean) => {
      if (!initialOrder?.id) return;
      setLoadingPayments(true);
      setPaymentsLoadError('');
      try {
        const fresh = await orderService.getPaymentsForOrder(initialOrder.id);
        if (!isCancelledCheck?.() && Array.isArray(fresh)) {
          setPayments(fresh);
        }
      } catch (err: any) {
        console.error('[AdminOrders] Failed to fetch payment records:', err);
        if (!isCancelledCheck?.()) {
          setPaymentsLoadError(
            isTa
              ? 'கட்டண வரலாற்றை ஏற்ற முடியவில்லை. தயவுசெய்து மீண்டும் முயற்சிக்கவும்.'
              : 'Unable to load payment history. Please retry.'
          );
        }
      } finally {
        if (!isCancelledCheck?.()) setLoadingPayments(false);
      }
    },
    [initialOrder?.id, isTa]
  );

  // Fetch authoritative payments from Supabase when order is opened
  useEffect(() => {
    let cancelled = false;
    fetchLivePayments(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [fetchLivePayments]);

  // Automatic Dynamic Calculations (single source of truth)
  const total = roundCurrency(totalAmt === '' ? 0 : totalAmt);
  const paymentSummary = calculateOrderPaymentSummary(total, payments);
  const currentTotalPaid = paymentSummary.totalPaid;
  const currentBalanceDue = paymentSummary.balanceDue;
  const currentPayStatus: CanonicalPaymentStatus = paymentSummary.paymentStatus;

  const hasUnsavedChanges =
    total !== savedSnapshot.totalAmount ||
    status !== savedSnapshot.status ||
    normalizeFormText(notes) !== savedSnapshot.notes ||
    normalizeFormText(adminNotes) !== savedSnapshot.adminNotes ||
    normalizeFormText(cateringLocation) !== savedSnapshot.cateringLocation ||
    normalizeFormText(eventAddress) !== savedSnapshot.eventAddress ||
    normalizeFormText(city) !== savedSnapshot.city ||
    normalizeFormText(pinCode) !== savedSnapshot.pinCode ||
    normalizeFormText(landmark) !== savedSnapshot.landmark ||
    normalizeFormText(eventType) !== savedSnapshot.eventType ||
    buildItemsSignature(editableItems, qtyDrafts) !== savedSnapshot.itemsSignature;

  function openAddPaymentModal(mode: 'standard' | 'partial_status' | 'full_confirm' = 'standard') {
    if (loadingPayments || paymentsLoadError) {
      setPayError(
        paymentsLoadError ||
          (isTa ? 'முதலில் கட்டண வரலாற்றை ஏற்றவும்.' : 'Unable to load payment history. Please retry.')
      );
      return;
    }
    setEditingPaymentId(null);
    setPaymentModalMode(mode);
    setPayAmountInput(mode === 'full_confirm' && currentBalanceDue > 0 ? String(currentBalanceDue) : '');
    setPayDateInput(new Date().toISOString().split('T')[0]);
    setPayMethodInput('UPI');
    setPayRefInput('');
    setPayNoteInput(mode === 'full_confirm' ? 'Final balance settlement' : '');
    setFullPayConfirmed(false);
    setModalError('');
    setIsPaymentModalOpen(true);
  }

  function openEditPaymentModal(payment: OrderPayment) {
    setEditingPaymentId(payment.id);
    setPaymentModalMode('standard');
    setPayAmountInput(String(payment.amount));
    setPayDateInput(payment.date || new Date().toISOString().split('T')[0]);
    setPayMethodInput((payment.method as PaymentMethod) || 'UPI');
    setPayRefInput(payment.transactionRef || '');
    setPayNoteInput(payment.note || '');
    setFullPayConfirmed(false);
    setModalError('');
    setIsPaymentModalOpen(true);
  }

  async function handlePaymentStatusDropdownChange(targetStatus: CanonicalPaymentStatus) {
    setPayError('');
    if (loadingPayments || paymentsLoadError) {
      setPayError(
        paymentsLoadError ||
          (isTa ? 'முதலில் கட்டண வரலாற்றை ஏற்றவும்.' : 'Unable to load payment history. Please retry.')
      );
      return;
    }
    if (targetStatus === currentPayStatus) {
      return;
    }

    const decision = validatePaymentStatusSelection(targetStatus, total, payments);
    if (!decision.allowed) {
      if (decision.action === 'open_partial_modal') {
        openAddPaymentModal('partial_status');
        return;
      }
      if (decision.action === 'open_full_payment_modal') {
        openAddPaymentModal('full_confirm');
        return;
      }
      setPayError((isTa ? decision.messageTa : decision.messageEn) || 'Invalid payment status selection.');
      return;
    }

    try {
      const updated = await orderService.syncOrderPaymentStatus(order.id, targetStatus, total);
      setOrder(updated);
      setSavedSnapshot((prev) => ({
        ...prev,
        totalAmount: roundCurrency(updated.totalAmount),
      }));
      onUpdated();
      showToast(isTa ? 'கட்டண நிலை வெற்றிகரமாக புதுப்பிக்கப்பட்டது.' : 'Payment status updated successfully.');
    } catch (err: any) {
      setPayError(err?.message || 'Payment status could not be updated.');
    }
  }

  async function handleSavePayment(e?: React.FormEvent) {
    if (e) e.preventDefault();
    if (isSubmittingPayment) return;
    setModalError('');

    const isSettlement = paymentModalMode === 'full_confirm';
    const amt = roundCurrency(payAmountInput);
    const validation = validatePaymentEntry({
      amount: amt,
      date: payDateInput,
      method: payMethodInput,
      transactionRef: payRefInput,
      note: payNoteInput,
      totalAmount: total,
      existingPayments: payments,
      editingPaymentId,
      isSettlementConfirmation: isSettlement,
    });

    if (!validation.valid) {
      setModalError((isTa ? validation.errorTa : validation.errorEn) || 'Invalid payment details.');
      return;
    }

    if (isSettlement && !fullPayConfirmed) {
      setModalError(
        isTa
          ? 'முழுத் தொகையும் பெறப்பட்டதை உறுதிப்படுத்தும் பெட்டியைத் தேர்ந்தெடுக்கவும்.'
          : 'Please tick the confirmation box verifying that the remaining payment was actually received.'
      );
      return;
    }

    setIsSubmittingPayment(true);
    try {
      if (editingPaymentId) {
        const result = await orderService.updatePayment(
          order.id,
          editingPaymentId,
          {
            amount: amt,
            date: payDateInput,
            method: payMethodInput,
            transactionRef: payRefInput.trim() || undefined,
            note: payNoteInput.trim() || undefined,
          },
          total
        );
        setOrder(result.order);
        setPayments(result.payments);
        setSavedSnapshot((prev) => ({
          ...prev,
          totalAmount: roundCurrency(result.order.totalAmount),
        }));
        setIsPaymentModalOpen(false);
        onUpdated();
        showToast(isTa ? 'கட்டணம் வெற்றிகரமாக புதுப்பிக்கப்பட்டது.' : 'Payment updated successfully.');
      } else {
        const result = await orderService.addPayment(
          order.id,
          {
            amount: amt,
            date: payDateInput,
            method: payMethodInput,
            transactionRef: payRefInput.trim() || undefined,
            note: payNoteInput.trim() || undefined,
          },
          total,
          { isSettlementConfirmation: isSettlement }
        );
        setOrder(result.order);
        setPayments(result.payments);
        setSavedSnapshot((prev) => ({
          ...prev,
          totalAmount: roundCurrency(result.order.totalAmount),
        }));
        setIsPaymentModalOpen(false);
        onUpdated();
        showToast(isTa ? 'கட்டணம் வெற்றிகரமாக சேமிக்கப்பட்டது.' : 'Payment saved successfully.');
      }
    } catch (err: any) {
      console.error('Save payment error:', err);
      setModalError(err.message || 'Payment could not be saved.');
    } finally {
      setIsSubmittingPayment(false);
    }
  }

  async function handleDeletePayment() {
    if (!deletingPaymentId) return;
    setIsDeletingPayment(true);
    try {
      const result = await orderService.deletePayment(order.id, deletingPaymentId, total);
      setOrder(result.order);
      setPayments(result.payments);
      setSavedSnapshot((prev) => ({
        ...prev,
        totalAmount: roundCurrency(result.order.totalAmount),
      }));
      setDeletingPaymentId(null);
      onUpdated();
      showToast(isTa ? 'கட்டணப் பதிவு நீக்கப்பட்டது.' : 'Payment deleted successfully.');
    } catch (err: any) {
      console.error('Delete payment error:', err);
      setPayError(err.message || 'Failed to delete payment from Supabase.');
      showToast(err.message || 'Failed to delete payment.');
    } finally {
      setIsDeletingPayment(false);
    }
  }

  async function handleSave() {
    if (saving) return;
    setPayError('');
    setSaveError('');
    setSaveSuccess('');

    const rawParsed = totalAmt.trim() === '' ? 0 : Number(totalAmt);
    if (!Number.isFinite(rawParsed) || rawParsed < 0) {
      const invalidMsg = isTa
        ? 'மொத்த தொகை ₹0 அல்லது அதற்கு மேல் இருக்க வேண்டும்.'
        : 'Total amount must be ₹0 or greater.';
      setPayError(invalidMsg);
      setSaveError(invalidMsg);
      return;
    }

    // Validate all item-wise quantities (manual numeric entry; blank = Not specified)
    const nextItemErrs: Record<number, string> = {};
    const validatedItems: OrderItem[] = editableItems.map((it, idx) => {
      const raw = (qtyDrafts[idx] ?? '').trim();
      if (raw === '') {
        return {
          ...it,
          quantity: undefined,
        };
      }
      const parsed = Number(raw);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        nextItemErrs[idx] = isTa
          ? 'அளவு 0-ஐ விட அதிகமாக இருக்க வேண்டும் (அல்லது காலியாக விடவும்).'
          : 'Quantity must be greater than 0 (or leave blank if not specified).';
        return it;
      }
      return {
        ...it,
        quantity: Math.round(parsed * 1000) / 1000,
        unit: it.unit || 'Pieces',
      };
    });

    if (Object.keys(nextItemErrs).length > 0) {
      setItemErrors(nextItemErrs);
      const errMsg = isTa
        ? 'உணவு அளவுகளில் உள்ள பிழைகளை சரிசெய்யவும்.'
        : 'Please fix invalid food item quantities before saving.';
      setSaveError(errMsg);
      showToast(errMsg);
      return;
    }
    setItemErrors({});

    setSaving(true);
    try {
      const updated = await orderService.updateOrderTotalAndDetails(order.id, {
        totalAmount: total,
        status,
        notes,
        adminNotes,
        items: validatedItems,
        cateringLocation,
        eventAddress,
        city,
        pinCode,
        landmark,
        eventType,
      });

      const normalizedNotes = updated.notes || '';
      const normalizedAdminNotes = updated.adminNotes || '';
      const syncedItems = buildInitialEditableItems(updated);
      const syncedDrafts: Record<number, string> = {};
      syncedItems.forEach((it, idx) => {
        syncedDrafts[idx] =
          it.quantity !== undefined && it.quantity !== null ? String(it.quantity) : '';
      });

      setOrder(updated);
      setTotalAmt(updated.totalAmount > 0 ? String(updated.totalAmount) : '');
      setPayments(updated.payments || payments);
      setStatus(updated.status);
      setNotes(normalizedNotes);
      setAdminNotes(normalizedAdminNotes);
      setCateringLocation(updated.cateringLocation || '');
      setEventAddress(
        updated.eventAddress && updated.eventAddress.toLowerCase() !== 'not specified'
          ? updated.eventAddress
          : ''
      );
      setCity(updated.city || '');
      setPinCode(updated.pinCode || '');
      setLandmark(updated.landmark || '');
      setEventType(updated.eventType || '');
      setEditableItems(syncedItems);
      setQtyDrafts(syncedDrafts);
      setSavedSnapshot(createOrderSnapshot(updated));

      const successMsg = isTa
        ? 'ஆர்டர் விவரங்கள் வெற்றிகரமாக சேமிக்கப்பட்டன.'
        : 'Order details saved successfully.';
      setSaveSuccess(successMsg);
      onUpdated();
      showToast(isTa ? 'மாற்றங்கள் சேமிக்கப்பட்டன.' : 'Changes saved successfully.');
    } catch (err: any) {
      console.error('Save order error:', err);
      const errMsg = err?.message || 'Failed to save order details to Supabase.';
      setPayError(errMsg);
      setSaveError(errMsg);
      showToast(errMsg);
    } finally {
      setSaving(false);
    }
  }

  async function handleDownloadInvoice() {
    setPayError('');
    setSaveError('');
    if (hasUnsavedChanges) {
      const msg = isTa
        ? 'பில் (Invoice PDF) உருவாக்கும் முன் மாற்றங்களைச் சேமிக்கவும்.'
        : 'Please click "Save Changes" before generating the Invoice PDF.';
      setPayError(msg);
      setSaveError(msg);
      showToast(msg);
      return;
    }

    setDownloadingInvoice(true);
    try {
      // Query authoritative fresh order & payments from Supabase before generating PDF
      const { order: verifiedOrder } = await orderService.getFreshOrderWithPayments(order.id);
      setPaymentsLoadError('');
      const syncedItems = buildInitialEditableItems(verifiedOrder);
      const syncedDrafts: Record<number, string> = {};
      syncedItems.forEach((it, idx) => {
        syncedDrafts[idx] =
          it.quantity !== undefined && it.quantity !== null ? String(it.quantity) : '';
      });
      setOrder(verifiedOrder);
      setPayments(verifiedOrder.payments || []);
      setTotalAmt(verifiedOrder.totalAmount > 0 ? String(verifiedOrder.totalAmount) : '');
      setStatus(verifiedOrder.status);
      setNotes(verifiedOrder.notes || '');
      setAdminNotes(verifiedOrder.adminNotes || '');
      setCateringLocation(verifiedOrder.cateringLocation || '');
      setEventAddress(
        verifiedOrder.eventAddress && verifiedOrder.eventAddress.toLowerCase() !== 'not specified'
          ? verifiedOrder.eventAddress
          : ''
      );
      setCity(verifiedOrder.city || '');
      setPinCode(verifiedOrder.pinCode || '');
      setLandmark(verifiedOrder.landmark || '');
      setEventType(verifiedOrder.eventType || '');
      setEditableItems(syncedItems);
      setQtyDrafts(syncedDrafts);
      setSavedSnapshot(createOrderSnapshot(verifiedOrder));

      const inv = await invoiceService.issueOrGetLatestInvoice(verifiedOrder);
      await generateInvoicePDF(verifiedOrder, inv, lang);
      onUpdated();
      showToast(
        isTa
          ? `பில் (${inv.id}) உருவாக்கப்பட்டு பதிவிறக்கப்பட்டது.`
          : `Invoice ${inv.id} generated and downloaded.`
      );
    } catch (err: any) {
      console.error('Invoice PDF error:', err);
      const errMsg =
        err?.message ||
        (isTa
          ? 'நேரடி கட்டணத் தகவல்களை உறுதிப்படுத்த முடியாததால் பில் உருவாக்கம் நிறுத்தப்பட்டது.'
          : 'Failed to verify live payment data from Supabase. Invoice PDF generation aborted.');
      setPayError(errMsg);
      showToast(errMsg);
    } finally {
      setTimeout(() => setDownloadingInvoice(false), 800);
    }
  }

  const srcBadge = sourceBadgeStyles[order.orderSource || 'Website'] || sourceBadgeStyles['Other'];

  return (
    <>
      {/* Toast Notification */}
      {toast && (
        <div className="fixed top-4 right-4 z-[200] bg-slate-900 text-white px-5 py-3 rounded-xl shadow-xl flex items-center gap-2 text-sm">
          <Check size={16} className="text-green-400" />
          <span>{toast}</span>
        </div>
      )}

      {/* Backdrop */}
      <div className="fixed inset-0 z-[100] bg-slate-900/60 backdrop-blur-sm" onClick={onClose} />

      {/* Scrollable modal wrapper */}
      <div className="fixed inset-0 z-[101] flex items-start justify-center p-3 sm:p-4 pt-6 overflow-y-auto pointer-events-none">
        <div className="relative bg-white rounded-2xl shadow-2xl w-full max-w-2xl my-4 overflow-hidden pointer-events-auto border border-slate-100">
          {/* Header */}
          <div className="flex items-center justify-between px-6 py-4 border-b border-slate-100 bg-slate-50">
            <div className="flex items-center gap-3">
              <div>
                <div className="flex items-center gap-2">
                  <h3 className="font-bold text-slate-900 text-lg">{order.orderNumber || order.id}</h3>
                  <span
                    className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-semibold border ${srcBadge.bg} ${srcBadge.text} ${srcBadge.border}`}
                  >
                    {getSourceIcon(order.orderSource)}
                    {order.orderSource || 'Website'}
                  </span>
                </div>
                <p className="text-xs text-slate-500 mt-0.5">Created: {formatDate(order.createdAt)}</p>
              </div>
            </div>
            <div className="flex items-center gap-2 flex-wrap justify-end">
              <button
                onClick={() => onOpenKitchenSheet(order)}
                className="px-3 py-1.5 text-xs font-bold text-amber-800 bg-amber-50 hover:bg-amber-100 border border-amber-200/80 rounded-lg transition-colors cursor-pointer flex items-center gap-1.5"
                title="Generate / View Kitchen Order Sheet"
              >
                <ChefHat size={14} />
                <span>Kitchen Sheet</span>
              </button>
              <button
                onClick={handleDownloadInvoice}
                disabled={downloadingInvoice}
                className="px-3 py-1.5 text-xs font-semibold text-primary bg-blue-50 hover:bg-blue-100 border border-blue-200/60 rounded-lg transition-colors cursor-pointer flex items-center gap-1.5 disabled:opacity-50"
              >
                <Download size={14} />
                <span>{downloadingInvoice ? 'Generating…' : 'Invoice PDF'}</span>
              </button>
              <button
                onClick={onClose}
                className="text-slate-400 hover:text-slate-700 p-1.5 rounded-lg hover:bg-slate-200/60 transition-colors"
              >
                <X size={20} />
              </button>
            </div>
          </div>

          {onRequestAction && (
            <div className="px-6 py-2 bg-white border-b border-slate-100 flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="text-slate-500 font-medium">
                {isTa ? 'ஆர்டர் செயல்கள்:' : 'Order Actions:'}
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                {order.status !== 'Cancelled' && (
                  <button
                    type="button"
                    onClick={() => onRequestAction('cancel', order)}
                    className="px-2.5 py-1 rounded-lg bg-amber-50 text-amber-800 hover:bg-amber-100 border border-amber-200 font-semibold inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Ban size={12} /> {isTa ? 'ரத்து செய்' : 'Cancel Order'}
                  </button>
                )}
                {order.isArchived ? (
                  <button
                    type="button"
                    onClick={() => onRequestAction('restore', order)}
                    className="px-2.5 py-1 rounded-lg bg-emerald-50 text-emerald-800 hover:bg-emerald-100 border border-emerald-200 font-semibold inline-flex items-center gap-1 cursor-pointer"
                  >
                    <RotateCcw size={12} /> {isTa ? 'மீட்டெடு' : 'Restore Order'}
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => onRequestAction('archive', order)}
                    className="px-2.5 py-1 rounded-lg bg-slate-100 text-slate-700 hover:bg-slate-200 border border-slate-200 font-semibold inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Archive size={12} /> {isTa ? 'காப்பகப்படுத்து' : 'Archive Order'}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onRequestAction('delete', order)}
                  className="px-2.5 py-1 rounded-lg bg-red-50 text-red-700 hover:bg-red-100 border border-red-200 font-semibold inline-flex items-center gap-1 cursor-pointer"
                >
                  <Trash2 size={12} /> {isTa ? 'நிரந்தரமாக நீக்கு' : 'Permanently Delete'}
                </button>
              </div>
            </div>
          )}

          <div className="p-6 space-y-6 max-h-[82vh] overflow-y-auto">
            {/* Customer & Catering Function Location Info */}
            <div className="bg-slate-50/70 p-4 rounded-xl border border-slate-100 space-y-3 text-sm">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div>
                  <p className="text-slate-500 text-xs mb-0.5">{isTa ? 'வாடிக்கையாளர் பெயர்' : 'Customer Name'}</p>
                  <div className="flex items-center gap-2 flex-wrap">
                    <p className="font-semibold text-slate-900">{order.customerName}</p>
                    {order.customerId && (
                      <span className="text-[10px] font-mono bg-orange-100/70 text-primary px-1.5 py-0.5 rounded font-semibold">
                        {formatCustomerDisplayId(order.customerId)}
                      </span>
                    )}
                  </div>
                </div>
                <div>
                  <p className="text-slate-500 text-xs mb-0.5">{isTa ? 'கைப்பேசி எண்' : 'Mobile Number'}</p>
                  <p className="font-semibold text-slate-900">{order.mobile}</p>
                  {order.alternativeMobile && (
                    <p className="text-xs text-slate-400">Alt: {order.alternativeMobile}</p>
                  )}
                </div>
                <div>
                  <p className="text-slate-500 text-xs mb-0.5">{isTa ? 'ஆர்டர் மூலம்' : 'Order Source'}</p>
                  <p className="font-semibold text-slate-900">{order.orderSource || 'Website'}</p>
                </div>
                <div>
                  <p className="text-slate-500 text-xs mb-0.5">{isTa ? 'நிகழ்வு தேதி & நேரம்' : 'Function Date & Time'}</p>
                  <p className="font-semibold text-slate-900">
                    {formatDate(order.orderDate)} {order.deliveryTime ? `• ${order.deliveryTime}` : ''}
                  </p>
                </div>
                {order.guestCount !== null && order.guestCount !== undefined && order.guestCount > 0 && (
                  <div>
                    <p className="text-slate-500 text-xs mb-0.5">{isTa ? 'விருந்தினர் எண்ணிக்கை' : 'Number of Guests'}</p>
                    <p className="font-semibold text-slate-900">
                      {order.guestCount} {isTa ? 'விருந்தினர்கள்' : 'guests'}
                    </p>
                  </div>
                )}
                <div>
                  <label className="block text-slate-600 text-xs font-medium mb-1">
                    {isTa ? 'நிகழ்வு வகை' : 'Event Type'}
                  </label>
                  <input
                    type="text"
                    value={eventType}
                    onChange={(e) => setEventType(e.target.value)}
                    placeholder={isTa ? 'எ.கா. திருமணம், பிறந்தநாள்' : 'e.g. Wedding, Birthday'}
                    className="w-full px-2.5 py-1.5 text-xs sm:text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary"
                  />
                </div>
              </div>

              {/* Editable Catering Location & Function Address */}
              <div className="pt-2.5 border-t border-slate-200/80 space-y-2.5">
                <p className="text-[11px] font-bold text-primary uppercase tracking-wider">
                  {isTa ? 'கேட்டரிங் நடைபெறும் இடம் & நிகழ்ச்சி முகவரி' : 'Catering Location & Function Address'}
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-xs text-slate-600 font-medium mb-1">
                      {isTa ? 'மண்டபம் / இடத்தின் பெயர்' : 'Catering Location / Venue Name'}
                    </label>
                    <input
                      type="text"
                      value={cateringLocation}
                      onChange={(e) => setCateringLocation(e.target.value)}
                      placeholder={isTa ? 'எ.கா. ஸ்ரீ காமாட்சி திருமண மண்டபம்' : 'e.g. Sri Kamakshi Amman Mandapam'}
                      className="w-full px-2.5 py-1.5 text-xs sm:text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-slate-600 font-medium mb-1">
                      {isTa ? 'நிகழ்ச்சி நடைபெறும் முகவரி' : 'Catering Address'}
                    </label>
                    <input
                      type="text"
                      value={eventAddress}
                      onChange={(e) => setEventAddress(e.target.value)}
                      placeholder={isTa ? 'கதவு எண், தெரு, பகுதி' : 'Door No., Street, Area'}
                      className="w-full px-2.5 py-1.5 text-xs sm:text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary"
                    />
                  </div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <div>
                    <label className="block text-xs text-slate-600 font-medium mb-1">
                      {isTa ? 'நகரம் / ஊர்' : 'City'}
                    </label>
                    <input
                      type="text"
                      value={city}
                      onChange={(e) => setCity(e.target.value)}
                      placeholder={isTa ? 'எ.கா. காஞ்சிபுரம்' : 'e.g. Kanchipuram'}
                      className="w-full px-2.5 py-1.5 text-xs sm:text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-slate-600 font-medium mb-1">
                      {isTa ? 'அஞ்சல் குறியீடு (PIN)' : 'PIN Code'}
                    </label>
                    <input
                      type="text"
                      value={pinCode}
                      onChange={(e) => setPinCode(e.target.value)}
                      maxLength={10}
                      placeholder="631501"
                      className="w-full px-2.5 py-1.5 text-xs sm:text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-slate-600 font-medium mb-1">
                      {isTa ? 'அடையாளம் (Landmark)' : 'Landmark'}
                    </label>
                    <input
                      type="text"
                      value={landmark}
                      onChange={(e) => setLandmark(e.target.value)}
                      placeholder={isTa ? 'அருகிலுள்ள அடையாளம்' : 'Nearby landmark'}
                      className="w-full px-2.5 py-1.5 text-xs sm:text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary"
                    />
                  </div>
                </div>
              </div>
            </div>

            {/* Kitchen Preparation Sheet Status Block */}
            {(() => {
              const savedSheet = kitchenSheetService.getByOrderId(order.id);
              const kStatus = savedSheet?.status || order.kitchenSheetStatus || 'Not Prepared';
              return (
                <div className="bg-amber-50/60 border border-amber-200/80 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <div className="w-9 h-9 rounded-xl bg-amber-100 text-amber-800 flex items-center justify-center flex-shrink-0 border border-amber-200">
                      <ChefHat size={18} />
                    </div>
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-bold text-amber-950 uppercase tracking-wider">
                          Kitchen Prep Status:
                        </span>
                        <span className="text-xs font-extrabold px-2.5 py-0.5 rounded-full bg-white text-amber-800 border border-amber-300 shadow-2xs">
                          {kStatus}
                        </span>
                      </div>
                      <p className="text-xs text-amber-800 mt-0.5">
                        {savedSheet
                          ? `${savedSheet.items.length} confirmed preparation items saved for cooking master`
                          : 'No preparation sheet saved yet. Click to generate cooking master copy.'}
                      </p>
                    </div>
                  </div>
                  <button
                    onClick={() => onOpenKitchenSheet(order)}
                    className="px-3.5 py-1.5 bg-primary hover:bg-primary/90 text-white rounded-xl text-xs font-bold shadow-xs cursor-pointer flex items-center justify-center gap-1.5 whitespace-nowrap self-start sm:self-auto"
                  >
                    <ChefHat size={14} />
                    <span>Generate Kitchen Sheet</span>
                  </button>
                </div>
              );
            })()}

            {/* Selected Dishes & Manual Item-Wise Quantity Management */}
            <div className="bg-slate-50 rounded-xl p-4 border border-slate-100 space-y-2.5">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <h4 className="text-xs font-bold text-primary uppercase tracking-wider">
                  {isTa
                    ? `ஆர்டர் செய்யப்பட்ட உணவுகள் & அளவுகள் (${editableItems.length})`
                    : `Ordered Food Items & Item-Wise Quantities (${editableItems.length})`}
                </h4>
                <span className="text-[11px] text-slate-500">
                  {isTa
                    ? 'அளவை உள்ளிடவும் அல்லது குறிப்பிடப்படவில்லை எனில் காலியாக விடவும்'
                    : 'Enter manual quantities & units (leave blank if Not specified)'}
                </span>
              </div>
              <div className="space-y-2">
                {editableItems.map((item, i) => {
                  const primaryDishName = getLocalizedDishName(
                    item.dishId,
                    item.dishName,
                    lang,
                    item.dishNameTa
                  );
                  const secondaryDishName = getLocalizedDishName(
                    item.dishId,
                    item.dishName,
                    isTa ? 'en' : 'ta',
                    item.dishNameTa
                  );
                  const categoryLabel = getLocalizedCategoryName(
                    resolveDishCategoryId(item.dishId, item.dishName, item.categoryId),
                    lang
                  );
                  const localizedNote = localizeOrderItemNotes(item.notes, lang);
                  const draftVal = qtyDrafts[i] ?? '';
                  const currentUnitVal = normalizeUnitId(item.unit || 'Pieces');
                  const rowErr = itemErrors[i];

                  return (
                    <div
                      key={`${item.dishId}-${i}`}
                      className={`bg-white p-3 rounded-xl border shadow-xs space-y-1.5 ${
                        rowErr ? 'border-red-300 bg-red-50/20' : 'border-slate-100'
                      }`}
                    >
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 text-sm">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="text-primary font-bold">{i + 1}.</span>
                            <span className="font-semibold text-slate-900">{primaryDishName}</span>
                            {secondaryDishName && secondaryDishName !== primaryDishName && (
                              <span className="text-xs text-slate-500 font-normal">
                                ({secondaryDishName})
                              </span>
                            )}
                            <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-slate-100 text-slate-700 border border-slate-200">
                              {categoryLabel}
                            </span>
                          </div>
                          {localizedNote && (
                            <div className="mt-1 ml-5">
                              {localizedNote.toLowerCase().includes('normal meal') ||
                              localizedNote.includes('சாதாரண சாப்பாடு') ? (
                                <span className="inline-flex items-center gap-1 text-[11px] font-bold text-orange-800 bg-orange-50 px-2.5 py-1 rounded-md border border-orange-200">
                                  🍛 {localizedNote}
                                </span>
                              ) : localizedNote.includes('Includes:') ||
                                localizedNote.includes('உள்ளடக்கியவை:') ||
                                localizedNote.toLowerCase().includes('custom') ? (
                                <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-800 bg-emerald-50 px-2 py-0.5 rounded-md border border-emerald-200">
                                  🌿 {localizedNote}
                                </span>
                              ) : (
                                <p className="text-[11px] text-slate-500 italic">
                                  {localizedNote}
                                </p>
                              )}
                            </div>
                          )}
                        </div>

                        {/* Manual quantity input + Unit selector (no +/- stepper buttons) */}
                        <div className="flex items-center gap-2 flex-shrink-0">
                          <input
                            type="number"
                            min="0.001"
                            step="any"
                            value={draftVal}
                            onChange={(e) => {
                              const nextVal = e.target.value;
                              setQtyDrafts((prev) => ({ ...prev, [i]: nextVal }));
                              setItemErrors((prev) => {
                                const cp = { ...prev };
                                delete cp[i];
                                return cp;
                              });
                              const parsed = parseFloat(nextVal);
                              setEditableItems((prev) =>
                                prev.map((it, idx) =>
                                  idx === i
                                    ? {
                                        ...it,
                                        quantity:
                                          nextVal.trim() === ''
                                            ? undefined
                                            : Number.isFinite(parsed)
                                            ? parsed
                                            : it.quantity,
                                        unit: it.unit || currentUnitVal,
                                      }
                                    : it
                                )
                              );
                            }}
                            placeholder={isTa ? 'குறிப்பிடப்படவில்லை' : 'Not specified'}
                            aria-label={`${primaryDishName} ${isTa ? 'அளவு' : 'Quantity'}`}
                            className="w-28 px-2.5 py-1.5 text-xs sm:text-sm font-semibold text-slate-900 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:bg-white focus:ring-2 focus:ring-primary/30 focus:border-primary"
                          />
                          <select
                            value={item.unit ? normalizeUnitId(item.unit) : currentUnitVal}
                            onChange={(e) => {
                              const nextUnit = e.target.value;
                              setEditableItems((prev) =>
                                prev.map((it, idx) =>
                                  idx === i ? { ...it, unit: nextUnit } : it
                                )
                              );
                            }}
                            aria-label={`${primaryDishName} ${isTa ? 'அலகு' : 'Unit'}`}
                            className="px-2.5 py-1.5 text-xs sm:text-sm font-medium bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:bg-white focus:ring-2 focus:ring-primary/30 focus:border-primary cursor-pointer"
                          >
                            {MEASUREMENT_UNITS.map((u) => (
                              <option key={u.id} value={u.id}>
                                {isTa ? u.shortTa : u.shortEn}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>
                      {rowErr && <p className="text-xs text-red-600 font-medium pl-5">{rowErr}</p>}
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Additional Food Quantities (Legacy kg items if distinct) */}
            {order.foodQuantities &&
              order.foodQuantities.length > 0 &&
              order.foodQuantities.some((fq) => !order.items.some((it) => it.dishId === fq.dishId)) && (
                <div className="bg-slate-50 rounded-xl p-4 border border-slate-100 space-y-2">
                  <h4 className="text-xs font-bold text-primary uppercase tracking-wider mb-2">
                    Additional Quantities
                  </h4>
                  <div className="space-y-2">
                    {order.foodQuantities
                      .filter((fq) => !order.items.some((it) => it.dishId === fq.dishId))
                      .map((fq, i) => (
                        <div
                          key={i}
                          className="flex items-center justify-between text-sm bg-white p-2.5 rounded-lg border border-slate-100"
                        >
                          <span className="font-medium text-slate-800">{fq.dishName}</span>
                          <span className="font-bold text-slate-900">
                            {fq.quantity} {fq.unit}
                          </span>
                        </div>
                      ))}
                  </div>
                </div>
              )}

            {/* PAYMENT DETAILS - MULTIPLE SPLIT PAYMENTS SYSTEM */}
            <div className="border border-slate-200 rounded-xl p-4 sm:p-5 space-y-4">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h4 className="text-xs font-bold text-primary uppercase tracking-wider">
                    {isTa ? 'கட்டண விவரங்கள்' : 'Payment Details'}
                  </h4>
                  <p className="text-xs text-slate-500 mt-0.5">
                    {isTa
                      ? 'வாடிக்கையாளர் முன்பணம் மற்றும் தவணைக் கட்டணங்களைப் பதிவு செய்க'
                      : 'Record customer installment and advance payments'}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {hasUnsavedChanges && (
                    <span className="inline-flex px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-100 text-amber-800 border border-amber-200">
                      {isTa ? 'சேமிக்கப்படாத மாற்றம்' : 'Unsaved changes'}
                    </span>
                  )}
                  <span
                    className={`inline-flex px-2.5 py-1 rounded-full text-xs font-semibold ${PAYMENT_STATUS_BADGE_CLASSES[currentPayStatus]}`}
                    data-testid="order-payment-status-badge"
                  >
                    {getPaymentStatusLabel(currentPayStatus, lang)}
                  </span>
                </div>
              </div>

              {payError && (
                <div
                  role="alert"
                  className="bg-red-50 border border-red-200 text-red-700 rounded-lg px-3 py-2 text-xs flex items-start gap-2"
                >
                  <AlertTriangle size={14} className="flex-shrink-0 mt-0.5" />
                  <span>{payError}</span>
                </div>
              )}

              {/* Total Order Amount & Payment Status Dropdown */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    {isTa ? 'மொத்த தொகை (₹)' : 'Total Amount (₹)'}
                  </label>
                  <div className="relative">
                    <IndianRupee size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                    <input
                      type="number"
                      min="0"
                      value={totalAmt}
                      onChange={(e) => {
                        setTotalAmt(e.target.value);
                        setPayError('');
                        setSaveError('');
                        setSaveSuccess('');
                      }}
                      className="w-full pl-8 pr-4 py-2 border border-slate-300 rounded-lg text-sm font-semibold text-slate-900 focus:outline-none focus:ring-2 focus:ring-primary/40 bg-white"
                      placeholder="0"
                    />
                  </div>
                </div>

                <div>
                  <label
                    htmlFor="order-payment-status-select"
                    className="block text-xs font-medium text-slate-700 mb-1"
                  >
                    {isTa ? 'கட்டண நிலை' : 'Payment Status'}
                  </label>
                  <select
                    id="order-payment-status-select"
                    data-testid="payment-status-select"
                    disabled={loadingPayments || Boolean(paymentsLoadError)}
                    value={currentPayStatus}
                    onChange={(e) =>
                      handlePaymentStatusDropdownChange(e.target.value as CanonicalPaymentStatus)
                    }
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm font-semibold text-slate-900 focus:outline-none focus:ring-2 focus:ring-primary/40 bg-white cursor-pointer disabled:bg-slate-100 disabled:text-slate-400 disabled:cursor-not-allowed"
                  >
                    {PAYMENT_STATUS_OPTIONS.map((opt) => (
                      <option key={opt} value={opt}>
                        {isTa ? getPaymentStatusLabel(opt, 'ta') : opt}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Payment History Section */}
              <div className="pt-1">
                <div className="flex items-center justify-between mb-3">
                  <h5 className="text-xs font-bold text-slate-700 uppercase tracking-wider">
                    {isTa ? 'பணம் செலுத்திய விவரங்கள்' : 'Payment History'}{' '}
                    {!paymentsLoadError && payments.length > 0 && `(${payments.length})`}
                  </h5>
                  <button
                    type="button"
                    disabled={loadingPayments || Boolean(paymentsLoadError)}
                    onClick={() => openAddPaymentModal('standard')}
                    className="inline-flex items-center gap-1.5 bg-primary hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs font-medium px-3 py-1.5 rounded-lg shadow-sm transition-colors cursor-pointer"
                  >
                    <Plus size={14} />
                    {isTa ? 'கட்டணம் சேர்க்க' : 'Add Payment'}
                  </button>
                </div>

                {loadingPayments ? (
                  <div className="py-6 text-center text-xs text-slate-500 bg-slate-50 rounded-lg flex items-center justify-center gap-2">
                    <Loader2 size={16} className="animate-spin text-primary" />
                    <span>
                      {isTa
                        ? 'Supabase-இலிருந்து கட்டண விவரங்கள் ஏற்றப்படுகின்றன…'
                        : 'Loading payment history from Supabase…'}
                    </span>
                  </div>
                ) : paymentsLoadError ? (
                  <div
                    role="alert"
                    className="py-5 px-4 text-center text-xs bg-red-50 text-red-700 rounded-xl border border-red-200 space-y-2.5"
                  >
                    <div className="flex items-center justify-center gap-1.5 font-semibold">
                      <AlertTriangle size={15} />
                      <span>{paymentsLoadError}</span>
                    </div>
                    <p className="text-[11px] text-red-600">
                      {isTa
                        ? 'உண்மையான கட்டண நிலுவையை உறுதிசெய்யும் வரை புதிய கட்டணங்களைச் சேர்க்க முடியாது.'
                        : 'New payment entries are paused until actual saved payments are loaded from Supabase.'}
                    </p>
                    <button
                      type="button"
                      onClick={() => fetchLivePayments()}
                      className="inline-flex items-center gap-1.5 bg-red-600 hover:bg-red-700 text-white px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer"
                    >
                      {isTa ? 'மீண்டும் முயற்சிக்கவும்' : 'Retry'}
                    </button>
                  </div>
                ) : payments.length === 0 ? (
                  <div className="py-6 text-center text-xs text-slate-400 bg-slate-50 rounded-lg border border-dashed border-slate-200">
                    {isTa
                      ? 'பணம் செலுத்திய பதிவுகள் இல்லை. முன்பணம் சேர்க்க "கட்டணம் சேர்க்க" என்பதைக் கிளிக் செய்க.'
                      : 'No payments recorded yet. Click "Add Payment" to record an advance.'}
                  </div>
                ) : (
                  <div className="space-y-2">
                    {payments.map((p) => (
                      <div
                        key={p.id}
                        className="flex items-center justify-between p-3 bg-slate-50 rounded-xl border border-slate-100 text-xs"
                      >
                        <div>
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-bold text-slate-900 text-sm">
                              {formatInrCurrency(Number(p.amount))}
                            </span>
                            <span className="bg-white border border-slate-200 px-2 py-0.5 rounded text-slate-700 font-medium">
                              {p.method}
                            </span>
                            <span className="text-slate-400">{p.date}</span>
                            {p.transactionRef && (
                              <span className="bg-blue-50 text-blue-700 border border-blue-200 px-1.5 py-0.5 rounded font-mono text-[11px]">
                                Ref: {p.transactionRef}
                              </span>
                            )}
                          </div>
                          {p.note && <p className="text-slate-500 mt-1 italic">{p.note}</p>}
                        </div>
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => openEditPaymentModal(p)}
                            className="p-1.5 text-slate-500 hover:text-primary rounded cursor-pointer"
                            title={isTa ? 'கட்டணத்தைத் திருத்து' : 'Edit payment'}
                          >
                            <Pencil size={13} />
                          </button>
                          <button
                            type="button"
                            onClick={() => setDeletingPaymentId(p.id)}
                            className="p-1.5 text-slate-400 hover:text-red-600 rounded cursor-pointer"
                            title={isTa ? 'கட்டணத்தை நீக்கு' : 'Delete payment'}
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Dynamic Summary Box */}
              <div className="bg-slate-50 rounded-xl p-3.5 space-y-2 border border-slate-100">
                <div className="flex justify-between items-center text-slate-600 text-xs">
                  <span>{isTa ? 'மொத்த தொகை:' : 'Total Amount:'}</span>
                  <span className="font-bold text-sm text-slate-900">{formatInrCurrency(total)}</span>
                </div>
                <div className="flex justify-between items-center text-slate-600 text-xs">
                  <span>{isTa ? 'செலுத்திய தொகை:' : 'Total Paid:'}</span>
                  <span className="font-bold text-sm text-green-700">
                    {paymentsLoadError
                      ? isTa
                        ? 'சரிபார்க்க முடியவில்லை'
                        : 'Unable to verify'
                      : formatInrCurrency(currentTotalPaid)}
                  </span>
                </div>
                <div className="flex justify-between items-center text-slate-600 text-xs">
                  <span>{isTa ? 'மீதமுள்ள தொகை:' : 'Balance Due:'}</span>
                  <span className="font-bold text-sm text-slate-900">
                    {paymentsLoadError
                      ? isTa
                        ? 'சரிபார்க்க முடியவில்லை'
                        : 'Unable to verify'
                      : formatInrCurrency(currentBalanceDue)}
                  </span>
                </div>
                <div className="flex justify-between items-center text-slate-600 text-xs pt-2 border-t border-slate-200">
                  <span>{isTa ? 'கட்டண நிலை:' : 'Payment Status:'}</span>
                  {paymentsLoadError ? (
                    <span className="inline-flex px-2 py-0.5 rounded-full text-xs font-semibold bg-slate-200 text-slate-700">
                      {isTa ? 'ஏற்ற முடியவில்லை' : 'Retry required'}
                    </span>
                  ) : (
                    <span
                      className={`inline-flex px-2 py-0.5 rounded-full text-xs font-semibold ${PAYMENT_STATUS_BADGE_CLASSES[currentPayStatus]}`}
                    >
                      {getPaymentStatusLabel(currentPayStatus, lang)}
                    </span>
                  )}
                </div>
              </div>
            </div>

            {/* Status & Notes */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  {isTa ? 'ஆர்டர் நிலை' : 'Order Status'}
                </label>
                <select
                  value={status}
                  onChange={(e) => {
                    setStatus(e.target.value as OrderStatus);
                    setSaveError('');
                    setSaveSuccess('');
                  }}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary/40 bg-white"
                >
                  {ORDER_STATUSES.map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                {isTa ? 'வாடிக்கையாளர் குறிப்புகள்' : 'Customer Instructions / Notes'}
              </label>
              <textarea
                value={notes}
                onChange={(e) => {
                  setNotes(e.target.value);
                  setSaveError('');
                  setSaveSuccess('');
                }}
                rows={2}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary/40 resize-none"
                placeholder="Customer instructions, allergies, delivery requests…"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                {isTa ? 'உள் நிர்வாகக் குறிப்புகள்' : 'Internal Admin Notes'}
              </label>
              <textarea
                value={adminNotes}
                onChange={(e) => {
                  setAdminNotes(e.target.value);
                  setSaveError('');
                  setSaveSuccess('');
                }}
                rows={2}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary/40 resize-none bg-slate-50/50"
                placeholder="Internal catering notes, cook assigned, vessel return reminders…"
              />
            </div>

            {/* Save Error / Success Feedback right beside Save Changes button */}
            {saveError && (
              <div
                role="alert"
                className="bg-red-50 border border-red-200 text-red-700 rounded-xl px-3.5 py-2.5 text-xs flex items-start gap-2"
              >
                <AlertTriangle size={14} className="flex-shrink-0 mt-0.5" />
                <span>{saveError}</span>
              </div>
            )}

            {saveSuccess && !hasUnsavedChanges && (
              <div
                role="status"
                className="bg-green-50 border border-green-200 text-green-800 rounded-xl px-3.5 py-2.5 text-xs flex items-center gap-2 font-medium"
              >
                <Check size={14} className="flex-shrink-0 text-green-600" />
                <span>{saveSuccess}</span>
              </div>
            )}

            {/* Actions */}
            <div className="flex pt-1">
              <button
                type="button"
                onClick={handleSave}
                disabled={saving}
                className="w-full bg-primary hover:bg-primary/90 disabled:opacity-60 disabled:cursor-not-allowed text-white py-2.5 rounded-xl text-sm font-semibold transition-colors cursor-pointer shadow-sm inline-flex items-center justify-center gap-2"
              >
                {saving ? (
                  <>
                    <Loader2 size={16} className="animate-spin" />
                    <span>{isTa ? 'சேமிக்கிறது…' : 'Saving...'}</span>
                  </>
                ) : (
                  <span>{isTa ? 'மாற்றங்களைச் சேமி' : 'Save Changes'}</span>
                )}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* ─── ADD / EDIT PAYMENT MODAL ───────────────────────────── */}
      {isPaymentModalOpen && (
        <div className="fixed inset-0 z-[150] flex items-center justify-center p-4">
          <div
            className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm"
            onClick={() => setIsPaymentModalOpen(false)}
          />
          <div className="relative bg-white rounded-2xl shadow-2xl w-full max-w-md p-6 overflow-hidden z-10">
            <div className="flex items-center justify-between mb-4 border-b border-slate-100 pb-3">
              <h3 className="font-bold text-slate-900 text-base">
                {editingPaymentId
                  ? isTa
                    ? 'கட்டணத்தைத் திருத்து'
                    : 'Edit Payment'
                  : paymentModalMode === 'full_confirm'
                  ? isTa
                    ? 'முழுத் தொகை செலுத்துதலை உறுதி செய்க'
                    : 'Confirm Full Payment Settlement'
                  : paymentModalMode === 'partial_status'
                  ? isTa
                    ? 'முன்பணம் / பகுதித் தொகை சேர்க்க'
                    : 'Record Advance / Partial Payment'
                  : isTa
                  ? 'புதிய கட்டணம் சேர்க்க'
                  : 'Add Payment'}
              </h3>
              <button
                onClick={() => setIsPaymentModalOpen(false)}
                className="text-slate-400 hover:text-slate-700 p-1 rounded-lg"
              >
                <X size={18} />
              </button>
            </div>

            {paymentModalMode === 'full_confirm' && (
              <div className="mb-4 bg-green-50 border border-green-200 text-green-800 rounded-lg p-3 text-xs space-y-1">
                <p className="font-semibold">
                  {isTa
                    ? `மீதமுள்ள ${formatInrCurrency(currentBalanceDue)} தொகையை உறுதிப்படுத்திப் பதிவு செய்யவும்:`
                    : `Remaining balance due: ${formatInrCurrency(currentBalanceDue)}`}
                </p>
                <p>
                  {isTa
                    ? 'பணம் உண்மையில் பெறப்பட்டதை உறுதிசெய்த பிறகே ஆர்டர் "முழுத் தொகையும் செலுத்தப்பட்டது" என மாறும்.'
                    : 'Status changes to Paid only after you confirm receipt of the actual payment.'}
                </p>
              </div>
            )}

            {paymentModalMode === 'partial_status' && (
              <div className="mb-4 bg-orange-50 border border-orange-200 text-orange-800 rounded-lg p-3 text-xs">
                {isTa
                  ? `ஆர்டரின் மொத்தத் தொகை ${formatInrCurrency(total)} ஆகும். பகுதித் தொகையாக மாற்ற முன்பணம் அல்லது தவணைத் தொகையை உள்ளிடவும்.`
                  : `Enter the actual advance or installment received (less than ${formatInrCurrency(total)}) to mark as Partially Paid.`}
              </div>
            )}

            {modalError && (
              <div className="mb-4 bg-red-50 border border-red-200 text-red-700 rounded-lg p-3 text-xs flex items-center gap-2">
                <AlertTriangle size={14} className="flex-shrink-0" />
                <span>{modalError}</span>
              </div>
            )}

            <form onSubmit={handleSavePayment} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  {isTa ? 'கட்டணத் தொகை (₹) *' : 'Payment Amount (₹) *'}
                </label>
                <div className="relative">
                  <IndianRupee size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                  <input
                    type="number"
                    min="0.01"
                    step="0.01"
                    autoFocus
                    value={payAmountInput}
                    onChange={(e) => setPayAmountInput(e.target.value)}
                    placeholder="e.g. 2000"
                    className="w-full pl-8 pr-4 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary/40 font-semibold"
                  />
                </div>
                <p className="text-[11px] text-slate-500 mt-1">
                  {isTa ? 'அதிகபட்ச நிலுவை: ' : 'Remaining balance allowed: '}
                  <strong>
                    {formatInrCurrency(
                      editingPaymentId
                        ? roundCurrency(
                            currentBalanceDue +
                              (payments.find((p) => p.id === editingPaymentId)?.amount || 0)
                          )
                        : currentBalanceDue
                    )}
                  </strong>
                </p>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  {isTa ? 'கட்டணத் தேதி *' : 'Payment Date *'}
                </label>
                <input
                  type="date"
                  value={payDateInput}
                  onChange={(e) => setPayDateInput(e.target.value)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary/40 bg-white"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  {isTa ? 'கட்டண முறை *' : 'Payment Method *'}
                </label>
                <select
                  value={payMethodInput}
                  onChange={(e) => setPayMethodInput(e.target.value as PaymentMethod)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary/40 bg-white"
                >
                  {(payMethodInput && !SUPPORTED_PAYMENT_METHODS.includes(payMethodInput)
                    ? [...SUPPORTED_PAYMENT_METHODS, payMethodInput]
                    : SUPPORTED_PAYMENT_METHODS
                  ).map((method) => (
                    <option key={method} value={method}>
                      {method}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  {isTa ? 'பரிவர்த்தனை எண் / குறிப்பு எண் (விருப்பம்)' : 'Transaction Reference (Optional)'}
                </label>
                <input
                  type="text"
                  value={payRefInput}
                  onChange={(e) => setPayRefInput(e.target.value)}
                  placeholder="e.g. UPI UTR #412398 / Receipt #102"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary/40"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  {isTa ? 'கட்டணக் குறிப்பு (விருப்பம்)' : 'Payment Note (Optional)'}
                </label>
                <input
                  type="text"
                  value={payNoteInput}
                  onChange={(e) => setPayNoteInput(e.target.value)}
                  placeholder="e.g. Advance payment, installment 2"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary/40"
                />
              </div>

              {paymentModalMode === 'full_confirm' && (
                <label className="flex items-start gap-2 p-2.5 rounded-lg bg-slate-50 border border-slate-200 cursor-pointer text-xs text-slate-700">
                  <input
                    type="checkbox"
                    checked={fullPayConfirmed}
                    onChange={(e) => setFullPayConfirmed(e.target.checked)}
                    className="mt-0.5 rounded border-slate-300 text-primary focus:ring-primary"
                  />
                  <span>
                    {isTa
                      ? 'வாடிக்கையாளரிடமிருந்து இந்த முழு மீதத் தொகையும் பெறப்பட்டதை உறுதிப்படுத்துகிறேன்.'
                      : 'I confirm this remaining balance payment has actually been received from the customer.'}
                  </span>
                </label>
              )}

              <div className="flex gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setIsPaymentModalOpen(false)}
                  disabled={isSubmittingPayment}
                  className="flex-1 py-2.5 border border-slate-300 rounded-xl text-sm font-medium text-slate-700 hover:bg-slate-50 transition-colors disabled:opacity-50 cursor-pointer"
                >
                  {isTa ? 'ரத்து செய்' : 'Cancel'}
                </button>
                <button
                  type="submit"
                  disabled={isSubmittingPayment}
                  className="flex-1 py-2.5 bg-primary hover:bg-primary/90 disabled:opacity-60 text-white rounded-xl text-sm font-semibold transition-colors shadow-sm inline-flex items-center justify-center gap-2 cursor-pointer"
                >
                  {isSubmittingPayment ? (
                    <>
                      <Loader2 size={15} className="animate-spin" />
                      <span>{isTa ? 'சேமிக்கிறது…' : 'Saving to Supabase…'}</span>
                    </>
                  ) : (
                    <span>
                      {editingPaymentId
                        ? isTa
                          ? 'கட்டணத்தை புதுப்பிக்க'
                          : 'Update Payment'
                        : paymentModalMode === 'full_confirm'
                        ? isTa
                          ? 'உறுதி செய்து Paid என சேமி'
                          : 'Confirm & Save Payment'
                        : isTa
                        ? 'கட்டணத்தை சேமி'
                        : 'Add Payment'}
                    </span>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ─── DELETE PAYMENT CONFIRMATION MODAL ───────────────────── */}
      {deletingPaymentId && (
        <div className="fixed inset-0 z-[160] flex items-center justify-center p-4">
          <div
            className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm"
            onClick={() => !isDeletingPayment && setDeletingPaymentId(null)}
          />
          <div className="relative bg-white rounded-2xl shadow-2xl w-full max-w-sm p-6 z-10">
            <h3 className="font-semibold text-slate-900 mb-2">Delete Payment</h3>
            <p className="text-sm text-slate-600 mb-5">
              Are you sure you want to delete this payment? This will immediately recalculate the total paid and balance due.
            </p>
            <div className="flex gap-3">
              <button
                type="button"
                onClick={() => setDeletingPaymentId(null)}
                disabled={isDeletingPayment}
                className="flex-1 py-2.5 border border-slate-300 rounded-xl text-sm text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleDeletePayment}
                disabled={isDeletingPayment}
                className="flex-1 py-2.5 bg-red-600 hover:bg-red-700 disabled:opacity-60 text-white rounded-xl text-sm font-medium inline-flex items-center justify-center gap-2 cursor-pointer"
              >
                {isDeletingPayment ? (
                  <>
                    <Loader2 size={15} className="animate-spin" />
                    <span>Deleting…</span>
                  </>
                ) : (
                  <span>Delete Payment</span>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};

// ─── MAIN ORDERS LIST ─────────────────────────────────────────────────
interface AdminOrdersProps {
  onOpenKitchenSheet?: (orderId: string) => void;
}

export const AdminOrders: React.FC<AdminOrdersProps> = ({ onOpenKitchenSheet: _onOpenKitchenSheet }) => {
  const { lang } = useLanguage();
  const isTa = lang === 'ta';

  const [orders, setOrders] = useState<Order[]>([]);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<OrderStatus | ''>('');
  const [sourceFilter, setSourceFilter] = useState<OrderSource | ''>('');
  const [deliveryDateFilter, setDeliveryDateFilter] = useState<string>('');
  const [selectedOrder, setSelectedOrder] = useState<Order | null>(null);
  const [kitchenSheetOrder, setKitchenSheetOrder] = useState<Order | null>(null);

  // Separate explicit workflow modals (Cancel, Archive, Restore, Permanent Delete)
  const [cancelTarget, setCancelTarget] = useState<Order | null>(null);
  const [cancelReasonInput, setCancelReasonInput] = useState('');
  const [markInvoicesCancelledOnCancel, setMarkInvoicesCancelledOnCancel] = useState(false);

  const [archiveTarget, setArchiveTarget] = useState<Order | null>(null);
  const [archiveReasonInput, setArchiveReasonInput] = useState('');

  const [restoreTarget, setRestoreTarget] = useState<Order | null>(null);
  const [restoreNextStatus, setRestoreNextStatus] = useState<OrderStatus>('Pending');

  const [deleteTarget, setDeleteTarget] = useState<Order | null>(null);
  const [deleteSafety, setDeleteSafety] = useState<OrderDeletionSafety | null>(null);
  const [checkingDeleteSafety, setCheckingDeleteSafety] = useState(false);
  const [confirmTestOrderCleanup, setConfirmTestOrderCleanup] = useState(false);

  const [isActionBusy, setIsActionBusy] = useState(false);
  const [modalError, setModalError] = useState('');

  const [showArchivedOrders, setShowArchivedOrders] = useState(false);
  const [expandedMobile, setExpandedMobile] = useState<string | null>(null);
  const [isAddOrderModalOpen, setIsAddOrderModalOpen] = useState(false);
  const [listToast, setListToast] = useState<AdminToastMessage | null>(null);

  const [isLoading, setIsLoading] = useState(false);

  function showListToast(text: string, type: AdminToastTone = 'success') {
    setListToast({ text, type });
    setTimeout(() => setListToast(null), 4000);
  }

  async function loadOrders(runMigration = false) {
    setIsLoading(true);
    try {
      if (runMigration) {
        await orderService.migrateExistingOrdersToSupabase();
      }
      // Fetch authoritatively from Supabase
      const synced = await orderService.syncFromSupabase();
      if (synced && Array.isArray(synced)) {
        setOrders(synced.sort(
          (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
        ));
      } else {
        setOrders(orderService.getAll().sort(
          (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
        ));
      }
    } catch (err) {
      console.warn('loadOrders error:', err);
      setOrders(orderService.getAll().sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      ));
    } finally {
      setIsLoading(false);
    }
  }

  useEffect(() => {
    void loadOrders(true);
    return subscribeAdminDataUpdated(['orders', 'customers', 'invoices', 'payments', 'kitchen'], () => {
      void loadOrders(false);
    });
  }, []);

  const archivedCount = orders.filter((o) => Boolean(o.isArchived)).length;
  const activeOrdersCount = orders.length - archivedCount;

  const filtered = orders.filter((o) => {
    if (showArchivedOrders) {
      if (!o.isArchived) return false;
    } else if (o.isArchived && statusFilter !== 'Cancelled') {
      return false;
    }

    const q = search.toLowerCase();
    const matchSearch =
      !q ||
      o.id.toLowerCase().includes(q) ||
      (o.orderNumber && o.orderNumber.toLowerCase().includes(q)) ||
      o.customerName.toLowerCase().includes(q) ||
      o.mobile.includes(q);

    const matchStatus = !statusFilter || o.status === statusFilter;
    const matchSource = !sourceFilter || (o.orderSource || 'Website') === sourceFilter;
    const matchDate = !deliveryDateFilter || o.orderDate === deliveryDateFilter;

    return matchSearch && matchStatus && matchSource && matchDate;
  });

  async function refreshRelatedAfterOrderMutation() {
    await loadOrders(false);
    await Promise.all([
      customerService.syncFromSupabase().catch(() => {}),
      invoiceService.syncFromSupabase().catch(() => {}),
    ]);
  }

  function openCancelModal(order: Order) {
    setCancelReasonInput(order.cancellationReason || '');
    setMarkInvoicesCancelledOnCancel(false);
    setModalError('');
    setCancelTarget(order);
  }

  function openArchiveModal(order: Order) {
    setArchiveReasonInput(order.cancellationReason || '');
    setModalError('');
    setArchiveTarget(order);
  }

  function openRestoreModal(order: Order) {
    setRestoreNextStatus(order.status === 'Cancelled' ? 'Pending' : order.status);
    setModalError('');
    setRestoreTarget(order);
  }

  async function openDeleteModal(order: Order) {
    setDeleteTarget(order);
    setDeleteSafety(null);
    setModalError('');
    setConfirmTestOrderCleanup(false);
    setCheckingDeleteSafety(true);
    try {
      const safety = await orderService.inspectOrderDeletionSafety(order.id);
      setDeleteSafety(safety);
    } catch (err: any) {
      console.error('[AdminOrders] Failed to inspect order deletion safety:', err);
      const msg =
        err?.message ||
        (isTa
          ? 'ஆர்டரின் நிதி மற்றும் கட்டண நிலைகளை சரிபார்க்க முடியவில்லை.'
          : 'Unable to verify order payment and invoice records from Supabase.');
      setModalError(msg);
      showListToast(msg, 'error');
    } finally {
      setCheckingDeleteSafety(false);
    }
  }

  async function handleConfirmCancelOrder() {
    if (!cancelTarget || isActionBusy) return;
    setIsActionBusy(true);
    setModalError('');
    try {
      const res = await orderService.cancelOrderSafely(
        cancelTarget.id,
        cancelReasonInput,
        markInvoicesCancelledOnCancel
      );
      await refreshRelatedAfterOrderMutation();
      if (selectedOrder?.id === cancelTarget.id) {
        const refreshed = orderService.getById(cancelTarget.id);
        setSelectedOrder(refreshed || null);
      }
      setCancelTarget(null);
      showListToast(
        isTa
          ? `ஆர்டர் ${res.orderNumber} ரத்து செய்யப்பட்டது (கட்டண வரலாறு பாதுகாக்கப்பட்டது).`
          : `Order ${res.orderNumber} cancelled. All payment records remain preserved.`,
        'success'
      );
    } catch (err: any) {
      const msg = err?.message || 'Failed to cancel order in Supabase.';
      setModalError(msg);
      showListToast(msg, 'error');
    } finally {
      setIsActionBusy(false);
    }
  }

  async function handleConfirmArchiveOrder() {
    if (!archiveTarget || isActionBusy) return;
    setIsActionBusy(true);
    setModalError('');
    try {
      const res = await orderService.archiveOrderSafely(archiveTarget.id, archiveReasonInput);
      await refreshRelatedAfterOrderMutation();
      if (selectedOrder?.id === archiveTarget.id) setSelectedOrder(null);
      setArchiveTarget(null);
      showListToast(
        isTa
          ? `ஆர்டர் ${res.orderNumber} காப்பகத்திற்கு மாற்றப்பட்டது.`
          : `Order ${res.orderNumber} archived (financial & customer records preserved).`,
        'success'
      );
    } catch (err: any) {
      const msg = err?.message || 'Failed to archive order in Supabase.';
      setModalError(msg);
      showListToast(msg, 'error');
    } finally {
      setIsActionBusy(false);
    }
  }

  async function handleConfirmRestoreOrder() {
    if (!restoreTarget || isActionBusy) return;
    setIsActionBusy(true);
    setModalError('');
    try {
      const res = await orderService.restoreOrderSafely(restoreTarget.id, restoreNextStatus);
      await refreshRelatedAfterOrderMutation();
      if (selectedOrder?.id === restoreTarget.id) {
        const refreshed = orderService.getById(restoreTarget.id);
        setSelectedOrder(refreshed || null);
      }
      if (orderService.getAll().filter((o) => Boolean(o.isArchived)).length === 0) {
        setShowArchivedOrders(false);
      }
      setRestoreTarget(null);
      showListToast(
        isTa
          ? `ஆர்டர் ${res.orderNumber} செயலில் உள்ள ஆர்டர்களுக்கு மீட்டெடுக்கப்பட்டது.`
          : `Order ${res.orderNumber} restored to active orders.`,
        'success'
      );
    } catch (err: any) {
      const msg = err?.message || 'Failed to restore order in Supabase.';
      setModalError(msg);
      showListToast(msg, 'error');
    } finally {
      setIsActionBusy(false);
    }
  }

  async function handleConfirmPermanentDelete() {
    if (!deleteTarget || isActionBusy || checkingDeleteSafety || !deleteSafety) return;
    if (!deleteSafety.canHardDelete && !confirmTestOrderCleanup) {
      const warnMsg = isTa
        ? 'கட்டணங்கள் அல்லது செயலில் உள்ள ரசீதுகள் இருப்பதால் நேரடியாக நீக்க முடியாது. சோதனை நீக்கத்தை உறுதிப்படுத்தவும் அல்லது Cancel/Archive பயன்படுத்தவும்.'
        : 'Related financial records prevent direct deletion. Check the test-cleanup confirmation box or use Cancel / Archive instead.';
      setModalError(warnMsg);
      showListToast(warnMsg, 'warning');
      return;
    }

    setIsActionBusy(true);
    setModalError('');
    try {
      const res = await orderService.deleteOrderSafely(deleteTarget.id, {
        confirmTestCleanup: confirmTestOrderCleanup,
      });
      await refreshRelatedAfterOrderMutation();
      if (selectedOrder?.id === deleteTarget.id) setSelectedOrder(null);
      setDeleteTarget(null);
      setDeleteSafety(null);
      setConfirmTestOrderCleanup(false);
      showListToast(
        isTa
          ? `ஆர்டர் ${res.orderNumber} நிரந்தரமாக நீக்கப்பட்டது.`
          : 'Order deleted successfully.',
        'success'
      );
    } catch (err: any) {
      console.error('[AdminOrders] Permanent order deletion error:', err);
      const msg =
        err?.message ||
        (isTa
          ? 'ஆர்டரை நீக்க முடியவில்லை. தயவுசெய்து மீண்டும் முயற்சிக்கவும்.'
          : 'Failed to permanently delete order in Supabase. Please check permissions and retry.');
      setModalError(msg);
      showListToast(
        msg,
        msg.includes('FINANCIAL_RECORDS_EXIST') || msg.includes('PROTECTED') ? 'warning' : 'error'
      );
    } finally {
      setIsActionBusy(false);
    }
  }

  return (
    <div className="p-4 md:p-6 space-y-6">
      <AdminToast toast={listToast} onDismiss={() => setListToast(null)} />
      {/* Header with Prominent Add New Order Button */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold text-slate-900">
            {isTa ? 'ஆர்டர்கள் மேலாண்மை' : 'Orders'}
          </h2>
          <div className="flex flex-wrap items-center gap-2 mt-0.5">
            <p className="text-sm text-slate-500">
              {activeOrdersCount} {isTa ? 'செயலில் உள்ள ஆர்டர்கள்' : 'order(s)'}
            </p>
            {(archivedCount > 0 || showArchivedOrders) && (
              <button
                type="button"
                onClick={() => setShowArchivedOrders((prev) => !prev)}
                className={`text-xs font-semibold px-2.5 py-0.5 rounded-full border transition-colors cursor-pointer ${
                  showArchivedOrders
                    ? 'bg-slate-800 text-white border-slate-800'
                    : 'bg-slate-100 text-slate-600 border-slate-200 hover:bg-slate-200'
                }`}
              >
                {showArchivedOrders
                  ? isTa
                    ? `காப்பக ஆர்டர்களை மறை (${archivedCount})`
                    : `Hide Archived (${archivedCount})`
                  : isTa
                  ? `காப்பக ஆர்டர்களைக் காட்டு (${archivedCount})`
                  : `Show Archived (${archivedCount})`}
              </button>
            )}
          </div>
        </div>

        <button
          onClick={() => setIsAddOrderModalOpen(true)}
          className="inline-flex items-center justify-center gap-2 px-5 py-2.5 bg-primary hover:bg-primary/90 text-white font-semibold text-sm rounded-xl shadow-sm hover:shadow transition-all cursor-pointer"
        >
          <Plus size={18} />
          <span>{isTa ? 'புதிய ஆர்டர் சேர்க்க' : 'Add New Order'}</span>
        </button>
      </div>

      {/* Search & Multifaceted Filters (Requirement 1.12) */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="relative">
          <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={isTa ? 'பெயர், எண், ஆர்டர் ID தேடவும்…' : 'Search by name, mobile, order ID…'}
            className="w-full pl-9 pr-4 py-2.5 bg-white border border-slate-300 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-primary/40"
          />
        </div>

        {/* Order Source Filter */}
        <select
          value={sourceFilter}
          onChange={(e) => setSourceFilter(e.target.value as any)}
          className="px-3 py-2.5 border border-slate-300 rounded-xl text-sm bg-white focus:outline-none focus:ring-2 focus:ring-primary/40 font-medium"
        >
          <option value="">{isTa ? 'அனைத்து மூலங்கள் (Sources)' : 'All Order Sources'}</option>
          {ORDER_SOURCES.map((src) => (
            <option key={src} value={src}>{src}</option>
          ))}
        </select>

        {/* Order Status Filter */}
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value as OrderStatus | '')}
          className="px-3 py-2.5 border border-slate-300 rounded-xl text-sm bg-white focus:outline-none focus:ring-2 focus:ring-primary/40 font-medium"
        >
          <option value="">{isTa ? 'அனைத்து நிலைகள்' : 'All Statuses'}</option>
          {ORDER_STATUSES.map((s) => (
            <option key={s} value={s}>{s}</option>
          ))}
        </select>

        {/* Delivery Date Filter */}
        <div className="relative">
          <input
            type="date"
            value={deliveryDateFilter}
            onChange={(e) => setDeliveryDateFilter(e.target.value)}
            className="w-full px-3 py-2.5 border border-slate-300 rounded-xl text-sm bg-white focus:outline-none focus:ring-2 focus:ring-primary/40 text-slate-700"
            title="Filter by delivery date"
          />
          {deliveryDateFilter && (
            <button
              onClick={() => setDeliveryDateFilter('')}
              className="absolute right-8 top-1/2 -translate-y-1/2 text-xs text-slate-400 hover:text-slate-700"
            >
              Clear
            </button>
          )}
        </div>
      </div>

      {isLoading ? (
        <div className="bg-white rounded-2xl border border-slate-100 py-16 text-center text-slate-500">
          <Loader2 size={36} className="mx-auto mb-3 text-primary animate-spin" />
          <p className="text-sm font-semibold text-slate-700">
            {isTa ? 'ஆர்டர்கள் ஏற்றப்படுகின்றன...' : 'Loading orders from Supabase...'}
          </p>
        </div>
      ) : filtered.length === 0 ? (
        <div className="bg-white rounded-2xl border border-slate-100 py-16 text-center text-slate-400">
          <FileText size={44} className="mx-auto mb-3 text-slate-200" />
          <p className="text-base font-semibold text-slate-600">
            {orders.length === 0
              ? isTa ? 'ஆர்டர்கள் எதுவும் இல்லை' : 'No orders yet.'
              : isTa ? 'பொருத்தமான ஆர்டர்கள் எதுவும் இல்லை' : 'No orders match your search filters.'}
          </p>
          <p className="text-xs text-slate-400 mt-1">
            {orders.length === 0 ? 'Click "Add New Order" to create a phone order.' : 'Try adjusting the search criteria.'}
          </p>
        </div>
      ) : (
        <>
          {/* Desktop Table */}
          <div className="hidden md:block bg-white rounded-2xl shadow-sm border border-slate-100 overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-slate-50 border-b border-slate-100 text-xs text-slate-600 uppercase font-semibold">
                  <tr>
                    <th className="px-5 py-3.5 text-left">Order ID</th>
                    <th className="px-5 py-3.5 text-left">Customer</th>
                    <th className="px-5 py-3.5 text-left">Source</th>
                    <th className="px-5 py-3.5 text-left">Delivery Date</th>
                    <th className="px-5 py-3.5 text-left">Items & Quantities</th>
                    <th className="px-5 py-3.5 text-left">Payment</th>
                    <th className="px-5 py-3.5 text-left">Status</th>
                    <th className="px-5 py-3.5 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filtered.map((order) => {
                    const paid = getOrderTotalPaid(order);
                    const balance = getOrderBalanceDue(order);
                    const pStatus = getOrderPaymentStatus(order);
                    const src = order.orderSource || 'Website';
                    const srcStyle = sourceBadgeStyles[src] || sourceBadgeStyles['Other'];

                    return (
                      <tr key={order.id} className="hover:bg-slate-50/80 transition-colors">
                        <td className="px-5 py-3.5 font-mono text-primary font-bold text-xs">{order.orderNumber || order.id}</td>
                        <td className="px-5 py-3.5">
                          <p className="font-bold text-slate-900">{order.customerName}</p>
                          <p className="text-xs text-slate-500">{order.mobile}</p>
                        </td>
                        <td className="px-5 py-3.5">
                          <span
                            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold border ${srcStyle.bg} ${srcStyle.text} ${srcStyle.border}`}
                          >
                            {getSourceIcon(src)}
                            <span>{src}</span>
                          </span>
                        </td>
                        <td className="px-5 py-3.5 text-slate-700 text-xs font-medium">
                          {formatDate(order.orderDate)}
                          {order.deliveryTime && (
                            <span className="block text-slate-400 font-normal">{order.deliveryTime}</span>
                          )}
                        </td>
                        <td className="px-5 py-3.5 text-slate-700">
                          <span className="font-semibold text-slate-900">{order.items.length} dish(es)</span>
                          {order.foodQuantities && order.foodQuantities.length > 0 && (
                            <div className="text-[11px] text-slate-500 mt-0.5 max-w-[200px] truncate">
                              {order.foodQuantities.slice(0, 2).map((fq) => `${fq.dishName} (${fq.quantity} ${fq.unit})`).join(', ')}
                              {order.foodQuantities.length > 2 && ` +${order.foodQuantities.length - 2} more`}
                            </div>
                          )}
                        </td>
                        <td className="px-5 py-3.5">
                          <p className="font-bold text-slate-900">
                            ₹{paid.toLocaleString('en-IN')}{' '}
                            <span className="font-normal text-slate-400">/ ₹{order.totalAmount.toLocaleString('en-IN')}</span>
                          </p>
                          <div className="flex items-center gap-1.5 mt-0.5 text-xs">
                            <span className="text-slate-500">Bal: {formatInrCurrency(balance)}</span>
                            <span
                              className={`inline-flex px-1.5 py-0.2 rounded-full text-[10px] font-semibold ${PAYMENT_STATUS_BADGE_CLASSES[pStatus]}`}
                            >
                              {getPaymentStatusLabel(pStatus, lang)}
                            </span>
                          </div>
                        </td>
                        <td className="px-5 py-3.5">
                          <div className="flex flex-wrap items-center gap-1">
                            <span className={`inline-flex px-2.5 py-1 rounded-full text-xs font-semibold ${statusColor[order.status]}`}>
                              {order.status}
                            </span>
                            {order.isArchived && (
                              <span className="inline-flex px-2 py-0.5 rounded-full text-[10px] font-semibold bg-slate-200 text-slate-700">
                                {isTa ? 'காப்பகம்' : 'Archived'}
                              </span>
                            )}
                          </div>
                          {(() => {
                            const kStatus = kitchenSheetService.getByOrderId(order.id)?.status || order.kitchenSheetStatus;
                            if (!kStatus) return null;
                            const kStyle =
                              kStatus === 'Completed'
                                ? 'bg-green-50 text-green-700 border-green-200'
                                : kStatus === 'Ready'
                                ? 'bg-blue-50 text-blue-700 border-blue-200'
                                : kStatus === 'In Preparation'
                                ? 'bg-amber-50 text-amber-700 border-amber-200'
                                : 'bg-slate-50 text-slate-600 border-slate-200';
                            return (
                              <span
                                className={`block text-[10px] font-bold px-1.5 py-0.5 rounded border ${kStyle} mt-1 w-max`}
                                title="Kitchen Prep Status"
                              >
                                🍳 {kStatus}
                              </span>
                            );
                          })()}
                        </td>
                        <td className="px-5 py-3.5 text-right">
                          <div className="flex items-center justify-end gap-1">
                            {!order.isArchived && (
                              <button
                                onClick={() => setKitchenSheetOrder(order)}
                                className="px-2.5 py-1 text-xs font-bold text-amber-800 bg-amber-50 hover:bg-amber-100 border border-amber-200/80 rounded-lg transition-colors cursor-pointer flex items-center gap-1"
                                title="Generate / View Kitchen Order Sheet"
                              >
                                <ChefHat size={14} />
                                <span className="hidden xl:inline">Kitchen Sheet</span>
                              </button>
                            )}
                            <button
                              onClick={() => setSelectedOrder(order)}
                              className="p-1.5 text-slate-500 hover:text-primary hover:bg-blue-50 rounded-lg transition-colors cursor-pointer"
                              title={isTa ? 'விவரங்கள்' : 'View Details'}
                            >
                              <Eye size={16} />
                            </button>
                            {!order.isArchived && order.status !== 'Cancelled' && (
                              <button
                                onClick={() => openCancelModal(order)}
                                className="p-1.5 text-amber-600 hover:text-amber-800 hover:bg-amber-50 rounded-lg transition-colors cursor-pointer"
                                title={isTa ? 'ஆர்டரை ரத்து செய்' : 'Cancel Order'}
                              >
                                <Ban size={15} />
                              </button>
                            )}
                            {order.isArchived ? (
                              <button
                                onClick={() => openRestoreModal(order)}
                                className="px-2 py-1 text-xs font-semibold text-emerald-700 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 rounded-lg transition-colors cursor-pointer inline-flex items-center gap-1"
                                title={isTa ? 'ஆர்டரை மீட்டெடு' : 'Restore Order'}
                              >
                                <RotateCcw size={13} />
                                <span>{isTa ? 'மீட்டெடு' : 'Restore'}</span>
                              </button>
                            ) : (
                              <button
                                onClick={() => openArchiveModal(order)}
                                className="p-1.5 text-slate-500 hover:text-slate-800 hover:bg-slate-100 rounded-lg transition-colors cursor-pointer"
                                title={isTa ? 'காப்பகப்படுத்து' : 'Archive Order'}
                              >
                                <Archive size={15} />
                              </button>
                            )}
                            <button
                              onClick={() => openDeleteModal(order)}
                              className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors cursor-pointer"
                              title={isTa ? 'ஆர்டரை நீக்கவும்' : 'Delete Order'}
                            >
                              <Trash2 size={16} />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* Mobile Cards */}
          <div className="md:hidden space-y-3">
            {filtered.map((order) => {
              const paid = getOrderTotalPaid(order);
              const balance = getOrderBalanceDue(order);
              const pStatus = getOrderPaymentStatus(order);
              const src = order.orderSource || 'Website';
              const srcStyle = sourceBadgeStyles[src] || sourceBadgeStyles['Other'];

              return (
                <div key={order.id} className="bg-white rounded-2xl shadow-sm border border-slate-100 overflow-hidden">
                  <div
                    className="flex items-center justify-between px-4 py-3.5 cursor-pointer"
                    onClick={() => setExpandedMobile(expandedMobile === order.id ? null : order.id)}
                  >
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-xs font-bold text-primary">{order.orderNumber || order.id}</span>
                        <span
                          className={`inline-flex items-center gap-1 text-[11px] font-semibold px-2 py-0.5 rounded-full border ${srcStyle.bg} ${srcStyle.text} ${srcStyle.border}`}
                        >
                          {getSourceIcon(src)}
                          {src}
                        </span>
                      </div>
                      <p className="text-sm font-bold text-slate-900 mt-1">{order.customerName}</p>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <span className={`inline-flex px-2 py-0.5 rounded-full text-xs font-medium ${statusColor[order.status]}`}>
                        {order.status}
                      </span>
                      {order.isArchived && (
                        <span className="inline-flex px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-slate-200 text-slate-700">
                          {isTa ? 'காப்பகம்' : 'Archived'}
                        </span>
                      )}
                      {expandedMobile === order.id ? <ChevronUp size={16} className="text-slate-400" /> : <ChevronDown size={16} className="text-slate-400" />}
                    </div>
                  </div>
                  {expandedMobile === order.id && (
                    <div className="px-4 pb-4 pt-0 space-y-2 border-t border-slate-100">
                      <div className="text-xs sm:text-sm text-slate-600 space-y-1.5 pt-2">
                        <p><span className="font-semibold text-slate-700">Mobile:</span> {order.mobile}</p>
                        <p><span className="font-semibold text-slate-700">Delivery Date:</span> {formatDate(order.orderDate)}</p>
                        <p>
                          <span className="font-semibold text-slate-700">Items:</span> {order.items.length} dish(es)
                          {order.foodQuantities && order.foodQuantities.length > 0 && (
                            <span className="text-slate-500 text-xs ml-1">
                              (+ {order.foodQuantities.length} custom unit items)
                            </span>
                          )}
                        </p>
                        <p>
                          <span className="font-semibold text-slate-700">Payment:</span>{' '}
                          <strong className="text-slate-900">{formatInrCurrency(paid)}</strong> /{' '}
                          {formatInrCurrency(order.totalAmount)}{' '}
                          <span
                            className={`inline-flex px-1.5 py-0.2 rounded-full text-[10px] font-semibold ${PAYMENT_STATUS_BADGE_CLASSES[pStatus]}`}
                          >
                            {getPaymentStatusLabel(pStatus, lang)}
                          </span>
                        </p>
                        <p>
                          <span className="font-semibold text-slate-700">Balance Due:</span>{' '}
                          <strong className="text-slate-900">₹{balance.toLocaleString('en-IN')}</strong>
                        </p>
                      </div>
                      <div className="flex flex-wrap gap-2 pt-2">
                        {!order.isArchived && (
                          <button
                            onClick={() => setKitchenSheetOrder(order)}
                            className="flex-1 flex items-center justify-center gap-1.5 bg-amber-50 text-amber-800 border border-amber-200/80 py-2 rounded-xl text-xs font-bold cursor-pointer"
                          >
                            <ChefHat size={14} /> Kitchen Sheet
                          </button>
                        )}
                        <button
                          onClick={() => setSelectedOrder(order)}
                          className="flex-1 flex items-center justify-center gap-1.5 bg-blue-50 text-primary py-2 rounded-xl text-xs font-semibold cursor-pointer"
                        >
                          <Eye size={14} /> Details
                        </button>
                        {order.isArchived ? (
                          <button
                            onClick={() => openRestoreModal(order)}
                            className="flex-1 flex items-center justify-center gap-1.5 bg-emerald-50 text-emerald-700 border border-emerald-200 py-2 rounded-xl text-xs font-semibold cursor-pointer"
                          >
                            <RotateCcw size={14} /> Restore
                          </button>
                        ) : (
                          <>
                            {order.status !== 'Cancelled' && (
                              <button
                                onClick={() => openCancelModal(order)}
                                className="p-2 bg-amber-50 text-amber-700 rounded-xl text-xs font-semibold cursor-pointer"
                                title={isTa ? 'ரத்து செய்' : 'Cancel Order'}
                              >
                                <Ban size={14} />
                              </button>
                            )}
                            <button
                              onClick={() => openArchiveModal(order)}
                              className="p-2 bg-slate-100 text-slate-700 rounded-xl text-xs font-semibold cursor-pointer"
                              title={isTa ? 'காப்பகப்படுத்து' : 'Archive Order'}
                            >
                              <Archive size={14} />
                            </button>
                          </>
                        )}
                        <button
                          onClick={() => openDeleteModal(order)}
                          className="p-2 bg-red-50 text-red-600 rounded-xl text-xs font-semibold cursor-pointer"
                          title={isTa ? 'ஆர்டரை நீக்கவும்' : 'Delete Order'}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}

      {/* Manual Order Creation Modal */}
      {isAddOrderModalOpen && (
        <AdminAddOrderModal
          isOpen={isAddOrderModalOpen}
          onClose={() => setIsAddOrderModalOpen(false)}
          onOrderSaved={(newOrder, openDetail) => {
            // Immediately show the newly saved order and clear conflicting filters
            setSearch('');
            setStatusFilter('');
            setSourceFilter('');
            setDeliveryDateFilter('');
            setOrders((prev) => [
              newOrder,
              ...prev.filter((o) => o.id !== newOrder.id),
            ]);
            showListToast(
              isTa
                ? `ஆர்டர் ${newOrder.orderNumber || newOrder.id} வெற்றிகரமாகச் சேமிக்கப்பட்டது!`
                : `Order ${newOrder.orderNumber || newOrder.id} saved & linked to customer successfully!`
            );
            loadOrders(false);
            customerService.syncFromSupabase().catch(() => {});
            if (openDetail) {
              setSelectedOrder(newOrder);
            }
          }}
        />
      )}

      {/* Order Detail Modal */}
      {selectedOrder && (
        <OrderDetail
          key={selectedOrder.id}
          order={selectedOrder}
          onClose={() => setSelectedOrder(null)}
          onOpenKitchenSheet={(ord) => setKitchenSheetOrder(ord)}
          onRequestAction={(action, ord) => {
            if (action === 'cancel') openCancelModal(ord);
            else if (action === 'archive') openArchiveModal(ord);
            else if (action === 'restore') openRestoreModal(ord);
            else if (action === 'delete') void openDeleteModal(ord);
          }}
          onUpdated={() => {
            loadOrders();
            const updated = orderService.getById(selectedOrder.id);
            if (updated) setSelectedOrder(updated);
          }}
        />
      )}

      {/* Kitchen Order Sheet Modal */}
      {kitchenSheetOrder && (
        <KitchenOrderSheetModal
          order={kitchenSheetOrder}
          isOpen={!!kitchenSheetOrder}
          onClose={() => setKitchenSheetOrder(null)}
          onSaved={() => {
            loadOrders();
            if (selectedOrder && selectedOrder.id === kitchenSheetOrder.id) {
              const updated = orderService.getById(kitchenSheetOrder.id);
              if (updated) setSelectedOrder(updated);
            }
          }}
        />
      )}

      {/* Cancel Order Confirm Modal (Does NOT archive or erase payments) */}
      {cancelTarget && (
        <div className="fixed inset-0 z-[115] flex items-center justify-center p-4" role="dialog" aria-modal="true">
          <div className="fixed inset-0 bg-slate-900/50 backdrop-blur-sm" onClick={() => !isActionBusy && setCancelTarget(null)} />
          <div className="relative bg-white rounded-2xl shadow-2xl w-full max-w-md p-6 z-10 space-y-4">
            <div className="flex items-start gap-3">
              <div className="p-2.5 rounded-xl bg-amber-100 text-amber-700 shrink-0"><Ban size={20} /></div>
              <div>
                <h3 className="font-bold text-slate-900 text-base">
                  {isTa ? 'ஆர்டரை ரத்து செய்யவா?' : 'Cancel Order'}
                </h3>
                <p className="text-xs font-mono font-semibold text-slate-500">
                  {cancelTarget.orderNumber || cancelTarget.id} · {cancelTarget.customerName}
                </p>
              </div>
            </div>
            <p className="text-sm text-slate-600">
              {isTa
                ? 'இது ஆர்டரின் நிலையை ரத்து செய்யப்பட்டது (Cancelled) என மாற்றும். கட்டணப் பதிவுகள், விலைப்பட்டியல்கள் மற்றும் வாடிக்கையாளர் விவரங்கள் பாதுகாக்கப்படும்; சமையல் பட்டியலில் இருந்து நீக்கப்படும்.'
                : 'This marks the order status as Cancelled and removes it from active sales balances and Kitchen Sheets. Payment history, invoices, and the customer profile will be preserved.'}
            </p>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                {isTa ? 'ரத்து செய்வதற்கான காரணம் (விருப்பம்)' : 'Cancellation reason (optional)'}
              </label>
              <input
                type="text"
                value={cancelReasonInput}
                disabled={isActionBusy}
                onChange={(e) => setCancelReasonInput(e.target.value)}
                placeholder={isTa ? 'எ.கா. நிகழ்ச்சி ரத்து செய்யப்பட்டது' : 'e.g. Customer cancelled event'}
                className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs"
              />
            </div>
            {cancelTarget.invoiceGenerated && (
              <label className="flex items-start gap-2 text-xs text-slate-700 cursor-pointer bg-slate-50 p-2.5 rounded-xl border border-slate-200">
                <input
                  type="checkbox"
                  checked={markInvoicesCancelledOnCancel}
                  disabled={isActionBusy}
                  onChange={(e) => setMarkInvoicesCancelledOnCancel(e.target.checked)}
                  className="mt-0.5 rounded"
                />
                <span>
                  {isTa
                    ? 'தொடர்புடைய செயலில் உள்ள ரசீதை ரத்து செய்யப்பட்டது எனக் குறிக்கவும் (பணம் செலுத்திய வரலாறு பாதுகாக்கப்படும்)'
                    : 'Also mark linked active invoice(s) as Cancelled (payment history stays preserved)'}
                </span>
              </label>
            )}
            {modalError && <div role="alert" className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-800">{modalError}</div>}
            <div className="flex gap-3">
              <button type="button" disabled={isActionBusy} onClick={() => setCancelTarget(null)} className="flex-1 py-2.5 border border-slate-300 rounded-xl text-sm text-slate-700">
                {isTa ? 'மூடு' : 'Back'}
              </button>
              <button
                type="button"
                disabled={isActionBusy}
                onClick={handleConfirmCancelOrder}
                className="flex-1 py-2.5 bg-amber-600 hover:bg-amber-700 text-white rounded-xl text-sm font-semibold inline-flex items-center justify-center gap-2 cursor-pointer"
              >
                {isActionBusy && <Loader2 size={14} className="animate-spin" />}
                {isActionBusy ? (isTa ? 'ரத்து செய்கிறது...' : 'Cancelling...') : (isTa ? 'ரத்து செய்' : 'Cancel Order')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Archive Order Confirm Modal */}
      {archiveTarget && (
        <div className="fixed inset-0 z-[115] flex items-center justify-center p-4" role="dialog" aria-modal="true">
          <div className="fixed inset-0 bg-slate-900/50 backdrop-blur-sm" onClick={() => !isActionBusy && setArchiveTarget(null)} />
          <div className="relative bg-white rounded-2xl shadow-2xl w-full max-w-md p-6 z-10 space-y-4">
            <div className="flex items-start gap-3">
              <div className="p-2.5 rounded-xl bg-slate-100 text-slate-700 shrink-0"><Archive size={20} /></div>
              <div>
                <h3 className="font-bold text-slate-900 text-base">
                  {isTa ? 'ஆர்டரை காப்பகப்படுத்தவா?' : 'Archive Order'}
                </h3>
                <p className="text-xs font-mono font-semibold text-slate-500">
                  {archiveTarget.orderNumber || archiveTarget.id} · {archiveTarget.customerName}
                </p>
              </div>
            </div>
            <p className="text-sm text-slate-600">
              {isTa
                ? 'இது செயலில் உள்ள பட்டியலில் இருந்து ஆர்டரை காப்பகத்திற்கு நகர்த்தும். அனைத்து கட்டணங்கள், ரசீதுகள் மற்றும் ஆர்டர் நிலை அப்படியே பாதுகாக்கப்படும்; எப்போது வேண்டுமானாலும் மீட்டெடுக்கலாம்.'
                : 'Moves this order out of the main active list into Show Archived. All payments, invoices, order status, and customer history remain preserved and can be restored anytime.'}
            </p>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                {isTa ? 'குறிப்பு (விருப்பம்)' : 'Archive note (optional)'}
              </label>
              <input
                type="text"
                value={archiveReasonInput}
                disabled={isActionBusy}
                onChange={(e) => setArchiveReasonInput(e.target.value)}
                placeholder="e.g. Old completed event / Closed record"
                className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs"
              />
            </div>
            {modalError && <div role="alert" className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-800">{modalError}</div>}
            <div className="flex gap-3">
              <button type="button" disabled={isActionBusy} onClick={() => setArchiveTarget(null)} className="flex-1 py-2.5 border border-slate-300 rounded-xl text-sm text-slate-700">
                {isTa ? 'ரத்து' : 'Cancel'}
              </button>
              <button
                type="button"
                disabled={isActionBusy}
                onClick={handleConfirmArchiveOrder}
                className="flex-1 py-2.5 bg-slate-800 hover:bg-slate-900 text-white rounded-xl text-sm font-semibold inline-flex items-center justify-center gap-2 cursor-pointer"
              >
                {isActionBusy && <Loader2 size={14} className="animate-spin" />}
                {isActionBusy ? (isTa ? 'காப்பகப்படுத்துகிறது...' : 'Archiving...') : (isTa ? 'காப்பகப்படுத்து' : 'Archive Order')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Restore Archived Order Modal */}
      {restoreTarget && (
        <div className="fixed inset-0 z-[115] flex items-center justify-center p-4" role="dialog" aria-modal="true">
          <div className="fixed inset-0 bg-slate-900/50 backdrop-blur-sm" onClick={() => !isActionBusy && setRestoreTarget(null)} />
          <div className="relative bg-white rounded-2xl shadow-2xl w-full max-w-md p-6 z-10 space-y-4">
            <div className="flex items-start gap-3">
              <div className="p-2.5 rounded-xl bg-emerald-100 text-emerald-700 shrink-0"><RotateCcw size={20} /></div>
              <div>
                <h3 className="font-bold text-slate-900 text-base">
                  {isTa ? 'ஆர்டரை மீட்டெடுக்கவா?' : 'Restore Order from Archive'}
                </h3>
                <p className="text-xs font-mono font-semibold text-slate-500">
                  {restoreTarget.orderNumber || restoreTarget.id} · {restoreTarget.customerName}
                </p>
              </div>
            </div>
            <p className="text-sm text-slate-600">
              {isTa
                ? 'இந்த ஆர்டர் மீண்டும் செயலில் உள்ள ஆர்டர்கள் மற்றும் சமையல் தாள் பட்டியலில் காட்டப்படும்.'
                : 'Restores this order to active Orders and Kitchen Sheets while preserving all items and payments.'}
            </p>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                {isTa ? 'மீட்டெடுத்த பின் ஆர்டர் நிலை' : 'Status after restore'}
              </label>
              <select
                value={restoreNextStatus}
                disabled={isActionBusy}
                onChange={(e) => setRestoreNextStatus(e.target.value as OrderStatus)}
                className="w-full px-3 py-2 border border-slate-300 rounded-xl text-sm bg-white"
              >
                {ORDER_STATUSES.filter((s) => s !== 'Cancelled').map((s) => (
                  <option key={s} value={s}>{s}</option>
                ))}
              </select>
            </div>
            {modalError && <div role="alert" className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-800">{modalError}</div>}
            <div className="flex gap-3">
              <button type="button" disabled={isActionBusy} onClick={() => setRestoreTarget(null)} className="flex-1 py-2.5 border border-slate-300 rounded-xl text-sm text-slate-700">
                {isTa ? 'ரத்து' : 'Cancel'}
              </button>
              <button
                type="button"
                disabled={isActionBusy}
                onClick={handleConfirmRestoreOrder}
                className="flex-1 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-sm font-semibold inline-flex items-center justify-center gap-2 cursor-pointer"
              >
                {isActionBusy && <Loader2 size={14} className="animate-spin" />}
                {isActionBusy ? (isTa ? 'மீட்டெடுக்கிறது...' : 'Restoring...') : (isTa ? 'மீட்டெடு' : 'Restore Order')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Permanent Delete Order Confirm Modal (NEVER silently converts to Archive) */}
      {deleteTarget && (
        <div
          className="fixed inset-0 z-[120] flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-order-modal-title"
        >
          <div
            className="absolute inset-0 bg-slate-900/50 backdrop-blur-sm"
            onClick={() => {
              if (!isActionBusy) {
                setDeleteTarget(null);
                setDeleteSafety(null);
                setModalError('');
              }
            }}
          />
          <div className="relative bg-white rounded-2xl shadow-2xl w-full max-w-md p-6 z-10">
            <div className="flex items-start gap-3 mb-3">
              <div
                className={`p-2.5 rounded-xl shrink-0 ${
                  deleteSafety && !deleteSafety.canHardDelete
                    ? 'bg-amber-100 text-amber-700'
                    : 'bg-red-100 text-red-600'
                }`}
              >
                <AlertTriangle size={20} />
              </div>
              <div className="min-w-0 flex-1">
                <h3
                  id="delete-order-modal-title"
                  className="font-bold text-slate-900 text-base leading-snug"
                >
                  {isTa ? 'ஆர்டரை நிரந்தரமாக நீக்கவும்' : 'Permanently Delete Order'}
                </h3>
                <p className="text-xs text-slate-500 mt-0.5 font-mono font-semibold">
                  {deleteTarget.orderNumber || deleteTarget.id}
                </p>
              </div>
            </div>

            {checkingDeleteSafety ? (
              <div className="py-5 flex items-center justify-center gap-2.5 text-sm text-slate-600">
                <Loader2 size={18} className="animate-spin text-primary" />
                <span>
                  {isTa
                    ? 'ஆர்டர், கட்டணம் மற்றும் விலைப்பட்டியல் விவரங்கள் சரிபார்க்கப்படுகின்றன...'
                    : 'Inspecting items, payments & invoice records...'}
                </span>
              </div>
            ) : modalError && !deleteSafety ? (
              <div className="space-y-4">
                <div
                  role="alert"
                  className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs sm:text-sm text-red-800"
                >
                  {modalError}
                </div>
                <div className="flex gap-3">
                  <button
                    type="button"
                    onClick={() => {
                      setDeleteTarget(null);
                      setModalError('');
                    }}
                    className="flex-1 py-2.5 border border-slate-300 rounded-xl text-sm text-slate-700 hover:bg-slate-50 cursor-pointer"
                  >
                    {isTa ? 'மூடு' : 'Cancel'}
                  </button>
                  <button
                    type="button"
                    onClick={() => openDeleteModal(deleteTarget)}
                    className="flex-1 py-2.5 bg-slate-800 hover:bg-slate-900 text-white rounded-xl text-sm font-medium cursor-pointer"
                  >
                    {isTa ? 'மீண்டும் முயற்சி' : 'Retry'}
                  </button>
                </div>
              </div>
            ) : (
              <>
                <div className="text-sm text-slate-600 space-y-2.5 mb-4">
                  <p>
                    {isTa ? (
                      <>
                        ஆர்டர் <strong className="text-slate-900 font-mono">{deleteSafety?.orderNumber}</strong>
                      </>
                    ) : (
                      <>
                        Order <strong className="text-slate-900 font-mono">{deleteSafety?.orderNumber}</strong>
                      </>
                    )}{' '}
                    — <strong>{deleteTarget.customerName}</strong>
                  </p>

                  {/* Dependency summary pills */}
                  {deleteSafety && (
                    <div className="grid grid-cols-3 gap-2 text-center bg-slate-50 p-2.5 rounded-xl border border-slate-200 text-xs">
                      <div>
                        <span className="block text-[10px] text-slate-500">Items</span>
                        <strong className="text-slate-900">{deleteSafety.itemsCount}</strong>
                      </div>
                      <div>
                        <span className="block text-[10px] text-slate-500">Payments</span>
                        <strong className={deleteSafety.paymentCount > 0 ? 'text-amber-700' : 'text-slate-900'}>
                          {deleteSafety.paymentCount} ({formatInrCurrency(deleteSafety.paidAmount)})
                        </strong>
                      </div>
                      <div>
                        <span className="block text-[10px] text-slate-500">Invoices</span>
                        <strong className={deleteSafety.activeInvoiceCount > 0 ? 'text-amber-700' : 'text-slate-900'}>
                          {deleteSafety.invoiceCount}
                        </strong>
                      </div>
                    </div>
                  )}

                  {deleteSafety?.canHardDelete ? (
                    <p className="text-xs text-red-700 bg-red-50 border border-red-100 rounded-lg px-3 py-2">
                      {isTa
                        ? 'இந்த செயலை மாற்ற முடியாது. ஆர்டர் மற்றும் உணவுப் பட்டியல் நிரந்தரமாக நீக்கப்படும் (வாடிக்கையாளர் சுயவிவரம் பாதுகாக்கப்படும்).'
                        : 'This will permanently delete the order, its items, and kitchen sheet from Supabase. This action cannot be undone. Customer profile stays preserved.'}
                    </p>
                  ) : (
                    <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 text-xs text-amber-900 space-y-2">
                      <p className="font-semibold">
                        {isTa
                          ? 'எச்சரிக்கை: நிதி அல்லது செயலில் உள்ள விலைப்பட்டியல் பதிவுகள் உள்ளன.'
                          : 'Warning: Payments or active invoice records are linked to this order.'}
                      </p>
                      <p>
                        {isTa
                          ? 'நிரந்தரமாக நீக்குவது ஆர்டரை காப்பகப்படுத்தாது. கணக்கு வரலாற்றைப் பாதுகாக்க "ரத்து செய்" அல்லது "காப்பகப்படுத்து" என்பதைப் பயன்படுத்தலாம்.'
                          : 'Deleting will NOT silently archive this order. To preserve accounting history, use Cancel Order or Archive Order instead.'}
                      </p>
                      {deleteSafety?.canTestCleanup && (
                        <label className="flex items-start gap-2 pt-1 cursor-pointer font-medium text-amber-950">
                          <input
                            type="checkbox"
                            checked={confirmTestOrderCleanup}
                            disabled={isActionBusy}
                            onChange={(e) => setConfirmTestOrderCleanup(e.target.checked)}
                            className="mt-0.5 rounded border-amber-500"
                          />
                          <span>
                            {isTa
                              ? 'இது ஒரு சோதனை/வரைவு ஆர்டர் என உறுதிப்படுத்துகிறேன் — இந்த ஆர்டர், இதன் ரசீதுகள் மற்றும் கட்டணங்களை நிரந்தரமாக நீக்குக.'
                              : 'Confirm permanent test/draft order cleanup: delete this test order along with its linked test items, test invoice(s), and test payment(s).'}
                          </span>
                        </label>
                      )}
                      <div className="flex gap-2 pt-1">
                        {deleteTarget.status !== 'Cancelled' && (
                          <button
                            type="button"
                            onClick={() => {
                              const target = deleteTarget;
                              setDeleteTarget(null);
                              openCancelModal(target);
                            }}
                            className="px-2.5 py-1 rounded-lg bg-white border border-amber-300 text-amber-900 font-semibold cursor-pointer"
                          >
                            Cancel Order Instead
                          </button>
                        )}
                        {!deleteTarget.isArchived && (
                          <button
                            type="button"
                            onClick={() => {
                              const target = deleteTarget;
                              setDeleteTarget(null);
                              openArchiveModal(target);
                            }}
                            className="px-2.5 py-1 rounded-lg bg-white border border-slate-300 text-slate-800 font-semibold cursor-pointer"
                          >
                            Archive Instead
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </div>

                {modalError && (
                  <div
                    role="alert"
                    className="mb-4 p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-800"
                  >
                    {modalError}
                  </div>
                )}

                <div className="flex gap-3">
                  <button
                    type="button"
                    disabled={isActionBusy}
                    onClick={() => {
                      setDeleteTarget(null);
                      setDeleteSafety(null);
                      setModalError('');
                    }}
                    className="flex-1 py-2.5 border border-slate-300 rounded-xl text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
                  >
                    {isTa ? 'ரத்து' : 'Cancel'}
                  </button>
                  <button
                    type="button"
                    disabled={
                      isActionBusy ||
                      checkingDeleteSafety ||
                      !deleteSafety ||
                      (!deleteSafety.canHardDelete && !confirmTestOrderCleanup)
                    }
                    onClick={handleConfirmPermanentDelete}
                    className="flex-1 py-2.5 bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white rounded-xl text-sm font-semibold inline-flex items-center justify-center gap-2 cursor-pointer"
                  >
                    {isActionBusy && <Loader2 size={15} className="animate-spin" />}
                    <span>
                      {isActionBusy
                        ? isTa
                          ? 'நீக்கப்படுகிறது...'
                          : 'Deleting...'
                        : isTa
                        ? 'நிரந்தரமாக நீக்கு'
                        : 'Delete Order'}
                    </span>
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
