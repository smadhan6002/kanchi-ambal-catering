import React, { useState, useEffect, useMemo } from 'react';
import {
  IndianRupee,
  Search,
  CheckCircle2,
  AlertCircle,
  Calendar,
  Download,
  FileSpreadsheet,
  Printer,
  RotateCcw,
  Plus,
  Trash2,
  TrendingUp,
  Wallet,
  Receipt,
  CreditCard,
  Clock,
  Info,
  X,
  ArrowUpDown,
} from 'lucide-react';
import { orderService } from '../../services/orderService';
import {
  revenueService,
  computePresetDateRange,
  validateDateRange,
  formatDisplayDateDDMMYYYY,
  formatDisplayTimeKolkata,
  getTodayKolkata,
} from '../../services/revenueService';
import { generateRevenueStatementPDF } from '../../utils/generateRevenueStatementPDF';
import {
  formatInrCurrency,
  getPaymentStatusLabel,
  PAYMENT_STATUS_BADGE_CLASSES,
  SUPPORTED_PAYMENT_METHODS,
} from '../../utils/paymentCalculations';
import { useLanguage } from '../../context/LanguageContext';
import { subscribeAdminDataUpdated } from '../../utils/adminSync';
import type { Order } from '../../types/admin';
import type {
  BusinessExpense,
  DateFilterPreset,
  DateRangeFilter,
  ExpenseCategory,
} from '../../types/revenue';

type StatementTab = 'sales' | 'payments' | 'expenses';
type SortField = 'date' | 'amount' | 'name';

const PRESET_BUTTONS: Array<{ id: DateFilterPreset; en: string; ta: string }> = [
  { id: 'today', en: 'Today', ta: 'இன்று' },
  { id: 'yesterday', en: 'Yesterday', ta: 'நேற்று' },
  { id: 'thisWeek', en: 'This Week', ta: 'இந்த வாரம்' },
  { id: 'last7days', en: 'Last 7 Days', ta: 'கடந்த 7 நாட்கள்' },
  { id: 'last30days', en: 'Last 30 Days', ta: 'கடந்த 30 நாட்கள்' },
  { id: 'thisMonth', en: 'This Month', ta: 'இந்த மாதம்' },
  { id: 'lastMonth', en: 'Last Month', ta: 'கடந்த மாதம்' },
  { id: 'thisYear', en: 'This Year', ta: 'இந்த ஆண்டு' },
  { id: 'selectMonth', en: 'Select Month', ta: 'மாதம் தேர்வு' },
  { id: 'custom', en: 'Custom Date Range', ta: 'தனிப்பயன் தேதி' },
  { id: 'allTime', en: 'All Time', ta: 'முழு காலம்' },
];

const EXPENSE_CATEGORIES: ExpenseCategory[] = [
  'Grocery',
  'Vegetables',
  'Ingredients',
  'Labour',
  'Transport',
  'Rental Expense',
  'Fuel & Gas',
  'Other',
];

const MONTHS_EN = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

