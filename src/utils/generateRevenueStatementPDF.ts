/**
 * generateRevenueStatementPDF — Generates a professional A4 Revenue & Financial Statement PDF
 * matching visible dashboard figures for the currently selected date range, including:
 * - Logo, business name, generation timestamp (Asia/Kolkata)
 * - From Date / To Date (`DD-MM-YYYY`)
 * - 10 Dynamic Summary KPIs
 * - Order Cohort Sales Table (non-double-counted)
 * - Payment Transactions Table (receipt-date basis)
 * - Recorded Expenses Table (actual recorded costs only)
 * - Reporting Calculation Definitions & Costing Transparency Note
 * - System-generated notice on every page
 */
import jsPDF from 'jspdf';
import logoImg from '../assets/LOGO.png';
import { siteConfig, getBusinessName } from '../config/site';
import {
  formatDisplayDateDDMMYYYY,
  formatDisplayTimeKolkata,
} from '../services/revenueService';
import type { RevenueStatementReport } from '../types/revenue';
import {
  BRAND_COLORS,
  PAGE_GEOMETRY,
  drawFittedText,
  ensureFontsReady,
  loadImage,
  renderCompactDocumentHeader,
  renderDecorativePageFrame,
  renderDocumentFooter,
  renderDocumentHeader,
  roundRect,
  wrapCanvasText,
} from './documentHeaderFooter';

function formatInr(amount: number): string {
  const num = Number(amount) || 0;
  const sign = num < 0 ? '-' : '';
  return `${sign}₹ ${Math.abs(num).toLocaleString('en-IN')}`;
}

