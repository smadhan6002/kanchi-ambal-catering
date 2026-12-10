import type { OrderStatus, PaymentMethod } from './admin';
import type { CanonicalPaymentStatus } from '../utils/paymentCalculations';

export type DateFilterPreset =
  | 'today'
  | 'yesterday'
  | 'thisWeek'
  | 'last7days'
  | 'last30days'
  | 'thisMonth'
  | 'lastMonth'
  | 'thisYear'
  | 'selectMonth'
  | 'custom'
  | 'allTime';

export interface DateRangeFilter {
  preset: DateFilterPreset;
  fromDate: string | null; // YYYY-MM-DD in Asia/Kolkata (null for allTime)
  toDate: string | null;   // YYYY-MM-DD in Asia/Kolkata (null for allTime)
  selectedMonth?: number;  // 1..12
  selectedYear?: number;   // e.g., 2026
}

export type ExpenseCategory =
  | 'Grocery'
  | 'Vegetables'
  | 'Ingredients'
  | 'Transport'
  | 'Labour'
  | 'Rental Expense'
  | 'Fuel & Gas'
  | 'Other';

export interface BusinessExpense {
  id: string;
  expenseDate: string; // YYYY-MM-DD
  category: ExpenseCategory;
  title: string;
  vendorName?: string;
  orderId?: string;
  orderNumber?: string;
  amount: number;
  paymentStatus: 'Paid' | 'Incurred';
  paymentMethod?: PaymentMethod | string;
  notes?: string;
  source: 'manual' | 'purchase_doc';
  documentNumber?: string;
  createdAt: string;
}

export interface SalesCohortRow {
  orderId: string;
  orderNumber: string;
  createdDate: string; // YYYY-MM-DD in Asia/Kolkata
  eventDate: string;   // YYYY-MM-DD
  customerName: string;
  mobile: string;
  orderValue: number;
  paidInPeriod: number;
  paidUpToEndDate: number;
  linkedCost: number | null;
  balanceDueAsOfEndDate: number;
  paymentStatusAsOfEndDate: CanonicalPaymentStatus;
  orderStatus: OrderStatus;
  paymentMethodsSummary: string;
}

export interface PaymentTransactionRow {
  paymentId: string;
  orderId: string;
  orderNumber: string;
  paymentDate: string; // YYYY-MM-DD
  orderCreatedDate: string;
  customerName: string;
  mobile: string;
  amount: number;
  method: PaymentMethod | string;
  transactionRef?: string;
  note?: string;
  orderValue: number;
  orderBalanceDue: number;
  orderStatus: OrderStatus;
  isFromEarlierOrder: boolean;
}

export interface RevenueTrendPoint {
  key: string;   // YYYY-MM-DD or YYYY-MM
  label: string; // DD/MM or MMM YY
  sales: number;
  revenueCollected: number;
  expenses: number;
  cashSurplus: number;
}

export interface MethodBreakdownItem {
  method: string;
  amount: number;
  count: number;
  percentage: number;
}

export interface StatusDistributionItem {
  status: CanonicalPaymentStatus;
  count: number;
  orderValueTotal: number;
  balanceDueTotal: number;
}

export interface RevenueStatementSummary {
  totalSalesValue: number;
  totalRevenueCollected: number;
  totalExpenses: number;
  totalExpensesPaid: number;
  expensesArePaidSplitAvailable: boolean;
  netCashSurplusOrDeficit: number;
  grossProfitOnCostedOrders: number | null;
  costedOrdersCount: number;
  outstandingBalanceCohort: number;
  totalOrders: number;
  cancelledOrdersCount: number;
  fullyPaidOrders: number;
  partiallyPaidOrders: number;
  unpaidOrders: number;
  totalPaymentTransactions: number;
  unpricedPurchaseDocsCount: number;
  costingIsIncomplete: boolean;
  missingCostingNotes: string[];
}

export interface RevenueStatementReport {
  fromDate: string | null;
  toDate: string | null;
  periodLabelEn: string;
  periodLabelTa: string;
  generatedAtIso: string;
  summary: RevenueStatementSummary;
  salesRows: SalesCohortRow[];
  paymentRows: PaymentTransactionRow[];
  expenseRows: BusinessExpense[];
  trendSeries: RevenueTrendPoint[];
  methodBreakdown: MethodBreakdownItem[];
  statusDistribution: StatusDistributionItem[];
}