export const AdminPayments: React.FC = () => {
  const { lang } = useLanguage();
  const isTa = lang === 'ta';

  const [orders, setOrders] = useState<Order[]>([]);
  const [expenses, setExpenses] = useState<BusinessExpense[]>([]);
  const [unpricedDocsCount, setUnpricedDocsCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [exportingPdf, setExportingPdf] = useState(false);

  // Active Date Range Filter (defaults to This Month in Asia/Kolkata)
  const [activeFilter, setActiveFilter] = useState<DateRangeFilter>(() =>
    computePresetDateRange('thisMonth')
  );

  // Select Month/Year state
  const todayParts = getTodayKolkata().split('-').map(Number);
  const [pickMonth, setPickMonth] = useState<number>(todayParts[1] || 1);
  const [pickYear, setPickYear] = useState<number>(todayParts[0] || 2026);

  // Custom Range draft state
  const [customFrom, setCustomFrom] = useState<string>(activeFilter.fromDate || getTodayKolkata());
  const [customTo, setCustomTo] = useState<string>(activeFilter.toDate || getTodayKolkata());
  const [dateError, setDateError] = useState<string | null>(null);

  // Statement Table Search, Filter & Sort (operates inside selected date range)
  const [activeTab, setActiveTab] = useState<StatementTab>('sales');
  const [search, setSearch] = useState('');
  const [methodFilter, setMethodFilter] = useState<string>('all');
  const [sortField, setSortField] = useState<SortField>('date');
  const [sortAsc, setSortAsc] = useState(false);

  // Add Expense Modal state
  const [showExpenseModal, setShowExpenseModal] = useState(false);
  const [expDate, setExpDate] = useState(getTodayKolkata());
  const [expCat, setExpCat] = useState<ExpenseCategory>('Labour');
  const [expTitle, setExpTitle] = useState('');
  const [expVendor, setExpVendor] = useState('');
  const [expAmount, setExpAmount] = useState('');
  const [expStatus, setExpStatus] = useState<'Paid' | 'Incurred'>('Paid');
  const [expMethod, setExpMethod] = useState('Cash');
  const [expOrderNum, setExpOrderNum] = useState('');
  const [expError, setExpError] = useState('');
  const [savingExp, setSavingExp] = useState(false);

  async function refreshFinancialData() {
    setLoading(true);
    try {
      setOrders(orderService.getAll());
      const [syncedOrders, expRes] = await Promise.all([
        orderService.syncFromSupabase().catch(() => orderService.getAll()),
        revenueService.loadRecordedExpenses(),
      ]);
      if (Array.isArray(syncedOrders)) setOrders(syncedOrders);
      setExpenses(expRes.expenses);
      setUnpricedDocsCount(expRes.unpricedPurchaseDocsCount);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    refreshFinancialData();
    return subscribeAdminDataUpdated(['payments', 'orders', 'invoices'], () => {
      void refreshFinancialData();
    });
  }, []);

  const handleSelectPreset = (preset: DateFilterPreset) => {
    setDateError(null);
    if (preset === 'selectMonth') {
      const next = computePresetDateRange('selectMonth', pickMonth, pickYear);
      setActiveFilter(next);
      return;
    }
    if (preset === 'custom') {
      const initialFrom = activeFilter.fromDate || customFrom || getTodayKolkata();
      const initialTo = activeFilter.toDate || customTo || getTodayKolkata();
      setCustomFrom(initialFrom);
      setCustomTo(initialTo);
      setActiveFilter({ preset: 'custom', fromDate: initialFrom, toDate: initialTo });
      return;
    }
    const computed = computePresetDateRange(preset);
    setActiveFilter(computed);
  };

  const handleApplyMonth = (m: number, y: number) => {
    setPickMonth(m);
    setPickYear(y);
    setDateError(null);
    setActiveFilter(computePresetDateRange('selectMonth', m, y));
  };

  const handleApplyCustom = () => {
    const err = validateDateRange(customFrom, customTo);
    if (err) {
      setDateError(
        isTa
          ? 'தொடக்க தேதி (From) இறுதி தேதியை (To) விட பின்னதாக இருக்கக்கூடாது.'
          : err
      );
      return;
    }
    setDateError(null);
    setActiveFilter({
      preset: 'custom',
      fromDate: customFrom,
      toDate: customTo,
    });
  };

  const handleResetFilter = () => {
    setDateError(null);
    const defaultFilter = computePresetDateRange('thisMonth');
    setActiveFilter(defaultFilter);
    setCustomFrom(defaultFilter.fromDate || getTodayKolkata());
    setCustomTo(defaultFilter.toDate || getTodayKolkata());
    setSearch('');
    setMethodFilter('all');
  };

  // Authoritative report computation for active date range
  const report = useMemo(
    () => revenueService.calculateReport(orders, expenses, unpricedDocsCount, activeFilter),
    [orders, expenses, unpricedDocsCount, activeFilter]
  );
  const s = report.summary;

  // Filtered & sorted rows inside selected reporting period
  const filteredSalesRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = report.salesRows.filter((r) => {
      if (!q) return true;
      return (
        r.orderNumber.toLowerCase().includes(q) ||
        r.customerName.toLowerCase().includes(q) ||
        r.mobile.includes(q)
      );
    });
    return [...list].sort((a, b) => {
      let cmp = 0;
      if (sortField === 'amount') cmp = a.orderValue - b.orderValue;
      else if (sortField === 'name') cmp = a.customerName.localeCompare(b.customerName);
      else cmp = a.createdDate.localeCompare(b.createdDate);
      return sortAsc ? cmp : -cmp;
    });
  }, [report.salesRows, search, sortField, sortAsc]);

  const filteredPaymentRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = report.paymentRows.filter((p) => {
      const matchSearch =
        !q ||
        p.orderNumber.toLowerCase().includes(q) ||
        p.customerName.toLowerCase().includes(q) ||
        p.mobile.includes(q) ||
        (p.transactionRef && p.transactionRef.toLowerCase().includes(q));
      const matchMethod = methodFilter === 'all' || p.method === methodFilter;
      return matchSearch && matchMethod;
    });
    return [...list].sort((a, b) => {
      let cmp = 0;
      if (sortField === 'amount') cmp = a.amount - b.amount;
      else if (sortField === 'name') cmp = a.customerName.localeCompare(b.customerName);
      else cmp = a.paymentDate.localeCompare(b.paymentDate);
      return sortAsc ? cmp : -cmp;
    });
  }, [report.paymentRows, search, methodFilter, sortField, sortAsc]);

  const filteredExpenseRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = report.expenseRows.filter((e) => {
      if (!q) return true;
      return (
        e.title.toLowerCase().includes(q) ||
        e.category.toLowerCase().includes(q) ||
        (e.vendorName && e.vendorName.toLowerCase().includes(q)) ||
        (e.documentNumber && e.documentNumber.toLowerCase().includes(q))
      );
    });
    return [...list].sort((a, b) => {
      let cmp = 0;
      if (sortField === 'amount') cmp = a.amount - b.amount;
      else if (sortField === 'name') cmp = a.title.localeCompare(b.title);
      else cmp = a.expenseDate.localeCompare(b.expenseDate);
      return sortAsc ? cmp : -cmp;
    });
  }, [report.expenseRows, search, sortField, sortAsc]);

  const toggleSort = (field: SortField) => {
    if (sortField === field) setSortAsc((v) => !v);
    else {
      setSortField(field);
      setSortAsc(false);
    }
  };

  async function handleSaveExpense(e: React.FormEvent) {
    e.preventDefault();
    setExpError('');
    const amt = parseFloat(expAmount);
    if (!expTitle.trim()) {
      setExpError(isTa ? 'செலவு விவரத்தை உள்ளிடவும்.' : 'Expense description is required.');
      return;
    }
    if (!Number.isFinite(amt) || amt <= 0) {
      setExpError(isTa ? 'சரியான தொகையை உள்ளிடவும் (> ₹0).' : 'Enter a valid amount greater than ₹0.');
      return;
    }
    setSavingExp(true);
    try {
      const matchedOrd = expOrderNum.trim()
        ? orders.find(
            (o) =>
              o.orderNumber?.toLowerCase() === expOrderNum.trim().toLowerCase() ||
              o.id === expOrderNum.trim()
          )
        : undefined;

      await revenueService.addManualExpense({
        expenseDate: expDate,
        category: expCat,
        title: expTitle.trim(),
        vendorName: expVendor.trim() || undefined,
        orderId: matchedOrd?.id,
        orderNumber: matchedOrd?.orderNumber || (expOrderNum.trim() || undefined),
        amount: amt,
        paymentStatus: expStatus,
        paymentMethod: expMethod,
      });

      const reloaded = await revenueService.loadRecordedExpenses();
      setExpenses(reloaded.expenses);
      setUnpricedDocsCount(reloaded.unpricedPurchaseDocsCount);
      setShowExpenseModal(false);
      setExpTitle('');
      setExpVendor('');
      setExpAmount('');
      setExpOrderNum('');
    } catch (err: any) {
      setExpError(err?.message || 'Failed to save expense.');
    } finally {
      setSavingExp(false);
    }
  }

  async function handleDeleteExpense(id: string) {
    await revenueService.deleteManualExpense(id);
    const reloaded = await revenueService.loadRecordedExpenses();
    setExpenses(reloaded.expenses);
  }

  async function handleDownloadPdf() {
    setExportingPdf(true);
    try {
      await generateRevenueStatementPDF(report, lang);
    } finally {
      setExportingPdf(false);
    }
  }

  const yearOptions = useMemo(() => {
    const cur = todayParts[0] || 2026;
    return [cur - 2, cur - 1, cur, cur + 1];
  }, []);

  // SVG Chart metrics computation
  const chartPoints = report.trendSeries.slice(-14); // keep readable on screen & mobile
  const maxChartVal = Math.max(
    1,
    ...chartPoints.flatMap((p) => [p.sales, p.revenueCollected, p.expenses])
  );

  return (
    <div className="p-4 md:p-6 space-y-6">
      {/* Header & Exports */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 print:hidden">
        <div>
          <h2 className="text-xl sm:text-2xl font-bold text-slate-900">
            {isTa ? 'வருவாய் அறிக்கை & கட்டண மேலாண்மை' : 'Revenue Statement & Financial Ledger'}
          </h2>
          <p className="text-xs sm:text-sm text-slate-500 mt-0.5 flex items-center gap-2 flex-wrap">
            <span>
              {isTa
                ? 'மாதம் மற்றும் தனிப்பயன் தேதி அடிப்படையில் விற்பனை, வசூல், செலவு மற்றும் நிலுவைத் தொகை'
                : 'Month & custom date-range financial statement (Asia/Kolkata timezone)'}
            </span>
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-orange-50 text-primary border border-orange-200">
              <Calendar size={11} />
              {isTa ? report.periodLabelTa : report.periodLabelEn}
            </span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setShowExpenseModal(true)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-amber-50 hover:bg-amber-100 text-amber-900 border border-amber-200 rounded-xl text-xs font-bold cursor-pointer transition-colors"
          >
            <Plus size={14} />
            <span>{isTa ? '+ செலவு சேர்' : '+ Record Expense'}</span>
          </button>
          <button
            type="button"
            onClick={handleDownloadPdf}
            disabled={exportingPdf}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-primary hover:bg-[#c2410c] text-white rounded-xl text-xs font-bold shadow-xs cursor-pointer transition-colors disabled:opacity-60"
          >
            <Download size={14} />
            <span>
              {exportingPdf
                ? isTa
                  ? 'தயாராகிறது…'
                  : 'Generating PDF…'
                : isTa
                ? 'அறிக்கை PDF'
                : 'Download Statement PDF'}
            </span>
          </button>
          <button
            type="button"
            onClick={() => revenueService.exportReportToCsv(report, lang)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 rounded-xl text-xs font-semibold cursor-pointer transition-colors"
          >
            <FileSpreadsheet size={14} className="text-emerald-600" />
            <span>{isTa ? 'CSV ஏற்றுமதி' : 'Export CSV'}</span>
          </button>
          <button
            type="button"
            onClick={() => window.print()}
            className="inline-flex items-center gap-1.5 px-3 py-2 bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 rounded-xl text-xs font-semibold cursor-pointer transition-colors"
          >
            <Printer size={14} />
            <span>{isTa ? 'அச்சிடு' : 'Print'}</span>
          </button>
        </div>
      </div>

      {/* Print-only Header */}
      <div className="hidden print:block border-b pb-4 mb-4">
        <h1 className="text-xl font-bold text-slate-900">
          Kanchi Ambal Catering — Revenue Statement
        </h1>
        <p className="text-xs text-slate-600">
          Period: {report.periodLabelEn} | Generated (IST):{' '}
          {formatDisplayTimeKolkata(report.generatedAtIso)}
        </p>
      </div>

      {/* ─── DATE FILTER TOOLBAR ─── */}
      <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-xs space-y-3 print:hidden">
        <div className="flex flex-wrap gap-1.5">
          {PRESET_BUTTONS.map((btn) => {
            const isActive = activeFilter.preset === btn.id;
            return (
              <button
                key={btn.id}
                type="button"
                onClick={() => handleSelectPreset(btn.id)}
                className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition-all cursor-pointer border ${
                  isActive
                    ? 'bg-primary text-white border-primary shadow-xs'
                    : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-orange-50 hover:text-primary hover:border-orange-200'
                }`}
              >
                {isTa ? btn.ta : btn.en}
              </button>
            );
          })}
        </div>

        {/* Select Month & Year Controls */}
        {activeFilter.preset === 'selectMonth' && (
          <div className="flex flex-wrap items-center gap-3 pt-2 border-t border-slate-100">
            <span className="text-xs font-bold text-slate-700">
              {isTa ? 'மாதம் & ஆண்டு தேர்வு:' : 'Select Month & Year:'}
            </span>
            <select
              value={pickMonth}
              onChange={(e) => handleApplyMonth(Number(e.target.value), pickYear)}
              aria-label="Month"
              className="px-3 py-1.5 text-xs sm:text-sm border border-slate-300 rounded-xl bg-white font-medium focus:outline-none focus:ring-2 focus:ring-primary/30"
            >
              {MONTHS_EN.map((mName, idx) => (
                <option key={mName} value={idx + 1}>
                  {mName}
                </option>
              ))}
            </select>
            <select
              value={pickYear}
              onChange={(e) => handleApplyMonth(pickMonth, Number(e.target.value))}
              aria-label="Year"
              className="px-3 py-1.5 text-xs sm:text-sm border border-slate-300 rounded-xl bg-white font-medium focus:outline-none focus:ring-2 focus:ring-primary/30"
            >
              {yearOptions.map((y) => (
                <option key={y} value={y}>
                  {y}
                </option>
              ))}
            </select>
            <span className="text-xs text-slate-500">
              {formatDisplayDateDDMMYYYY(activeFilter.fromDate)} →{' '}
              {formatDisplayDateDDMMYYYY(activeFilter.toDate)}
            </span>
          </div>
        )}

        {/* Custom Date Range Controls */}
        {activeFilter.preset === 'custom' && (
          <div className="pt-2 border-t border-slate-100 space-y-2">
            <div className="flex flex-wrap items-end gap-3">
              <div>
                <label className="block text-[11px] font-bold text-slate-600 mb-1">
                  {isTa ? 'தொடக்க தேதி (From Date)' : 'From Date'}
                </label>
                <input
                  type="date"
                  value={customFrom}
                  onChange={(e) => {
                    setCustomFrom(e.target.value);
                    setDateError(null);
                  }}
                  className="px-3 py-1.5 text-xs sm:text-sm border border-slate-300 rounded-xl bg-white focus:outline-none focus:ring-2 focus:ring-primary/30"
                />
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-600 mb-1">
                  {isTa ? 'இறுதி தேதி (To Date)' : 'To Date'}
                </label>
                <input
                  type="date"
                  value={customTo}
                  onChange={(e) => {
                    setCustomTo(e.target.value);
                    setDateError(null);
                  }}
                  className="px-3 py-1.5 text-xs sm:text-sm border border-slate-300 rounded-xl bg-white focus:outline-none focus:ring-2 focus:ring-primary/30"
                />
              </div>
              <button
                type="button"
                onClick={handleApplyCustom}
                className="px-4 py-2 bg-primary hover:bg-[#c2410c] text-white rounded-xl text-xs font-bold shadow-xs cursor-pointer"
              >
                {isTa ? 'பில்டர் பயன்படுத்து' : 'Apply Filter'}
              </button>
              <button
                type="button"
                onClick={handleResetFilter}
                className="inline-flex items-center gap-1 px-3 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl text-xs font-semibold cursor-pointer"
              >
                <RotateCcw size={13} />
                <span>{isTa ? 'மீட்டமை' : 'Reset Filter'}</span>
              </button>
            </div>
            {dateError && (
              <p className="text-xs font-semibold text-red-600 flex items-center gap-1">
                <AlertCircle size={13} /> {dateError}
              </p>
            )}
          </div>
        )}
      </div>

      {/* ─── 10 DYNAMIC FINANCIAL SUMMARY CARDS ─── */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3.5">
        {/* 1. Total Sales Value */}
        <div className="bg-white rounded-xl p-4 border border-slate-100 shadow-xs">
          <div className="flex items-center justify-between mb-1.5">
            <span className="text-[11px] font-bold uppercase text-slate-500">
              {isTa ? 'மொத்த விற்பனை மதிப்பு' : 'Total Sales Value'}
            </span>
            <TrendingUp size={15} className="text-blue-600" />
          </div>
          <p className="text-xl font-extrabold text-slate-900">
            {formatInrCurrency(s.totalSalesValue)}
          </p>
          <p className="text-[11px] text-slate-400 mt-1">
            {isTa
              ? `${s.totalOrders} தகுதியான ஆர்டர்கள் (ரத்து தவிர்த்து)`
              : `${s.totalOrders} eligible orders (excl. Cancelled)`}
          </p>
        </div>

        {/* 2. Total Revenue Collected */}
        <div className="bg-white rounded-xl p-4 border border-slate-100 shadow-xs">
          <div className="flex items-center justify-between mb-1.5">
            <span className="text-[11px] font-bold uppercase text-slate-500">
              {isTa ? 'வசூலிக்கப்பட்ட வருவாய்' : 'Total Revenue Collected'}
            </span>
            <IndianRupee size={15} className="text-emerald-600" />
          </div>
          <p className="text-xl font-extrabold text-emerald-700">
            {formatInrCurrency(s.totalRevenueCollected)}
          </p>
          <p className="text-[11px] text-slate-400 mt-1">
            {isTa ? 'பணம் பெற்ற தேதி அடிப்படையில்' : 'By payment receipt date'}
          </p>
        </div>

        {/* 3. Total Costing / Expenses */}
        <div className="bg-white rounded-xl p-4 border border-slate-100 shadow-xs">
          <div className="flex items-center justify-between mb-1.5">
            <span className="text-[11px] font-bold uppercase text-slate-500">
              {isTa ? 'மொத்த செலவுகள்' : 'Total Costing / Expenses'}
            </span>
            <Receipt size={15} className="text-amber-600" />
          </div>
          <p className="text-xl font-extrabold text-amber-700">
            {formatInrCurrency(s.totalExpenses)}
          </p>
          <p className="text-[11px] text-slate-400 mt-1">
            {s.costingIsIncomplete
              ? isTa
                ? 'பகுதி செலவு பதிவு மட்டுமே'
                : 'Recorded costs only (partial)'
              : isTa
              ? 'உண்மையான பதிவான செலவுகள்'
              : 'Actual recorded costs'}
          </p>
        </div>

        {/* 4. Net Cash Surplus or Deficit */}
        <div className="bg-white rounded-xl p-4 border border-slate-100 shadow-xs">
          <div className="flex items-center justify-between mb-1.5">
            <span className="text-[11px] font-bold uppercase text-slate-500">
              {s.netCashSurplusOrDeficit >= 0
                ? isTa
                  ? 'நிகர பண உபரி'
                  : 'Net Cash Surplus'
                : isTa
                ? 'நிகர பணப் பற்றாக்குறை'
                : 'Net Cash Deficit'}
            </span>
            <Wallet
              size={15}
              className={s.netCashSurplusOrDeficit >= 0 ? 'text-emerald-600' : 'text-red-600'}
            />
          </div>
          <p
            className={`text-xl font-extrabold ${
              s.netCashSurplusOrDeficit >= 0 ? 'text-emerald-700' : 'text-red-600'
            }`}
          >
            {formatInrCurrency(s.netCashSurplusOrDeficit)}
          </p>
          <p className="text-[11px] text-slate-400 mt-1">
            {s.expensesArePaidSplitAvailable
              ? 'Collected − Paid Expenses'
              : 'Collected − Recorded Expenses'}
          </p>
        </div>

        {/* 5. Outstanding Balance (Cohort) */}
        <div className="bg-white rounded-xl p-4 border border-slate-100 shadow-xs">
          <div className="flex items-center justify-between mb-1.5">
            <span className="text-[11px] font-bold uppercase text-slate-500">
              {isTa ? 'நிலுவைத் தொகை (Cohort)' : 'Outstanding Balance'}
            </span>
            <AlertCircle size={15} className="text-red-600" />
          </div>
          <p className="text-xl font-extrabold text-red-600">
            {formatInrCurrency(s.outstandingBalanceCohort)}
          </p>
          <p className="text-[11px] text-slate-400 mt-1">
            {report.toDate
              ? `Order cohort due as of ${formatDisplayDateDDMMYYYY(report.toDate)}`
              : 'Selected order cohort due'}
          </p>
        </div>

        {/* 6. Total Orders */}
        <div className="bg-white rounded-xl p-4 border border-slate-100 shadow-xs">
          <span className="text-[11px] font-bold uppercase text-slate-500 block mb-1">
            {isTa ? 'மொத்த ஆர்டர்கள்' : 'Total Orders'}
          </span>
          <p className="text-2xl font-extrabold text-slate-900">{s.totalOrders}</p>
          {s.cancelledOrdersCount > 0 && (
            <p className="text-[11px] text-slate-400 mt-0.5">
              +{s.cancelledOrdersCount} Cancelled excluded
            </p>
          )}
        </div>

        {/* 7. Fully Paid Orders */}
        <div className="bg-white rounded-xl p-4 border border-slate-100 shadow-xs">
          <span className="text-[11px] font-bold uppercase text-slate-500 block mb-1">
            {isTa ? 'முழு கட்டணம் (Paid)' : 'Fully Paid Orders'}
          </span>
          <div className="flex items-center gap-2">
            <p className="text-2xl font-extrabold text-emerald-700">{s.fullyPaidOrders}</p>
            <CheckCircle2 size={18} className="text-emerald-500" />
          </div>
        </div>

        {/* 8. Partially Paid Orders */}
        <div className="bg-white rounded-xl p-4 border border-slate-100 shadow-xs">
          <span className="text-[11px] font-bold uppercase text-slate-500 block mb-1">
            {isTa ? 'பகுதி கட்டணம் (Partial)' : 'Partially Paid Orders'}
          </span>
          <div className="flex items-center gap-2">
            <p className="text-2xl font-extrabold text-orange-600">{s.partiallyPaidOrders}</p>
            <Clock size={18} className="text-orange-500" />
          </div>
        </div>

        {/* 9. Unpaid Orders */}
        <div className="bg-white rounded-xl p-4 border border-slate-100 shadow-xs">
          <span className="text-[11px] font-bold uppercase text-slate-500 block mb-1">
            {isTa ? 'கட்டணமில்லா (Unpaid)' : 'Unpaid Orders'}
          </span>
          <p className="text-2xl font-extrabold text-red-600">{s.unpaidOrders}</p>
        </div>

        {/* 10. Total Payment Transactions */}
        <div className="bg-white rounded-xl p-4 border border-slate-100 shadow-xs">
          <span className="text-[11px] font-bold uppercase text-slate-500 block mb-1">
            {isTa ? 'கட்டணப் பரிவர்த்தனைகள்' : 'Payment Transactions'}
          </span>
          <div className="flex items-center gap-2">
            <p className="text-2xl font-extrabold text-indigo-700">
              {s.totalPaymentTransactions}
            </p>
            <CreditCard size={18} className="text-indigo-500" />
          </div>
        </div>
      </div>

      {/* Costing Transparency Notice */}
      {(s.costingIsIncomplete || s.grossProfitOnCostedOrders !== null) && (
        <div className="bg-amber-50/80 border border-amber-200 rounded-2xl p-3.5 text-xs text-amber-900 flex items-start gap-2.5">
          <Info size={16} className="text-amber-700 flex-shrink-0 mt-0.5" />
          <div className="space-y-1">
            {s.grossProfitOnCostedOrders !== null && (
              <p className="font-bold">
                Gross Profit on Costed Orders ({s.costedOrdersCount} order-linked costs):{' '}
                {formatInrCurrency(s.grossProfitOnCostedOrders)}
              </p>
            )}
            {s.missingCostingNotes.map((msg, i) => (
              <p key={i}>{msg}</p>
            ))}
          </div>
        </div>
      )}

      {/* ─── RESPONSIVE CHARTS SECTION ─── */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 print:hidden">
        {/* Chart 1: Sales, Revenue Collected, Expenses & Cash Surplus Trend */}
        <div className="lg:col-span-2 bg-white rounded-2xl border border-slate-100 p-4 sm:p-5 shadow-xs space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-bold text-slate-900">
                {isTa
                  ? 'விற்பனை, வசூல், செலவு & பண உபரி போக்கு'
                  : 'Sales, Collected Revenue, Expenses & Cash Surplus Trend'}
              </h3>
              <p className="text-[11px] text-slate-500">
                {isTa ? report.periodLabelTa : report.periodLabelEn}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-3 text-[11px] font-semibold">
              <span className="inline-flex items-center gap-1 text-blue-700">
                <span className="w-2.5 h-2.5 rounded-xs bg-blue-500" />
                {isTa ? 'விற்பனை' : 'Sales'}
              </span>
              <span className="inline-flex items-center gap-1 text-emerald-700">
                <span className="w-2.5 h-2.5 rounded-xs bg-emerald-500" />
                {isTa ? 'வசூல்' : 'Collected'}
              </span>
              <span className="inline-flex items-center gap-1 text-amber-700">
                <span className="w-2.5 h-2.5 rounded-xs bg-amber-500" />
                {isTa ? 'செலவு' : 'Expenses'}
              </span>
              <span className="inline-flex items-center gap-1 text-indigo-700">
                <span className="w-2.5 h-0.5 bg-indigo-600" />
                {isTa ? 'பண உபரி' : 'Cash Surplus'}
              </span>
            </div>
          </div>

          {chartPoints.length === 0 ? (
            <div className="h-44 flex items-center justify-center text-xs text-slate-400">
              {isTa ? 'தரவுகள் இல்லை' : 'No activity in selected range'}
            </div>
          ) : (
            <div className="w-full overflow-x-auto">
              <svg
                viewBox={`0 0 ${Math.max(520, chartPoints.length * 46)} 200`}
                className="w-full h-48 min-w-[420px]"
                role="img"
                aria-label="Revenue trend chart"
              >
                {/* Baseline */}
                <line x1="20" y1="160" x2={Math.max(500, chartPoints.length * 46 - 10)} y2="160" stroke="#E2E8F0" strokeWidth="1" />
                <line x1="20" y1="85" x2={Math.max(500, chartPoints.length * 46 - 10)} y2="85" stroke="#F1F5F9" strokeDasharray="3,3" strokeWidth="1" />

                {chartPoints.map((pt, idx) => {
                  const baseX = 28 + idx * 44;
                  const hSales = Math.round((pt.sales / maxChartVal) * 135);
                  const hRev = Math.round((pt.revenueCollected / maxChartVal) * 135);
                  const hExp = Math.round((pt.expenses / maxChartVal) * 135);
                  return (
                    <g key={pt.key}>
                      <rect
                        x={baseX}
                        y={160 - hSales}
                        width="9"
                        height={Math.max(0, hSales)}
                        rx="2"
                        fill="#3B82F6"
                      >
                        <title>{`${pt.label} Sales: ₹${pt.sales.toLocaleString('en-IN')}`}</title>
                      </rect>
                      <rect
                        x={baseX + 10}
                        y={160 - hRev}
                        width="9"
                        height={Math.max(0, hRev)}
                        rx="2"
                        fill="#10B981"
                      >
                        <title>{`${pt.label} Collected: ₹${pt.revenueCollected.toLocaleString('en-IN')}`}</title>
                      </rect>
                      <rect
                        x={baseX + 20}
                        y={160 - hExp}
                        width="9"
                        height={Math.max(0, hExp)}
                        rx="2"
                        fill="#F59E0B"
                      >
                        <title>{`${pt.label} Expenses: ₹${pt.expenses.toLocaleString('en-IN')}`}</title>
                      </rect>
                      <text
                        x={baseX + 14}
                        y="178"
                        textAnchor="middle"
                        fontSize="9.5"
                        fill="#64748B"
                      >
                        {pt.label}
                      </text>
                    </g>
                  );
                })}

                {/* Net Cash Surplus Polyline */}
                {chartPoints.length > 1 && (
                  <polyline
                    fill="none"
                    stroke="#4F46E5"
                    strokeWidth="2"
                    points={chartPoints
                      .map((pt, idx) => {
                        const cx = 42 + idx * 44;
                        const clamped = Math.max(0, pt.cashSurplus);
                        const cy = 160 - Math.round((clamped / maxChartVal) * 135);
                        return `${cx},${cy}`;
                      })
                      .join(' ')}
                  />
                )}
              </svg>
            </div>
          )}
        </div>

        {/* Chart 2: Payment Status & Method Breakdown */}
        <div className="bg-white rounded-2xl border border-slate-100 p-4 sm:p-5 shadow-xs space-y-4">
          <div>
            <h3 className="text-sm font-bold text-slate-900 mb-2.5">
              {isTa ? 'கட்டண நிலை பகிர்வு (Cohort)' : 'Payment Status Distribution'}
            </h3>
            <div className="space-y-2">
              {report.statusDistribution.map((item) => {
                const pct =
                  s.totalOrders > 0 ? Math.round((item.count / s.totalOrders) * 100) : 0;
                const barColor =
                  item.status === 'Paid'
                    ? 'bg-emerald-500'
                    : item.status === 'Partially Paid'
                    ? 'bg-orange-500'
                    : 'bg-red-500';
                return (
                  <div key={item.status} className="space-y-1">
                    <div className="flex justify-between text-xs">
                      <span className="font-semibold text-slate-700">
                        {getPaymentStatusLabel(item.status, lang)}
                      </span>
                      <span className="font-bold text-slate-900">
                        {item.count} ({pct}%)
                      </span>
                    </div>
                    <div className="w-full h-2 bg-slate-100 rounded-full overflow-hidden">
                      <div
                        className={`h-full rounded-full ${barColor}`}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="pt-3 border-t border-slate-100">
            <h3 className="text-sm font-bold text-slate-900 mb-2.5">
              {isTa ? 'கட்டண முறை வாரியான வசூல்' : 'Payment Method Breakdown'}
            </h3>
            {report.methodBreakdown.length === 0 ? (
              <p className="text-xs text-slate-400">
                {isTa ? 'பரிவர்த்தனைகள் இல்லை' : 'No payments collected in period'}
              </p>
            ) : (
              <div className="space-y-2">
                {report.methodBreakdown.map((m) => (
                  <div key={m.method} className="space-y-1">
                    <div className="flex justify-between text-xs">
                      <span className="font-semibold text-slate-700">
                        {m.method} ({m.count})
                      </span>
                      <span className="font-bold text-slate-900">
                        {formatInrCurrency(m.amount)} ({m.percentage}%)
                      </span>
                    </div>
                    <div className="w-full h-1.5 bg-slate-100 rounded-full overflow-hidden">
                      <div
                        className="h-full rounded-full bg-primary"
                        style={{ width: `${m.percentage}%` }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* ─── DETAILED REVENUE STATEMENT VIEWS & SEARCH ─── */}
      <div className="space-y-3">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          {/* Tabs */}
          <div className="flex flex-wrap gap-1.5 bg-slate-100 p-1 rounded-xl w-fit">
            <button
              type="button"
              onClick={() => setActiveTab('sales')}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-bold cursor-pointer transition-all ${
                activeTab === 'sales'
                  ? 'bg-white text-primary shadow-2xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {isTa
                ? `ஆர்டர் & விற்பனை (${filteredSalesRows.length})`
                : `Sales Cohort Orders (${filteredSalesRows.length})`}
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('payments')}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-bold cursor-pointer transition-all ${
                activeTab === 'payments'
                  ? 'bg-white text-primary shadow-2xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {isTa
                ? `கட்டண வரவுகள் (${filteredPaymentRows.length})`
                : `Payment Receipts (${filteredPaymentRows.length})`}
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('expenses')}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-bold cursor-pointer transition-all ${
                activeTab === 'expenses'
                  ? 'bg-white text-primary shadow-2xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {isTa
                ? `செலவுகள் & கொள்முதல் (${filteredExpenseRows.length})`
                : `Expenses & Purchases (${filteredExpenseRows.length})`}
            </button>
          </div>

          {/* Search & Method Filter (never mutates period filter) */}
          <div className="flex flex-wrap gap-2 print:hidden">
            <div className="relative">
              <Search
                size={15}
                className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400"
              />
              <input
                type="text"
                placeholder={isTa ? 'தேடு (பெயர் / எண் / குறிப்பு)...' : 'Search statement records…'}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="w-56 sm:w-64 pl-9 pr-3 py-1.5 bg-white border border-slate-200 rounded-xl text-xs sm:text-sm focus:outline-none focus:ring-2 focus:ring-primary/40"
              />
            </div>

            {activeTab === 'payments' && (
              <select
                value={methodFilter}
                onChange={(e) => setMethodFilter(e.target.value)}
                className="px-3 py-1.5 bg-white border border-slate-200 rounded-xl text-xs sm:text-sm focus:outline-none focus:ring-2 focus:ring-primary/40"
              >
                <option value="all">{isTa ? 'அனைத்து முறைகள்' : 'All Methods'}</option>
                {SUPPORTED_PAYMENT_METHODS.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>

        {/* Table Container with Horizontal Scroll */}
        <div className="bg-white rounded-xl shadow-sm border border-slate-100 overflow-hidden">
          {loading ? (
            <div className="py-12 text-center text-sm text-slate-400">
              {isTa ? 'நிதி தரவுகள் ஏற்றப்படுகிறது...' : 'Loading financial statement…'}
            </div>
          ) : activeTab === 'sales' ? (
            <div className="overflow-x-auto">
              <table className="w-full text-xs sm:text-sm">
                <thead className="bg-slate-50 border-b border-slate-100">
                  <tr>
                    <th className="px-4 py-3 text-left font-semibold text-slate-600">
                      <button
                        type="button"
                        onClick={() => toggleSort('date')}
                        className="inline-flex items-center gap-1 cursor-pointer hover:text-primary"
                      >
                        {isTa ? 'ஆர்டர் தேதி' : 'Created Date'} <ArrowUpDown size={12} />
                      </button>
                    </th>
                    <th className="px-4 py-3 text-left font-semibold text-slate-600">
                      {isTa ? 'ஆர்டர் எண்' : 'Order No'}
                    </th>
                    <th className="px-4 py-3 text-left font-semibold text-slate-600">
                      <button
                        type="button"
                        onClick={() => toggleSort('name')}
                        className="inline-flex items-center gap-1 cursor-pointer hover:text-primary"
                      >
                        {isTa ? 'வாடிக்கையாளர்' : 'Customer'} <ArrowUpDown size={12} />
                      </button>
                    </th>
                    <th className="px-4 py-3 text-right font-semibold text-slate-600">
                      <button
                        type="button"
                        onClick={() => toggleSort('amount')}
                        className="inline-flex items-center gap-1 cursor-pointer hover:text-primary"
                      >
                        {isTa ? 'ஆர்டர் மதிப்பு' : 'Order Value'} <ArrowUpDown size={12} />
                      </button>
                    </th>
                    <th className="px-4 py-3 text-right font-semibold text-slate-600">
                      {isTa ? 'பெறப்பட்டது' : 'Paid (Period / Cohort)'}
                    </th>
                    <th className="px-4 py-3 text-left font-semibold text-slate-600">
                      {isTa ? 'முறை' : 'Method'}
                    </th>
                    <th className="px-4 py-3 text-right font-semibold text-slate-600">
                      {isTa ? 'செலவு' : 'Costing'}
                    </th>
                    <th className="px-4 py-3 text-right font-semibold text-slate-600">
                      {isTa ? 'மீதம்' : 'Balance Due'}
                    </th>
                    <th className="px-4 py-3 text-center font-semibold text-slate-600">
                      {isTa ? 'கட்டண நிலை' : 'Payment Status'}
                    </th>
                    <th className="px-4 py-3 text-center font-semibold text-slate-600">
                      {isTa ? 'ஆர்டர் நிலை' : 'Order Status'}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredSalesRows.length === 0 ? (
                    <tr>
                      <td colSpan={10} className="px-4 py-10 text-center text-slate-400">
                        {isTa ? 'இந்த தேதிகளில் ஆர்டர்கள் இல்லை.' : 'No orders found in selected period.'}
                      </td>
                    </tr>
                  ) : (
                    filteredSalesRows.map((row) => (
                      <tr key={row.orderId} className="hover:bg-slate-50">
                        <td className="px-4 py-3 whitespace-nowrap text-slate-700">
                          <span className="font-medium block">
                            {formatDisplayDateDDMMYYYY(row.createdDate)}
                          </span>
                          <span className="text-[11px] text-slate-400">
                            Event: {formatDisplayDateDDMMYYYY(row.eventDate)}
                          </span>
                        </td>
                        <td className="px-4 py-3 font-mono font-bold text-primary whitespace-nowrap">
                          {row.orderNumber}
                        </td>
                        <td className="px-4 py-3">
                          <span className="font-semibold text-slate-900 block">
                            {row.customerName}
                          </span>
                          <span className="text-[11px] text-slate-400">{row.mobile}</span>
                        </td>
                        <td className="px-4 py-3 text-right font-bold text-slate-900 whitespace-nowrap">
                          {formatInrCurrency(row.orderValue)}
                        </td>
                        <td className="px-4 py-3 text-right font-semibold text-emerald-700 whitespace-nowrap">
                          {formatInrCurrency(row.paidInPeriod)}
                          {row.paidUpToEndDate !== row.paidInPeriod && (
                            <span className="block text-[10px] text-slate-400 font-normal">
                              Total paid: {formatInrCurrency(row.paidUpToEndDate)}
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-xs text-slate-600">
                          {row.paymentMethodsSummary}
                        </td>
                        <td className="px-4 py-3 text-right text-slate-600 whitespace-nowrap">
                          {row.linkedCost !== null ? formatInrCurrency(row.linkedCost) : '—'}
                        </td>
                        <td className="px-4 py-3 text-right font-bold text-red-600 whitespace-nowrap">
                          {formatInrCurrency(row.balanceDueAsOfEndDate)}
                        </td>
                        <td className="px-4 py-3 text-center">
                          <span
                            className={`inline-flex px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                              PAYMENT_STATUS_BADGE_CLASSES[row.paymentStatusAsOfEndDate]
                            }`}
                          >
                            {getPaymentStatusLabel(row.paymentStatusAsOfEndDate, lang)}
                          </span>
                        </td>
                        <td className="px-4 py-3 text-center">
                          <span className="inline-flex px-2 py-0.5 rounded-full text-[11px] font-medium bg-slate-100 text-slate-700">
                            {row.orderStatus}
                          </span>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          ) : activeTab === 'payments' ? (
            <div className="overflow-x-auto">
              <table className="w-full text-xs sm:text-sm">
                <thead className="bg-slate-50 border-b border-slate-100">
                  <tr>
                    <th className="px-4 py-3 text-left font-semibold text-slate-600">
                      <button
                        type="button"
                        onClick={() => toggleSort('date')}
                        className="inline-flex items-center gap-1 cursor-pointer hover:text-primary"
                      >
                        {isTa ? 'பணம் பெற்ற தேதி' : 'Receipt Date'} <ArrowUpDown size={12} />
                      </button>
                    </th>
                    <th className="px-4 py-3 text-left font-semibold text-slate-600">
                      {isTa ? 'ஆர்டர் எண்' : 'Order No'}
                    </th>
                    <th className="px-4 py-3 text-left font-semibold text-slate-600">
                      {isTa ? 'வாடிக்கையாளர்' : 'Customer'}
                    </th>
                    <th className="px-4 py-3 text-left font-semibold text-slate-600">
                      {isTa ? 'முறை & Ref' : 'Method & Ref'}
                    </th>
                    <th className="px-4 py-3 text-right font-semibold text-slate-600">
                      <button
                        type="button"
                        onClick={() => toggleSort('amount')}
                        className="inline-flex items-center gap-1 cursor-pointer hover:text-primary"
                      >
                        {isTa ? 'பெறப்பட்ட தொகை' : 'Payment Received'} <ArrowUpDown size={12} />
                      </button>
                    </th>
                    <th className="px-4 py-3 text-right font-semibold text-slate-600">
                      {isTa ? 'மொத்த ஆர்டர் மதிப்பு' : 'Order Total'}
                    </th>
                    <th className="px-4 py-3 text-right font-semibold text-slate-600">
                      {isTa ? 'மீதம்' : 'Order Balance'}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredPaymentRows.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="px-4 py-10 text-center text-slate-400">
                        {isTa ? 'கட்டணப் பரிவர்த்தனைகள் இல்லை.' : 'No payment receipts in selected date range.'}
                      </td>
                    </tr>
                  ) : (
                    filteredPaymentRows.map((p) => (
                      <tr key={p.paymentId} className="hover:bg-slate-50">
                        <td className="px-4 py-3 whitespace-nowrap text-slate-700 font-medium">
                          {formatDisplayDateDDMMYYYY(p.paymentDate)}
                        </td>
                        <td className="px-4 py-3 whitespace-nowrap">
                          <span className="font-mono font-bold text-primary">{p.orderNumber}</span>
                          {p.isFromEarlierOrder && (
                            <span className="ml-1.5 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-blue-50 text-blue-700 border border-blue-200">
                              Earlier Order
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3">
                          <span className="font-semibold text-slate-900 block">
                            {p.customerName}
                          </span>
                          <span className="text-[11px] text-slate-400">{p.mobile}</span>
                        </td>
                        <td className="px-4 py-3">
                          <span className="inline-flex px-2 py-0.5 rounded-md text-xs font-medium bg-slate-100 text-slate-700">
                            {p.method}
                          </span>
                          {(p.transactionRef || p.note) && (
                            <p className="text-[11px] text-slate-500 mt-0.5">
                              {p.transactionRef ? `Ref: ${p.transactionRef}` : p.note}
                            </p>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right font-extrabold text-emerald-700 whitespace-nowrap">
                          +{formatInrCurrency(p.amount)}
                        </td>
                        <td className="px-4 py-3 text-right text-slate-700 whitespace-nowrap">
                          {formatInrCurrency(p.orderValue)}
                        </td>
                        <td className="px-4 py-3 text-right font-semibold text-slate-800 whitespace-nowrap">
                          {formatInrCurrency(p.orderBalanceDue)}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs sm:text-sm">
                <thead className="bg-slate-50 border-b border-slate-100">
                  <tr>
                    <th className="px-4 py-3 text-left font-semibold text-slate-600">
                      {isTa ? 'தேதி' : 'Date'}
                    </th>
                    <th className="px-4 py-3 text-left font-semibold text-slate-600">
                      {isTa ? 'ஆவண எண்' : 'Document / Ref'}
                    </th>
                    <th className="px-4 py-3 text-left font-semibold text-slate-600">
                      {isTa ? 'வகை' : 'Category'}
                    </th>
                    <th className="px-4 py-3 text-left font-semibold text-slate-600">
                      {isTa ? 'விவரம் / விற்பனையாளர்' : 'Description & Vendor'}
                    </th>
                    <th className="px-4 py-3 text-center font-semibold text-slate-600">
                      {isTa ? 'நிலை' : 'Status'}
                    </th>
                    <th className="px-4 py-3 text-right font-semibold text-slate-600">
                      {isTa ? 'தொகை' : 'Amount'}
                    </th>
                    <th className="px-4 py-3 text-right font-semibold text-slate-600 print:hidden">
                      {isTa ? 'செயல்' : 'Action'}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredExpenseRows.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="px-4 py-10 text-center text-slate-400">
                        {isTa
                          ? 'இந்த காலத்தில் செலவுகள் எதுவும் பதிவாகவில்லை.'
                          : 'No purchase documents or business expenses recorded in this period.'}
                      </td>
                    </tr>
                  ) : (
                    filteredExpenseRows.map((exp) => (
                      <tr key={exp.id} className="hover:bg-slate-50">
                        <td className="px-4 py-3 whitespace-nowrap text-slate-700 font-medium">
                          {formatDisplayDateDDMMYYYY(exp.expenseDate)}
                        </td>
                        <td className="px-4 py-3 font-mono text-xs text-slate-700 whitespace-nowrap">
                          {exp.documentNumber || (exp.orderNumber ? `ORD: ${exp.orderNumber}` : 'MANUAL')}
                        </td>
                        <td className="px-4 py-3">
                          <span className="inline-flex px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-50 text-amber-800 border border-amber-200">
                            {exp.category}
                          </span>
                        </td>
                        <td className="px-4 py-3">
                          <span className="font-semibold text-slate-900 block">{exp.title}</span>
                          {exp.vendorName && (
                            <span className="text-[11px] text-slate-500">Vendor: {exp.vendorName}</span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-center">
                          <span
                            className={`inline-flex px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                              exp.paymentStatus === 'Paid'
                                ? 'bg-green-100 text-green-800'
                                : 'bg-slate-100 text-slate-700'
                            }`}
                          >
                            {exp.paymentStatus}
                          </span>
                        </td>
                        <td className="px-4 py-3 text-right font-bold text-amber-700 whitespace-nowrap">
                          {formatInrCurrency(exp.amount)}
                        </td>
                        <td className="px-4 py-3 text-right print:hidden">
                          {exp.source === 'manual' ? (
                            <button
                              type="button"
                              onClick={() => handleDeleteExpense(exp.id)}
                              title="Delete expense"
                              className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-lg cursor-pointer"
                            >
                              <Trash2 size={14} />
                            </button>
                          ) : (
                            <span className="text-[11px] text-slate-400">Purchase List</span>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      {/* ─── RECORD BUSINESS EXPENSE MODAL ─── */}
      {showExpenseModal && (
        <div className="fixed inset-0 z-[150] flex items-center justify-center p-4">
          <div
            className="fixed inset-0 bg-slate-900/50 backdrop-blur-xs"
            onClick={() => setShowExpenseModal(false)}
          />
          <div className="relative bg-white rounded-2xl shadow-2xl w-full max-w-md p-6 z-10 border border-slate-100">
            <div className="flex items-center justify-between pb-3 mb-4 border-b border-slate-100">
              <h3 className="text-base font-bold text-slate-900">
                {isTa ? 'வணிகச் செலவைப் பதிவு செய்' : 'Record Business Expense'}
              </h3>
              <button
                type="button"
                onClick={() => setShowExpenseModal(false)}
                className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            {expError && (
              <div className="mb-3 bg-red-50 border border-red-200 text-red-700 text-xs rounded-xl p-2.5 flex items-center gap-2">
                <AlertCircle size={14} /> <span>{expError}</span>
              </div>
            )}

            <form onSubmit={handleSaveExpense} className="space-y-3 text-xs sm:text-sm">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">
                    {isTa ? 'செலவு தேதி *' : 'Expense Date *'}
                  </label>
                  <input
                    type="date"
                    value={expDate}
                    onChange={(e) => setExpDate(e.target.value)}
                    required
                    className="w-full px-3 py-2 border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-primary/30"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">
                    {isTa ? 'வகை *' : 'Category *'}
                  </label>
                  <select
                    value={expCat}
                    onChange={(e) => setExpCat(e.target.value as ExpenseCategory)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-xl bg-white focus:outline-none focus:ring-2 focus:ring-primary/30"
                  >
                    {EXPENSE_CATEGORIES.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  {isTa ? 'செலவு விவரம் *' : 'Description / Title *'}
                </label>
                <input
                  type="text"
                  value={expTitle}
                  onChange={(e) => setExpTitle(e.target.value)}
                  placeholder="e.g., Cooking staff wages / Tempo transport"
                  required
                  className="w-full px-3 py-2 border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-primary/30"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">
                    {isTa ? 'தொகை (₹) *' : 'Amount (₹) *'}
                  </label>
                  <input
                    type="number"
                    min="1"
                    step="0.01"
                    value={expAmount}
                    onChange={(e) => setExpAmount(e.target.value)}
                    placeholder="0.00"
                    required
                    className="w-full px-3 py-2 border border-slate-300 rounded-xl font-bold focus:outline-none focus:ring-2 focus:ring-primary/30"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">
                    {isTa ? 'ஆர்டர் எண் (விருப்பம்)' : 'Linked Order No (Optional)'}
                  </label>
                  <input
                    type="text"
                    value={expOrderNum}
                    onChange={(e) => setExpOrderNum(e.target.value)}
                    placeholder="ORD-0001"
                    className="w-full px-3 py-2 border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-primary/30"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">
                    {isTa ? 'நிலை' : 'Status'}
                  </label>
                  <select
                    value={expStatus}
                    onChange={(e) => setExpStatus(e.target.value as 'Paid' | 'Incurred')}
                    className="w-full px-3 py-2 border border-slate-300 rounded-xl bg-white"
                  >
                    <option value="Paid">Paid</option>
                    <option value="Incurred">Incurred (Due)</option>
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">
                    {isTa ? 'கட்டண முறை' : 'Payment Method'}
                  </label>
                  <select
                    value={expMethod}
                    onChange={(e) => setExpMethod(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-xl bg-white"
                  >
                    {SUPPORTED_PAYMENT_METHODS.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  {isTa ? 'விற்பனையாளர் (Vendor - விருப்பம்)' : 'Vendor / Supplier (Optional)'}
                </label>
                <input
                  type="text"
                  value={expVendor}
                  onChange={(e) => setExpVendor(e.target.value)}
                  placeholder="Optional vendor or worker name"
                  className="w-full px-3 py-2 border border-slate-300 rounded-xl"
                />
              </div>

              <div className="flex gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={() => setShowExpenseModal(false)}
                  className="flex-1 py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl font-semibold cursor-pointer"
                >
                  {isTa ? 'ரத்து' : 'Cancel'}
                </button>
                <button
                  type="submit"
                  disabled={savingExp}
                  className="flex-1 py-2.5 bg-primary hover:bg-[#c2410c] text-white rounded-xl font-bold cursor-pointer disabled:opacity-60"
                >
                  {savingExp ? (isTa ? 'சேமிக்கிறது...' : 'Saving…') : isTa ? 'சேமி' : 'Save Expense'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
