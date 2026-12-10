/**
 * Centralized Payment Calculations, Status Normalization & Validation
 * Single source of truth for Orders, Payment History, Invoices, Dashboard, and Revenue.
 */
import type { Order, OrderPayment, PaymentMethod } from '../types/admin';

export type CanonicalPaymentStatus = 'Unpaid' | 'Partially Paid' | 'Paid';

export const SUPPORTED_PAYMENT_METHODS: PaymentMethod[] = [
  'Cash',
  'UPI',
  'Bank Transfer',
  'Card',
  'Other',
];

export const PAYMENT_STATUS_OPTIONS: CanonicalPaymentStatus[] = [
  'Unpaid',
  'Partially Paid',
  'Paid',
];

export const PAYMENT_STATUS_BADGE_CLASSES: Record<CanonicalPaymentStatus, string> = {
  Unpaid: 'bg-red-100 text-red-800 border border-red-200',
  'Partially Paid': 'bg-orange-100 text-orange-800 border border-orange-200',
  Paid: 'bg-green-100 text-green-800 border border-green-200',
};

/**
 * Converts a currency figure in rupees to integer paise to prevent floating-point rounding drift.
 */
export function toPaise(value: unknown): number {
  const num = typeof value === 'number' ? value : parseFloat(String(value ?? '0'));
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.round(num * 100);
}

/**
 * Converts integer paise back to rounded rupees (max 2 decimals).
 */
export function fromPaise(paise: number): number {
  if (!Number.isFinite(paise) || paise <= 0) return 0;
  return Math.round(paise) / 100;
}

export function roundCurrency(value: unknown): number {
  return fromPaise(toPaise(value));
}

/**
 * Normalizes legacy payment status strings ('Partial', 'Fully Paid', etc.) into canonical status values.
 */
export function normalizePaymentStatus(status?: string | null): CanonicalPaymentStatus {
  const clean = (status || '').trim().toLowerCase();
  if (clean === 'paid' || clean === 'fully paid') return 'Paid';
  if (clean === 'partial' || clean === 'partially paid' || clean === 'advance paid') {
    return 'Partially Paid';
  }
  return 'Unpaid';
}

/**
 * Returns ONLY valid, genuine recorded payment entries (never fabricates Cash payments from balance fields).
 */
export function getValidOrderPayments(orderOrPayments: Order | OrderPayment[] | undefined | null): OrderPayment[] {
  if (!orderOrPayments) return [];
  const rawList = Array.isArray(orderOrPayments)
    ? orderOrPayments
    : Array.isArray(orderOrPayments.payments)
    ? orderOrPayments.payments
    : [];

  return rawList.filter((p) => {
    if (!p) return false;
    return toPaise(p.amount) > 0;
  });
}

export interface OrderPaymentSummary {
  totalAmount: number;
  totalPaid: number;
  balanceDue: number;
  overpaidAmount: number;
  paymentStatus: CanonicalPaymentStatus;
  paymentCount: number;
  payments: OrderPayment[];
}

/**
 * Authoritative financial calculation for any catering order.
 */
export function calculateOrderPaymentSummary(
  totalAmountInput: number | undefined | null,
  paymentsInput: OrderPayment[] | Order | undefined | null
): OrderPaymentSummary {
  const totalPaise = toPaise(totalAmountInput);
  const payments = getValidOrderPayments(paymentsInput);
  const paidPaise = payments.reduce((sum, p) => sum + toPaise(p.amount), 0);
  const balancePaise = Math.max(0, totalPaise - paidPaise);
  const overpaidPaise = totalPaise > 0 ? Math.max(0, paidPaise - totalPaise) : 0;

  // Handle zero-value orders explicitly so ₹0 orders are never falsely treated as Paid
  let paymentStatus: CanonicalPaymentStatus = 'Unpaid';
  if (totalPaise > 0) {
    if (paidPaise <= 0) {
      paymentStatus = 'Unpaid';
    } else if (paidPaise < totalPaise) {
      paymentStatus = 'Partially Paid';
    } else {
      paymentStatus = 'Paid';
    }
  }

  return {
    totalAmount: fromPaise(totalPaise),
    totalPaid: fromPaise(paidPaise),
    balanceDue: fromPaise(balancePaise),
    overpaidAmount: fromPaise(overpaidPaise),
    paymentStatus,
    paymentCount: payments.length,
    payments,
  };
}

export function getOrderTotalPaid(order: Order): number {
  return calculateOrderPaymentSummary(order.totalAmount, order).totalPaid;
}

export function getOrderBalanceDue(order: Order): number {
  return calculateOrderPaymentSummary(order.totalAmount, order).balanceDue;
}