export async function generateRevenueStatementPDF(
  report: RevenueStatementReport,
  lang: 'en' | 'ta' = 'en'
): Promise<void> {
  await ensureFontsReady();

  const isTa = lang === 'ta';
  const logo = await loadImage(logoImg);
  const bizName = getBusinessName(isTa ? 'ta' : 'en');

  const PAGE_WIDTH = PAGE_GEOMETRY.PAGE_WIDTH;
  const PAGE_HEIGHT = PAGE_GEOMETRY.PAGE_HEIGHT;
  const MARGIN_X = PAGE_GEOMETRY.MARGIN_X;
  const CONTENT_W = PAGE_GEOMETRY.CONTENT_WIDTH;
  const MAX_BOTTOM_Y = PAGE_HEIGHT - 98;

  const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const canvas = document.createElement('canvas');
  canvas.width = PAGE_WIDTH;
  canvas.height = PAGE_HEIGHT;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable');

  const pages: HTMLCanvasElement[] = [];

  const newPage = (pageIndex: number) => {
    const c = document.createElement('canvas');
    c.width = PAGE_WIDTH;
    c.height = PAGE_HEIGHT;
    const cctx = c.getContext('2d')!;
    cctx.fillStyle = '#FFFFFF';
    cctx.fillRect(0, 0, PAGE_WIDTH, PAGE_HEIGHT);
    renderDecorativePageFrame(cctx, PAGE_WIDTH, PAGE_HEIGHT);

    let y = 48;
    const fromLabel = report.fromDate ? formatDisplayDateDDMMYYYY(report.fromDate) : 'All Time';
    const toLabel = report.toDate ? formatDisplayDateDDMMYYYY(report.toDate) : 'All Time';
    const docNum =
      report.fromDate && report.toDate ? `${fromLabel} – ${toLabel}` : 'ALL TIME';

    if (pageIndex === 0) {
      y = renderDocumentHeader({
        ctx: cctx,
        pageWidth: PAGE_WIDTH,
        y: 48,
        headerHeight: 140,
        language: lang,
        logo,
        bizName,
        title: isTa ? 'வருவாய் & நிதி அறிக்கை (REVENUE STATEMENT)' : 'REVENUE & FINANCIAL STATEMENT',
        subtitle: isTa
          ? `அறிக்கை காலம்: ${report.periodLabelTa}`
          : `Reporting Period: ${report.periodLabelEn}`,
        badgeType: isTa ? 'வருவாய் அறிக்கை' : 'REVENUE STATEMENT',
        docNumber: docNum,
        statusOrDateLabel: `IST: ${formatDisplayTimeKolkata(report.generatedAtIso)}`,
        contactText: `Ph: +91 ${siteConfig.whatsappNumber}  •  Kanchipuram, Tamil Nadu`,
      });
    } else {
      y = renderCompactDocumentHeader({
        ctx: cctx,
        pageWidth: PAGE_WIDTH,
        y: 48,
        language: lang,
        logo,
        bizName,
        title: isTa ? 'வருவாய் & நிதி அறிக்கை' : 'REVENUE & FINANCIAL STATEMENT',
        docNumber: docNum,
      });
    }

    pages.push(c);
    return { ctx: cctx, y };
  };

  let cur = newPage(0);
  const ensureSpace = (neededH: number) => {
    if (cur.y + neededH > MAX_BOTTOM_Y) {
      cur = newPage(pages.length);
    }
  };

  // ─── PERIOD & METADATA STRIP ──────────────────────────────────────────────
  const fromStr = report.fromDate ? formatDisplayDateDDMMYYYY(report.fromDate) : (isTa ? 'ஆரம்பம் முதல்' : 'Beginning');
  const toStr = report.toDate ? formatDisplayDateDDMMYYYY(report.toDate) : (isTa ? 'இன்று வரை' : 'Present');

  cur.ctx.fillStyle = BRAND_COLORS.primaryLight;
  roundRect(cur.ctx, MARGIN_X, cur.y, CONTENT_W, 44, 8);
  cur.ctx.fill();
  cur.ctx.strokeStyle = BRAND_COLORS.borderWarm;
  cur.ctx.lineWidth = 1;
  cur.ctx.stroke();

  cur.ctx.font = 'bold 12px "Noto Sans Tamil", "Inter", sans-serif';
  cur.ctx.fillStyle = BRAND_COLORS.primaryDark;
  cur.ctx.fillText(
    isTa
      ? `தொடக்க தேதி (From): ${fromStr}    |    இறுதி தேதி (To): ${toStr}    |    நேர மண்டலம்: Asia/Kolkata (IST)`
      : `From Date: ${fromStr}    |    To Date: ${toStr}    |    Timezone: Asia/Kolkata (IST)    |    Generated: ${formatDisplayTimeKolkata(report.generatedAtIso)}`,
    MARGIN_X + 16,
    cur.y + 27
  );
  cur.y += 58;

  // ─── 10 FINANCIAL SUMMARY CARDS (2 ROWS x 5 COLS) ─────────────────────────
  const s = report.summary;
  const kpiCards: Array<{ label: string; value: string; accent: string; sub?: string }> = [
    {
      label: isTa ? 'மொத்த விற்பனை மதிப்பு' : 'Total Sales Value',
      value: formatInr(s.totalSalesValue),
      accent: '#2563EB',
      sub: isTa ? 'ரத்து தவிர்த்து' : 'Excl. Cancelled',
    },
    {
      label: isTa ? 'வசூலிக்கப்பட்ட வருவாய்' : 'Total Revenue Collected',
      value: formatInr(s.totalRevenueCollected),
      accent: '#16A34A',
      sub: isTa ? 'கட்டணத் தேதி அடிப்படை' : 'Receipt Date Basis',
    },
    {
      label: isTa ? 'மொத்த செலவுகள்' : 'Total Costing / Expenses',
      value: formatInr(s.totalExpenses),
      accent: '#D97706',
      sub: isTa ? 'பதிவான செலவுகள்' : 'Recorded Costs Only',
    },
    {
      label: isTa ? 'நிகர பண உபரி / பற்றாக்குறை' : 'Net Cash Surplus / Deficit',
      value: formatInr(s.netCashSurplusOrDeficit),
      accent: s.netCashSurplusOrDeficit >= 0 ? '#059669' : '#DC2626',
      sub: isTa ? 'வசூல் − செலவு' : 'Collected − Expenses',
    },
    {
      label: isTa ? 'நிலுவைத் தொகை (Cohort)' : 'Outstanding Balance',
      value: formatInr(s.outstandingBalanceCohort),
      accent: '#DC2626',
      sub: isTa ? 'தேர்ந்தெடுத்த ஆர்டர் குழு' : 'Selected Order Cohort',
    },
    {
      label: isTa ? 'மொத்த ஆர்டர்கள்' : 'Total Orders',
      value: String(s.totalOrders),
      accent: '#1E293B',
    },
    {
      label: isTa ? 'முழு கட்டணம் (Paid)' : 'Fully Paid Orders',
      value: String(s.fullyPaidOrders),
      accent: '#16A34A',
    },
    {
      label: isTa ? 'பகுதி கட்டணம் (Partial)' : 'Partially Paid Orders',
      value: String(s.partiallyPaidOrders),
      accent: '#EA580C',
    },
    {
      label: isTa ? 'கட்டணமில்லா (Unpaid)' : 'Unpaid Orders',
      value: String(s.unpaidOrders),
      accent: '#DC2626',
    },
    {
      label: isTa ? 'கட்டணப் பரிவர்த்தனைகள்' : 'Payment Transactions',
      value: String(s.totalPaymentTransactions),
      accent: '#4F46E5',
    },
  ];

  const cardGap = 12;
  const cardW = (CONTENT_W - cardGap * 4) / 5;
  const cardH = 82;

  for (let i = 0; i < kpiCards.length; i++) {
    const col = i % 5;
    const row = Math.floor(i / 5);
    const cx = MARGIN_X + col * (cardW + cardGap);
    const cy = cur.y + row * (cardH + 12);
    const card = kpiCards[i];

    cur.ctx.fillStyle = BRAND_COLORS.cardBg;
    roundRect(cur.ctx, cx, cy, cardW, cardH, 8);
    cur.ctx.fill();
    cur.ctx.strokeStyle = BRAND_COLORS.border;
    cur.ctx.lineWidth = 1;
    cur.ctx.stroke();

    cur.ctx.fillStyle = card.accent;
    cur.ctx.fillRect(cx, cy + 8, 4, cardH - 16);

    drawFittedText(
      cur.ctx,
      card.label,
      cx + 12,
      cy + 24,
      cardW - 18,
      10.5,
      8.5,
      '"Noto Sans Tamil", "Inter", sans-serif',
      'bold',
      BRAND_COLORS.textMuted,
      'left'
    );

    drawFittedText(
      cur.ctx,
      card.value,
      cx + 12,
      cy + 52,
      cardW - 18,
      18,
      12,
      '"Inter", "Noto Sans Tamil", sans-serif',
      'bold',
      BRAND_COLORS.textDark,
      'left'
    );

    if (card.sub) {
      drawFittedText(
        cur.ctx,
        card.sub,
        cx + 12,
        cy + 71,
        cardW - 18,
        9.5,
        8,
        '"Noto Sans Tamil", "Inter", sans-serif',
        'normal',
        BRAND_COLORS.textSubtle,
        'left'
      );
    }
  }
  cur.y += cardH * 2 + 34;

  // Helper to render structured canvas tables safely across pages
  const drawSectionTable = (
    sectionTitle: string,
    columns: Array<{ header: string; width: number; align?: 'left' | 'right' | 'center' }>,
    rows: string[][],
    emptyMsg: string
  ) => {
    ensureSpace(120);

    cur.ctx.fillStyle = BRAND_COLORS.darkNavy;
    cur.ctx.fillRect(MARGIN_X, cur.y, CONTENT_W, 30);
    cur.ctx.fillStyle = '#FFFFFF';
    cur.ctx.font = 'bold 12px "Noto Sans Tamil", "Inter", sans-serif';
    cur.ctx.fillText(sectionTitle, MARGIN_X + 14, cur.y + 20);
    cur.y += 30;

    const drawHeaderRow = () => {
      cur.ctx.fillStyle = BRAND_COLORS.primary;
      cur.ctx.fillRect(MARGIN_X, cur.y, CONTENT_W, 32);
      let hx = MARGIN_X;
      cur.ctx.fillStyle = '#FFFFFF';
      cur.ctx.font = 'bold 11px "Noto Sans Tamil", "Inter", sans-serif';
      columns.forEach((col) => {
        if (col.align === 'right') {
          cur.ctx.textAlign = 'right';
          cur.ctx.fillText(col.header, hx + col.width - 10, cur.y + 21);
        } else if (col.align === 'center') {
          cur.ctx.textAlign = 'center';
          cur.ctx.fillText(col.header, hx + col.width / 2, cur.y + 21);
        } else {
          cur.ctx.textAlign = 'left';
          cur.ctx.fillText(col.header, hx + 10, cur.y + 21);
        }
        hx += col.width;
      });
      cur.ctx.textAlign = 'left';
      cur.y += 32;
    };

    drawHeaderRow();

    if (rows.length === 0) {
      cur.ctx.fillStyle = '#F8FAFC';
      cur.ctx.fillRect(MARGIN_X, cur.y, CONTENT_W, 36);
      cur.ctx.strokeStyle = '#E2E8F0';
      cur.ctx.strokeRect(MARGIN_X, cur.y, CONTENT_W, 36);
      cur.ctx.fillStyle = BRAND_COLORS.textMuted;
      cur.ctx.font = 'italic 11.5px "Noto Sans Tamil", "Inter", sans-serif';
      cur.ctx.textAlign = 'center';
      cur.ctx.fillText(emptyMsg, PAGE_WIDTH / 2, cur.y + 23);
      cur.ctx.textAlign = 'left';
      cur.y += 50;
      return;
    }

    const rowH = 30;
    rows.forEach((vals, rIdx) => {
      if (cur.y + rowH > MAX_BOTTOM_Y) {
        cur = newPage(pages.length);
        cur.ctx.fillStyle = BRAND_COLORS.darkNavy;
        cur.ctx.fillRect(MARGIN_X, cur.y, CONTENT_W, 26);
        cur.ctx.fillStyle = '#FFFFFF';
        cur.ctx.font = 'bold 11.5px "Noto Sans Tamil", "Inter", sans-serif';
        cur.ctx.fillText(`${sectionTitle} (${isTa ? 'தொடர்ச்சி' : 'Continued'})`, MARGIN_X + 14, cur.y + 18);
        cur.y += 26;
        drawHeaderRow();
      }

      cur.ctx.fillStyle = rIdx % 2 === 1 ? '#F8FAFC' : '#FFFFFF';
      cur.ctx.fillRect(MARGIN_X, cur.y, CONTENT_W, rowH);
      cur.ctx.strokeStyle = '#E2E8F0';
      cur.ctx.strokeRect(MARGIN_X, cur.y, CONTENT_W, rowH);

      let rx = MARGIN_X;
      columns.forEach((col, cIdx) => {
        const txt = vals[cIdx] ?? '—';
        const align = col.align || 'left';
        const tx =
          align === 'right'
            ? rx + col.width - 10
            : align === 'center'
            ? rx + col.width / 2
            : rx + 10;
        drawFittedText(
          cur.ctx,
          txt,
          tx,
          cur.y + 19,
          col.width - 18,
          11,
          8.5,
          '"Noto Sans Tamil", "Inter", sans-serif',
          align === 'right' ? 'bold' : 'normal',
          BRAND_COLORS.textDark,
          align
        );
        rx += col.width;
      });
      cur.y += rowH;
    });

    cur.y += 20;
  };

  // 1. Order Cohort Sales Table
  drawSectionTable(
    isTa ? '1. ஆர்டர் & விற்பனை அறிக்கை (தேர்ந்தெடுத்த காலம்)' : '1. ORDER COHORT SALES STATEMENT',
    [
      { header: isTa ? 'தேதி' : 'Date', width: 105 },
      { header: isTa ? 'ஆர்டர் எண்' : 'Order No', width: 120 },
      { header: isTa ? 'வாடிக்கையாளர்' : 'Customer', width: 225 },
      { header: isTa ? 'ஆர்டர் மதிப்பு' : 'Order Value', width: 140, align: 'right' },
      { header: isTa ? 'செலுத்தியது' : 'Paid (Cohort)', width: 140, align: 'right' },
      { header: isTa ? 'மீதம்' : 'Balance Due', width: 135, align: 'right' },
      { header: isTa ? 'கட்டண நிலை' : 'Pay Status', width: 145, align: 'center' },
      { header: isTa ? 'ஆர்டர் நிலை' : 'Order Status', width: 140, align: 'center' },
    ],
    report.salesRows.map((r) => [
      formatDisplayDateDDMMYYYY(r.createdDate),
      r.orderNumber,
      r.customerName,
      formatInr(r.orderValue),
      formatInr(r.paidUpToEndDate),
      formatInr(r.balanceDueAsOfEndDate),
      r.paymentStatusAsOfEndDate,
      r.orderStatus,
    ]),
    isTa ? 'இந்த காலத்தில் ஆர்டர்கள் எதுவும் இல்லை.' : 'No orders created within the selected reporting period.'
  );

  // 2. Payment Transactions Ledger
  drawSectionTable(
    isTa ? '2. கட்டணப் பரிவர்த்தனைகள் (Receipt Date Basis)' : '2. PAYMENT TRANSACTIONS RECEIVED IN PERIOD',
    [
      { header: isTa ? 'பணம் தேதி' : 'Receipt Date', width: 115 },
      { header: isTa ? 'ஆர்டர் எண்' : 'Order No', width: 120 },
      { header: isTa ? 'வாடிக்கையாளர்' : 'Customer', width: 255 },
      { header: isTa ? 'முறை' : 'Method', width: 130, align: 'center' },
      { header: isTa ? 'குறிப்பு / Ref' : 'Reference', width: 170 },
      { header: isTa ? 'பெறப்பட்டது' : 'Received Amt', width: 175, align: 'right' },
      { header: isTa ? 'ஆர்டர் நிலுவை' : 'Order Bal Due', width: 185, align: 'right' },
    ],
    report.paymentRows.map((p) => [
      formatDisplayDateDDMMYYYY(p.paymentDate),
      p.orderNumber + (p.isFromEarlierOrder ? ' *' : ''),
      p.customerName,
      p.method,
      p.transactionRef || p.note || '—',
      formatInr(p.amount),
      formatInr(p.orderBalanceDue),
    ]),
    isTa ? 'இந்த காலத்தில் கட்டண வரவுகள் எதுவும் இல்லை.' : 'No payment transactions received during the selected reporting period.'
  );

  // 3. Recorded Expenses Ledger
  drawSectionTable(
    isTa ? '3. பதிவான செலவுகள் & கொள்முதல்' : '3. RECORDED COSTING & BUSINESS EXPENSES',
    [
      { header: isTa ? 'தேதி' : 'Date', width: 115 },
      { header: isTa ? 'ஆவண எண்' : 'Doc / Ref', width: 145 },
      { header: isTa ? 'வகை' : 'Category', width: 145 },
      { header: isTa ? 'விவரம்' : 'Description / Title', width: 395 },
      { header: isTa ? 'நிலை' : 'Status', width: 140, align: 'center' },
      { header: isTa ? 'தொகை' : 'Amount', width: 210, align: 'right' },
    ],
    report.expenseRows.map((e) => [
      formatDisplayDateDDMMYYYY(e.expenseDate),
      e.documentNumber || 'MANUAL',
      e.category,
      e.title,
      e.paymentStatus,
      formatInr(e.amount),
    ]),
    isTa ? 'இந்த காலத்தில் செலவுப் பதிவுகள் எதுவும் இல்லை.' : 'No recorded purchase or expense entries found in this period.'
  );

  // 4. Reporting Calculation Definitions & Costing Transparency Box
  const definitions = [
    isTa
      ? '• மொத்த விற்பனை மதிப்பு: தேர்ந்தெடுத்த காலத்தில் உருவாக்கப்பட்ட ஆர்டர்களின் மொத்த மதிப்பு (Cancelled ஆர்டர்கள் தவிர்த்து).'
      : '• Total Sales Value: Sum of order totals for unique eligible (non-cancelled) orders created within [From Date, To Date] (IST).',
    isTa
      ? '• வசூலிக்கப்பட்ட வருவாய்: ஆர்டர் தேதி எதுவாக இருந்தாலும், தேர்ந்தெடுத்த தேதிகளுக்குள் பெறப்பட்ட உண்மையான கட்டணத் தொகை.'
      : '• Revenue Collected: Actual valid payments received during [From Date, To Date] by payment receipt date (includes advances on earlier orders).',
    isTa
      ? '• செலவுகள் & நிகர பண உபரி: பதிவான மளிகை/காய்கறி கொள்முதல் மற்றும் வணிக செலவுகள் மட்டுமே. வாடிக்கையாளர் வாடகை வருவாய் இதில் சேராது.'
      : '• Costing & Cash Surplus: Includes only recorded purchase documents & business expenses (excludes customer rental income). Net Cash Surplus = Collected Revenue − Expenses.',
    isTa
      ? '• நிலுவைத் தொகை: தேர்ந்தெடுத்த கால ஆர்டர்களின் மொத்த மதிப்பிலிருந்து இறுதி தேதி வரை பெறப்பட்ட தொகையைக் கழித்த மீதி.'
      : '• Outstanding Balance (Cohort): Sum of (Order Value − Payments received up to To Date) for orders created inside the selected period.',
  ];
  if (report.summary.costingIsIncomplete) {
    definitions.push(`• Note: ${report.summary.missingCostingNotes.join(' ')}`);
  }

  cur.ctx.font = '11px "Noto Sans Tamil", "Inter", sans-serif';
  const defLines: string[] = [];
  definitions.forEach((d) => {
    wrapCanvasText(cur.ctx, d, CONTENT_W - 36).forEach((l) => defLines.push(l));
  });
  const defBoxH = 42 + defLines.length * 16 + 12;
  ensureSpace(defBoxH);

  cur.ctx.fillStyle = '#FFF7ED';
  roundRect(cur.ctx, MARGIN_X, cur.y, CONTENT_W, defBoxH, 8);
  cur.ctx.fill();
  cur.ctx.strokeStyle = BRAND_COLORS.borderWarm;
  cur.ctx.stroke();

  cur.ctx.fillStyle = BRAND_COLORS.primaryDark;
  cur.ctx.font = 'bold 12px "Noto Sans Tamil", "Inter", sans-serif';
  cur.ctx.fillText(
    isTa ? 'கணக்கீட்டு விதிகள் & தெளிவுபடுத்தல்' : 'REPORTING DEFINITIONS & TRANSPARENCY NOTES',
    MARGIN_X + 16,
    cur.y + 24
  );

  cur.ctx.fillStyle = BRAND_COLORS.textBody;
  cur.ctx.font = '11px "Noto Sans Tamil", "Inter", sans-serif';
  defLines.forEach((dl, idx) => {
    cur.ctx.fillText(dl, MARGIN_X + 16, cur.y + 44 + idx * 16);
  });

  // Render Footers on all generated pages & assemble PDF
  const totalPages = pages.length;
  pages.forEach((pCanvas, pIdx) => {
    const pCtx = pCanvas.getContext('2d')!;
    renderDocumentFooter({
      ctx: pCtx,
      pageWidth: PAGE_WIDTH,
      pageHeight: PAGE_HEIGHT,
      language: lang,
      currentPage: pIdx + 1,
      totalPages,
      docNumber: report.fromDate && report.toDate ? `${fromStr}–${toStr}` : 'ALL-TIME',
      bizName,
    });
    if (pIdx > 0) pdf.addPage();
    pdf.addImage(pCanvas.toDataURL('image/jpeg', 0.95), 'JPEG', 0, 0, 210, 297, undefined, 'FAST');
  });

  const fileSlug =
    report.fromDate && report.toDate ? `${fromStr}-to-${toStr}` : 'All-Time';
  pdf.save(`Kanchi-Ambal-Revenue-Statement-${fileSlug}.pdf`);
}