export function getOrderPaymentStatus(order: Order): CanonicalPaymentStatus {
  return calculateOrderPaymentSummary(order.totalAmount, order).paymentStatus;
}

export function formatInrCurrency(amount: number): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  return `₹${safe.toLocaleString('en-IN', {
    minimumFractionDigits: Number.isInteger(safe) ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

export function getPaymentStatusLabel(
  status: CanonicalPaymentStatus | string,
  lang: 'en' | 'ta' = 'en'
): string {
  const canonical = normalizePaymentStatus(status);
  if (lang === 'ta') {
    if (canonical === 'Paid') return 'முழுத் தொகையும் செலுத்தப்பட்டது';
    if (canonical === 'Partially Paid') return 'பகுதி தொகை செலுத்தப்பட்டது';
    return 'பணம் செலுத்தப்படவில்லை';
  }
  return canonical;
}

export interface PaymentEntryValidationInput {
  amount: number;
  date: string;
  method: string;
  transactionRef?: string;
  note?: string;
  totalAmount: number;
  existingPayments: OrderPayment[];
  editingPaymentId?: string | null;
  isSettlementConfirmation?: boolean;
}

export function validatePaymentEntry(input: PaymentEntryValidationInput): {
  valid: boolean;
  errorEn?: string;
  errorTa?: string;
} {
  const amtPaise = toPaise(input.amount);
  const totalPaise = toPaise(input.totalAmount);

  if (!Number.isFinite(input.amount) || amtPaise <= 0) {
    return {
      valid: false,
      errorEn: 'Payment amount must be greater than ₹0.',
      errorTa: 'கட்டணத் தொகை ₹0-ஐ விட அதிகமாக இருக்க வேண்டும்.',
    };
  }

  if (totalPaise <= 0) {
    return {
      valid: false,
      errorEn: 'Please enter and save the order Total Amount (> ₹0) before recording a payment.',
      errorTa: 'கட்டணத்தைச் சேர்க்கும் முன் ஆர்டரின் மொத்தத் தொகையை (₹0-க்கு மேல்) உள்ளிட்டு சேமிக்கவும்.',
    };
  }

  if (!input.date || !/^\d{4}-\d{2}-\d{2}$/.test(input.date.trim())) {
    return {
      valid: false,
      errorEn: 'Please select a valid payment date.',
      errorTa: 'சரியான கட்டணத் தேதியைத் தேர்ந்தெடுக்கவும்.',
    };
  }

  if (!input.method || !input.method.trim()) {
    return {
      valid: false,
      errorEn: 'Please select a payment method.',
      errorTa: 'கட்டண முறையைத் தேர்ந்தெடுக்கவும்.',
    };
  }

  const otherPayments = input.existingPayments.filter((p) => p.id !== input.editingPaymentId);
  const otherPaidPaise = otherPayments.reduce((sum, p) => sum + toPaise(p.amount), 0);
  const maxAllowedPaise = Math.max(0, totalPaise - otherPaidPaise);

  if (amtPaise > maxAllowedPaise) {
    const allowedRupees = formatInrCurrency(fromPaise(maxAllowedPaise));
    return {
      valid: false,
      errorEn: `Payment exceeds remaining balance due (${allowedRupees}).`,
      errorTa: `கட்டணத் தொகை மீதமுள்ள நிலுவைத் தொகையை (${allowedRupees}) விட அதிகமாக உள்ளது.`,
    };
  }

  // Prevent duplicate transaction references and accidental rapid double submissions
  if (!input.editingPaymentId) {
    const normRef = (input.transactionRef || '').trim().toLowerCase();
    const normNote = (input.note || '').trim().toLowerCase();
    const isDuplicate = otherPayments.some((p) => {
      const pRef = (p.transactionRef || '').trim().toLowerCase();
      // Duplicate non-empty transaction reference on the same order is always invalid
      if (normRef && pRef && normRef === pRef) return true;

      const sameAmount = toPaise(p.amount) === amtPaise;
      const sameDate = (p.date || '').trim() === input.date.trim();
      const sameMethod = (p.method || '').trim().toLowerCase() === input.method.trim().toLowerCase();
      const pNote = (p.note || '').trim().toLowerCase();
      if (!sameAmount || !sameDate || !sameMethod) return false;

      // Explicit Full Payment Settlement confirmation of remaining balance (e.g. Case 3: ₹15k + ₹15k) is allowed unless transaction_reference collides
      if (input.isSettlementConfirmation) return false;

      // Rapid accidental double-submit guard (within 4 seconds with identical note & no distinct reference)
      if (p.createdAt && normNote === pNote && !normRef) {
        const ageMs = Date.now() - new Date(p.createdAt).getTime();
        if (ageMs >= 0 && ageMs < 4_000) return true;
      }
      return false;
    });

    if (isDuplicate) {
      return {
        valid: false,
        errorEn: 'Duplicate payment entry detected for this order. Please verify Payment History.',
        errorTa: 'இந்த ஆர்டருக்கு இதே போன்ற கட்டணப் பதிவு ஏற்கனவே உள்ளது. பணம் செலுத்திய விவரங்களைச் சரிபார்க்கவும்.',
      };
    }
  }

  return { valid: true };
}

export interface StatusSelectionDecision {
  allowed: boolean;
  action: 'ok' | 'open_partial_modal' | 'open_full_payment_modal' | 'error';
  messageEn?: string;
  messageTa?: string;
}

/**
 * Validates an administrator's manual Payment Status dropdown selection against real payment records.
 * Never fabricates payments or silently deletes existing genuine payments.
 */
export function validatePaymentStatusSelection(
  targetStatus: CanonicalPaymentStatus,
  totalAmountInput: number,
  payments: OrderPayment[]
): StatusSelectionDecision {
  const summary = calculateOrderPaymentSummary(totalAmountInput, payments);

  if (targetStatus === 'Unpaid') {
    if (summary.totalPaid > 0) {
      return {
        allowed: false,
        action: 'error',
        messageEn: `Cannot set status to Unpaid while ${formatInrCurrency(summary.totalPaid)} in recorded payments exists. Please correct or delete those payment entries in Payment History first.`,
        messageTa: `${formatInrCurrency(summary.totalPaid)} கட்டணப் பதிவுகள் உள்ள நிலையில் "பணம் செலுத்தப்படவில்லை" என மாற்ற முடியாது. முதலில் பணம் செலுத்திய விவரங்களைத் திருத்தவும் அல்லது நீக்கவும்.`,
      };
    }
    return { allowed: true, action: 'ok' };
  }

  if (targetStatus === 'Partially Paid') {
    if (summary.totalAmount <= 0) {
      return {
        allowed: false,
        action: 'error',
        messageEn: 'Enter a Total Amount greater than ₹0 before selecting Partially Paid.',
        messageTa: '"பகுதி தொகை செலுத்தப்பட்டது" எனத் தேர்ந்தெடுக்கும் முன் ₹0-க்கு மேல் மொத்த தொகையை உள்ளிடவும்.',
      };
    }
    if (summary.totalPaid <= 0) {
      return {
        allowed: false,
        action: 'open_partial_modal',
        messageEn: 'Please enter and confirm an actual advance or installment payment below.',
        messageTa: 'தயவுசெய்து முன்பணம் அல்லது தவணைத் தொகையை உள்ளிட்டு உறுதிப்படுத்தவும்.',
      };
    }
    if (summary.balanceDue <= 0) {
      return {
        allowed: false,
        action: 'error',
        messageEn: 'Full order amount has already been paid. Adjust Total Amount or Payment History before marking as Partially Paid.',
        messageTa: 'முழுத் தொகையும் ஏற்கனவே செலுத்தப்பட்டுள்ளது. பகுதி தொகையாக மாற்ற கட்டணப் பதிவுகளை அல்லது மொத்த தொகையைச் சரிசெய்யவும்.',
      };
    }
    return { allowed: true, action: 'ok' };
  }

  // targetStatus === 'Paid'
  if (summary.totalAmount <= 0) {
    return {
      allowed: false,
      action: 'error',
      messageEn: 'Zero-value orders (₹0) cannot be marked as Paid. Please enter and save the actual Total Amount first.',
      messageTa: '₹0 மதிப்புள்ள ஆர்டரை முழுத் தொகையும் செலுத்தப்பட்டதாக மாற்ற முடியாது. முதலில் மொத்த தொகையை உள்ளிட்டு சேமிக்கவும்.',
    };
  }
  if (summary.balanceDue > 0) {
    return {
      allowed: false,
      action: 'open_full_payment_modal',
      messageEn: `Remaining balance of ${formatInrCurrency(summary.balanceDue)} must be confirmed and recorded before marking this order as Paid.`,
      messageTa: `மீதமுள்ள ${formatInrCurrency(summary.balanceDue)} தொகையை உறுதிப்படுத்திப் பதிவு செய்த பிறகே "முழுத் தொகையும் செலுத்தப்பட்டது" என மாற்ற முடியும்.`,
    };
  }
  return { allowed: true, action: 'ok' };
}
