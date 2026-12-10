/**
 * generateInvoicePDF — Generates high-resolution downloadable Customer Invoice PDF
 * with native Unicode typography (Tamil & English), item-wise quantities & units,
 * dynamic category mapping, structured catering venue & address wrapping,
 * full payment breakdown, and strictly no handwritten signature section.
 */
import jsPDF from 'jspdf';
import type { Order, Invoice, OrderItem } from '../types/admin';
import { siteConfig, getBusinessName } from '../config/site';
import logoImg from '../assets/LOGO.png';
import {
  calculateOrderPaymentSummary,
  getPaymentStatusLabel,
} from './paymentCalculations';
import {
  renderDocumentHeader,
  renderCompactDocumentHeader,
  renderDocumentFooter,
  renderDecorativePageFrame,
  computeDocumentHeaderHeight,
  measureInvoiceSystemNotice,
  renderInvoiceSystemNotice,
  ensureFontsReady,
  loadImage,
  drawFittedText,
  wrapCanvasText,
  roundRect,
  BUSINESS_FULL_ADDRESS,
  BRAND_COLORS,
  PAGE_GEOMETRY,
} from './documentHeaderFooter';
import {
  getLocalizedDishName,
  getLocalizedCategoryName,
  localizeOrderItemNotes,
  resolveDishCategoryId,
  formatOrderItemQuantity,
} from './foodLocalization';

function formatDate(isoDate?: string, isTa = false): string {
  if (!isoDate) return '—';
  try {
    const d = new Date(isoDate.includes('T') ? isoDate : isoDate + 'T00:00:00');
    return d.toLocaleDateString(isTa ? 'ta-IN' : 'en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    });
  } catch {
    return isoDate;
  }
}

function formatInr(amount: number): string {
  return `₹ ${(amount || 0).toLocaleString('en-IN')}`;
}

interface PreparedInvoiceRow {
  sno: number;
  dishLines: string[];
  noteLines: string[];
  categoryText: string;
  quantityText: string;
  unitText: string;
  height: number;
}

interface BoxField {
  label: string;
  valueLines: string[];
  highlight?: boolean;
}

function mergeOrderItemsForInvoice(order: Order): OrderItem[] {
  const baseItems: OrderItem[] = (order.items || []).map((it) => {
    const matchedFq = (order.foodQuantities || []).find(
      (fq) =>
        (it.dishId && fq.dishId && fq.dishId === it.dishId) ||
        fq.dishName.trim().toLowerCase() === it.dishName.trim().toLowerCase()
    );
    return {
      ...it,
      categoryId: resolveDishCategoryId(it.dishId, it.dishName, it.categoryId),
      quantity:
        it.quantity !== undefined && it.quantity !== null && Number(it.quantity) > 0
          ? Number(it.quantity)
          : matchedFq?.quantity && Number(matchedFq.quantity) > 0
          ? Number(matchedFq.quantity)
          : undefined,
      unit: it.unit || matchedFq?.unit || undefined,
      notes: it.notes || matchedFq?.note || undefined,
    };
  });

  // Add distinct legacy foodQuantities entries only if they are not already present in items
  (order.foodQuantities || []).forEach((fq) => {
    const exists = baseItems.some(
      (it) =>
        (it.dishId && fq.dishId && it.dishId === fq.dishId) ||
        it.dishName.trim().toLowerCase() === fq.dishName.trim().toLowerCase()
    );
    if (!exists) {
      baseItems.push({
        dishId: fq.dishId,
        dishName: fq.dishName,
        categoryId: resolveDishCategoryId(fq.dishId, fq.dishName),
        quantity: fq.quantity > 0 ? Number(fq.quantity) : undefined,
        unit: fq.unit,
        notes: fq.note,
      });
    }
  });

  return baseItems;
}

export async function generateInvoicePDF(
  order: Order,
  invoice: Invoice,
  lang: 'en' | 'ta' = 'en'
): Promise<void> {
  await ensureFontsReady();

  const isTa = lang === 'ta';
  const logo = await loadImage(logoImg);
  const bizName = getBusinessName(isTa ? 'ta' : 'en');

  const PAGE_WIDTH = PAGE_GEOMETRY.PAGE_WIDTH;
  const PAGE_HEIGHT = PAGE_GEOMETRY.PAGE_HEIGHT;

  const summary = calculateOrderPaymentSummary(order.totalAmount, order.payments);
  const payments = summary.payments;
  const totalPaid = summary.totalPaid;
  const balanceDue = summary.balanceDue;
  const paymentStatusCanonical = summary.paymentStatus;
  const paymentStatusDisplay = isTa
    ? getPaymentStatusLabel(paymentStatusCanonical, 'ta')
    : paymentStatusCanonical.toUpperCase();
  const displayOrderId = order.orderNumber || order.id;

  const canvas = document.createElement('canvas');
  canvas.width = PAGE_WIDTH;
  canvas.height = PAGE_HEIGHT;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Canvas 2D context unavailable');
  }

  // Labels strictly in chosen language
  const L = {
    title: isTa ? 'கேட்டரிங் விலைப்பட்டியல் (INVOICE)' : 'CATERING INVOICE & BILL',
    subtitle: isTa
      ? 'சுபகாரியங்களுக்கான பாரம்பரிய சுத்த சைவ கேட்டரிங் சர்வீஸ்'
      : 'Traditional Pure Vegetarian Feast & Catering Services',
    badgeType: isTa ? 'வாடிக்கையாளர் விலைப்பட்டியல்' : 'CUSTOMER INVOICE',
    billTo: isTa ? 'வாடிக்கையாளர் & கேட்டரிங் இடம்' : 'CUSTOMER & CATERING LOCATION',
    orderInfo: isTa ? 'ஆர்டர் & நிகழ்ச்சி விவரங்கள்' : 'ORDER & FUNCTION DETAILS',
    custName: isTa ? 'வாடிக்கையாளர் பெயர்:' : 'Customer Name:',
    mobile: isTa ? 'கைப்பேசி எண்:' : 'Mobile Number:',
    venue: isTa ? 'கேட்டரிங் இடம்:' : 'Catering Location:',
    address: isTa ? 'நிகழ்ச்சி முகவரி:' : 'Catering Address:',
    city: isTa ? 'நகரம்:' : 'City:',
    pinCode: isTa ? 'அஞ்சல் குறியீடு:' : 'PIN Code:',
    landmark: isTa ? 'அடையாளம்:' : 'Landmark:',
    guests: isTa ? 'விருந்தினர் எண்ணிக்கை:' : 'Guest Count:',
    orderNo: isTa ? 'ஆர்டர் எண்:' : 'Order ID:',
    invNo: isTa ? 'விலைப்பட்டியல் எண்:' : 'Invoice / Revision:',
    invDate: isTa ? 'விலைப்பட்டியல் தேதி:' : 'Invoice Date:',
    eventDate: isTa ? 'நிகழ்ச்சி தேதி:' : 'Function Date:',
    eventType: isTa ? 'நிகழ்வு வகை:' : 'Event Type:',
    notSpecified: isTa ? 'குறிப்பிடப்படவில்லை' : 'Not specified',
    tblSno: isTa ? 'வ.எண்' : 'S.No.',
    tblDish: isTa ? 'உணவு வகை' : 'Food Item / Dish Name',
    tblCat: isTa ? 'வகை' : 'Category',
    tblQty: isTa ? 'அளவு' : 'Quantity',
    tblUnit: isTa ? 'அலகு' : 'Unit',
    summaryTitle: isTa ? 'கட்டண சுருக்கம் & வரலாறு' : 'PAYMENT SUMMARY & HISTORY',
    totalAmt: isTa ? 'மொத்த தொகை:' : 'Total Amount:',
    totalPaid: isTa ? 'செலுத்திய தொகை:' : 'Total Paid:',
    balanceDue: isTa ? 'மீதமுள்ள தொகை:' : 'Balance Due:',
    noPayments: isTa ? 'கட்டண வரலாறு:' : 'Payment History:',
    noPaymentsVal: isTa ? 'பதிவுகள் இல்லை' : 'No payments recorded',
    notesTitle: isTa ? 'சிறப்பு குறிப்புகள்:' : 'Special Instructions / Notes:',
    thankYou: isTa
      ? 'காஞ்சி அம்பாள் கேட்டரிங் சேவையைத் தேர்ந்தெடுத்தமைக்கு நன்றி! சுபநிகழ்ச்சி இனிதே அமைய வாழ்த்துகிறோம்.'
      : 'Thank you for choosing Kanchi Ambal Catering! We wish you a wonderful and joyous celebration.',
  };

  // ─── MEASURE METADATA BOXES WITH FULL WRAPPING ───────────────────────────
  const colW = (PAGE_WIDTH - 110) / 2;
  ctx.font = 'bold 11.5px "Noto Sans Tamil", "Inter", sans-serif';
  const measureMaxLabelW = (labels: string[], minOffset: number) => {
    const maxW = Math.max(...labels.map((lbl) => ctx.measureText(lbl).width));
    return Math.min(248, Math.max(minOffset, Math.ceil(maxW) + 28));
  };

  const leftLabelsAll = [L.custName, L.mobile, L.guests, L.venue, L.address, L.city, L.pinCode, L.landmark];
  const rightLabelsAll = [L.orderNo, L.invNo, L.invDate, L.eventDate, L.eventType];
  const leftLabelOffset = measureMaxLabelW(leftLabelsAll, 162);
  const rightLabelOffset = measureMaxLabelW(rightLabelsAll, 156);
  const leftValMaxW = colW - leftLabelOffset - 16;
  const rightValMaxW = colW - rightLabelOffset - 16;

  ctx.font = '12px "Noto Sans Tamil", "Inter", sans-serif';
  const wrapVal = (val: string, maxW: number, font = '12px "Noto Sans Tamil", "Inter", sans-serif') => {
    ctx.font = font;
    const wrapped = wrapCanvasText(ctx, val, maxW);
    return wrapped.length > 0 ? wrapped : ['—'];
  };

  const hasSavedLocation = Boolean(
    order.cateringLocation?.trim() ||
      (order.eventAddress && order.eventAddress.trim() && order.eventAddress.trim().toLowerCase() !== 'not specified') ||
      order.city?.trim() ||
      order.pinCode?.trim() ||
      order.landmark?.trim()
  );

  const leftFields: BoxField[] = [
    {
      label: L.custName,
      valueLines: wrapVal(order.customerName || '—', leftValMaxW, 'bold 12.5px "Noto Sans Tamil", "Inter", sans-serif'),
      highlight: true,
    },
    {
      label: L.mobile,
      valueLines: wrapVal(
        `${order.mobile || '—'}${order.alternativeMobile ? ` / ${order.alternativeMobile}` : ''}`,
        leftValMaxW
      ),
    },
    {
      label: L.guests,
      valueLines: [
        order.guestCount !== null && order.guestCount !== undefined && order.guestCount > 0
          ? `${order.guestCount} ${isTa ? 'விருந்தினர்கள்' : 'Guests'}`
          : L.notSpecified,
      ],
    },
  ];

  if (order.cateringLocation?.trim()) {
    leftFields.push({
      label: L.venue,
      valueLines: wrapVal(order.cateringLocation.trim(), leftValMaxW, 'bold 12px "Noto Sans Tamil", "Inter", sans-serif'),
    });
  }
  const cleanAddr =
    order.eventAddress && order.eventAddress.trim().toLowerCase() !== 'not specified'
      ? order.eventAddress.trim()
      : '';
  if (cleanAddr) {
    leftFields.push({
      label: L.address,
      valueLines: wrapVal(cleanAddr, leftValMaxW),
    });
  } else if (!hasSavedLocation) {
    leftFields.push({
      label: L.address,
      valueLines: [L.notSpecified],
    });
  }
  if (order.city?.trim()) {
    const cityCombined = order.pinCode?.trim()
      ? `${order.city.trim()} - ${order.pinCode.trim()}`
      : order.city.trim();
    leftFields.push({ label: L.city, valueLines: wrapVal(cityCombined, leftValMaxW) });
  } else if (order.pinCode?.trim()) {
    leftFields.push({ label: L.pinCode, valueLines: wrapVal(order.pinCode.trim(), leftValMaxW) });
  }
  if (order.landmark?.trim()) {
    leftFields.push({ label: L.landmark, valueLines: wrapVal(order.landmark.trim(), leftValMaxW) });
  }

  const revText =
    invoice.revisionNumber && invoice.revisionNumber > 1
      ? `${invoice.id} (Rev #${invoice.revisionNumber})`
      : invoice.id;

  const rightFields: BoxField[] = [
    { label: L.orderNo, valueLines: [displayOrderId], highlight: true },
    { label: L.invNo, valueLines: wrapVal(revText, rightValMaxW) },
    { label: L.invDate, valueLines: [formatDate(invoice.generatedAt, isTa)] },
    {
      label: L.eventDate,
      valueLines: wrapVal(
        `${formatDate(order.orderDate, isTa)}${order.deliveryTime ? ` • ${order.deliveryTime}` : ''}`,
        rightValMaxW
      ),
    },
  ];
  if (order.eventType?.trim()) {
    rightFields.push({ label: L.eventType, valueLines: wrapVal(order.eventType.trim(), rightValMaxW) });
  }

  const computeFieldsHeight = (fields: BoxField[]) => {
    const linesCount = fields.reduce((sum, f) => sum + Math.max(1, f.valueLines.length), 0);
    return 36 + linesCount * 20 + Math.max(0, fields.length - 1) * 4 + 12;
  };
  const metaBoxH = Math.max(computeFieldsHeight(leftFields), computeFieldsHeight(rightFields), 132);

  // ─── MEASURE ALL TABLE ROWS (5 COLUMNS) ─────────────────────────────────
  const tableW = PAGE_WIDTH - 90; // 1150
  const colWidths = [62, 478, 250, 185, 175]; // S.No, Food Item, Category, Quantity, Unit
  const colX = [
    45,
    45 + colWidths[0],
    45 + colWidths[0] + colWidths[1],
    45 + colWidths[0] + colWidths[1] + colWidths[2],
    45 + colWidths[0] + colWidths[1] + colWidths[2] + colWidths[3],
  ];

  const mergedItems = mergeOrderItemsForInvoice(order);
  const preparedRows: PreparedInvoiceRow[] = mergedItems.map((itm, idx) => {
    const localizedDish = getLocalizedDishName(itm.dishId, itm.dishName, lang, itm.dishNameTa);
    const catId = resolveDishCategoryId(itm.dishId, itm.dishName, itm.categoryId);
    const categoryText = getLocalizedCategoryName(catId, lang, itm.categoryName);
    const qtyFmt = formatOrderItemQuantity(itm.quantity, itm.unit, lang);
    const localizedNotes = localizeOrderItemNotes(itm.notes, lang);

    ctx.font = 'bold 12.5px "Noto Sans Tamil", "Inter", sans-serif';
    const dishLines = wrapCanvasText(ctx, localizedDish || itm.dishName, colWidths[1] - 24);

    ctx.font = '10.5px "Noto Sans Tamil", "Inter", sans-serif';
    const noteLines = localizedNotes
      ? wrapCanvasText(ctx, localizedNotes, colWidths[1] - 28)
      : [];

    const dishBlockH = dishLines.length * 18;
    const noteBlockH = noteLines.length > 0 ? noteLines.length * 14 + 4 : 0;
    const height = Math.max(38, 16 + dishBlockH + noteBlockH);

    return {
      sno: idx + 1,
      dishLines: dishLines.length > 0 ? dishLines : [localizedDish || itm.dishName],
      noteLines,
      categoryText,
      quantityText: qtyFmt.quantityText,
      unitText: qtyFmt.unitText,
      height,
    };
  });

  // Measure Payment Summary, Notes & System-Generated Notice height on final page
  const addressLines = BUSINESS_FULL_ADDRESS[isTa ? 'taLines' : 'enLines'];
  const invoiceHeaderH = computeDocumentHeaderHeight({
    ctx,
    pageWidth: PAGE_WIDTH,
    headerHeight: PAGE_GEOMETRY.HEADER_HEIGHT,
    hasLogo: Boolean(logo),
    addressLines,
  });
  const noticeMetrics = measureInvoiceSystemNotice(ctx, {
    pageWidth: PAGE_WIDTH,
    language: lang,
  });

  const paymentHistoryRows = Math.max(1, payments.length);
  const cardH = 38 + (3 + paymentHistoryRows) * 24 + 40;
  ctx.font = '11.5px "Noto Sans Tamil", "Inter", sans-serif';
  const summaryCardW = 460;
  const notesW = PAGE_WIDTH - 90 - summaryCardW - 20;
  const wrappedNotes = order.notes?.trim()
    ? wrapCanvasText(ctx, order.notes.trim(), notesW - 28)
    : [];
  const notesBoxH = wrappedNotes.length > 0 ? 40 + wrappedNotes.length * 16 + 12 : 0;
  ctx.font = 'italic 11.5px "Noto Sans Tamil", "Inter", sans-serif';
  const thankYouLines = wrapCanvasText(ctx, L.thankYou, notesW);
  const leftColumnH = (notesBoxH > 0 ? notesBoxH + 22 : 22) + thankYouLines.length * 16;
  const summarySectionH = Math.max(cardH, leftColumnH);
  const summaryBlockTotalH = 20 + summarySectionH + noticeMetrics.totalHeight;

  // ─── PAGINATE CLEANLY WITHOUT EMPTY PAGES OR CLIPPING ───────────────────
  const maxPageBottomY = PAGE_HEIGHT - 88; // safe clear zone above footer divider (1684)
  const p1TableStartY = 48 + invoiceHeaderH + 16 + metaBoxH + 16 + 38;
  const pNextTableStartY = 48 + 64 + 14 + 34 + 12 + 38;

  interface InvoicePage {
    rows: PreparedInvoiceRow[];
    showSummary: boolean;
  }

  const pages: InvoicePage[] = [];
  if (preparedRows.length === 0) {
    pages.push({ rows: [], showSummary: true });
  } else {
    let idx = 0;
    while (idx < preparedRows.length) {
      const isFirst = pages.length === 0;
      const startY = isFirst ? p1TableStartY : pNextTableStartY;
      let usedY = startY;
      const pageRows: PreparedInvoiceRow[] = [];

      while (idx < preparedRows.length) {
        const nextRow = preparedRows[idx];
        if (usedY + nextRow.height > maxPageBottomY && pageRows.length > 0) {
          break;
        }
        pageRows.push(nextRow);
        usedY += nextRow.height;
        idx++;
      }

      const isLastRowsPage = idx >= preparedRows.length;
      if (isLastRowsPage) {
        if (usedY + summaryBlockTotalH <= maxPageBottomY) {
          pages.push({ rows: pageRows, showSummary: true });
        } else {
          pages.push({ rows: pageRows, showSummary: false });
          pages.push({ rows: [], showSummary: true });
        }
      } else {
        pages.push({ rows: pageRows, showSummary: false });
      }
    }
  }

  const totalPages = pages.length;

  const pdf = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
  });

  for (let pageIdx = 0; pageIdx < totalPages; pageIdx++) {
    const pageSpec = pages[pageIdx];

    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, PAGE_WIDTH, PAGE_HEIGHT);
    renderDecorativePageFrame(ctx, PAGE_WIDTH, PAGE_HEIGHT);

    let y = 48;

    if (pageIdx === 0) {
      y = renderDocumentHeader({
        ctx,
        pageWidth: PAGE_WIDTH,
        y: 48,
        headerHeight: invoiceHeaderH,
        language: lang,
        logo,
        bizName,
        title: L.title,
        subtitle: L.subtitle,
        addressLines,
        badgeType: L.badgeType,
        docNumber: invoice.id,
        statusOrDateLabel: `${formatDate(invoice.generatedAt, isTa)} • ${paymentStatusDisplay}`,
        contactText: isTa
          ? `தொலைபேசி: +91 ${siteConfig.whatsappNumber}`
          : `Ph: +91 ${siteConfig.whatsappNumber}`,
      });

      const drawBox = (
        x: number,
        headerTitle: string,
        fields: BoxField[],
        labelOffset: number
      ) => {
        ctx.fillStyle = '#F8FAFC';
        ctx.fillRect(x, y, colW, metaBoxH);
        ctx.strokeStyle = '#E2E8F0';
        ctx.lineWidth = 1;
        ctx.strokeRect(x, y, colW, metaBoxH);

        ctx.fillStyle = BRAND_COLORS.darkNavy;
        ctx.fillRect(x, y, colW, 26);
        ctx.fillStyle = '#FFFFFF';
        ctx.font = 'bold 12px "Noto Sans Tamil", "Inter", sans-serif';
        ctx.fillText(headerTitle, x + 14, y + 18);

        let fy = y + 46;
        for (const f of fields) {
          ctx.fillStyle = BRAND_COLORS.textBody;
          ctx.font = 'bold 11.5px "Noto Sans Tamil", "Inter", sans-serif';
          ctx.fillText(f.label, x + 14, fy);

          f.valueLines.forEach((line, lIdx) => {
            ctx.font = f.highlight
              ? 'bold 12.5px "Noto Sans Tamil", "Inter", sans-serif'
              : '12px "Noto Sans Tamil", "Inter", sans-serif';
            ctx.fillStyle = f.highlight ? BRAND_COLORS.primary : BRAND_COLORS.textDark;
            ctx.fillText(line, x + labelOffset, fy + lIdx * 20);
          });
          fy += f.valueLines.length * 20 + 4;
        }
      };

      drawBox(45, L.billTo, leftFields, leftLabelOffset);
      drawBox(45 + colW + 20, L.orderInfo, rightFields, rightLabelOffset);
      y += metaBoxH + 16;
    } else {
      y = renderCompactDocumentHeader({
        ctx,
        pageWidth: PAGE_WIDTH,
        y: 48,
        language: lang,
        logo,
        bizName,
        title: L.title,
        docNumber: invoice.id,
      });

      ctx.fillStyle = '#F8FAFC';
      ctx.fillRect(45, y, PAGE_WIDTH - 90, 34);
      ctx.strokeStyle = '#E2E8F0';
      ctx.strokeRect(45, y, PAGE_WIDTH - 90, 34);

      ctx.fillStyle = BRAND_COLORS.textMuted;
      ctx.font = 'bold 12px "Noto Sans Tamil", "Inter", sans-serif';
      ctx.fillText(
        `${bizName} — ${invoice.id} (${isTa ? 'பக்கம்' : 'Page'} ${pageIdx + 1} ${isTa ? '/' : 'of'} ${totalPages})`,
        60,
        y + 22
      );

      y += 46;
    }

    // ─── ITEMS TABLE (5 COLUMNS, REPEATED ON EVERY ITEMS PAGE) ───────────────
    if (pageSpec.rows.length > 0 || pageIdx === 0) {
      ctx.fillStyle = BRAND_COLORS.primary;
      ctx.fillRect(45, y, tableW, 38);

      ctx.fillStyle = '#FFFFFF';
      ctx.font = 'bold 12px "Noto Sans Tamil", "Inter", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(L.tblSno, colX[0] + colWidths[0] / 2, y + 24);
      ctx.textAlign = 'left';
      ctx.fillText(L.tblDish, colX[1] + 12, y + 24);
      ctx.fillText(L.tblCat, colX[2] + 12, y + 24);
      ctx.textAlign = 'right';
      ctx.fillText(L.tblQty, colX[3] + colWidths[3] - 14, y + 24);
      ctx.textAlign = 'center';
      ctx.fillText(L.tblUnit, colX[4] + colWidths[4] / 2, y + 24);
      ctx.textAlign = 'left';

      y += 38;

      if (pageSpec.rows.length === 0) {
        ctx.fillStyle = '#F8FAFC';
        ctx.fillRect(45, y, tableW, 44);
        ctx.strokeStyle = '#E2E8F0';
        ctx.strokeRect(45, y, tableW, 44);
        ctx.fillStyle = BRAND_COLORS.textMuted;
        ctx.font = 'italic 12px "Noto Sans Tamil", "Inter", sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(
          isTa ? 'உணவு வகைகள் எதுவும் பதிவு செய்யப்படவில்லை.' : 'No food items recorded on this order.',
          PAGE_WIDTH / 2,
          y + 27
        );
        ctx.textAlign = 'left';
        y += 44;
      } else {
        for (let r = 0; r < pageSpec.rows.length; r++) {
          const row = pageSpec.rows[r];
          const isAlt = r % 2 === 1;

          ctx.fillStyle = isAlt ? '#F8FAFC' : '#FFFFFF';
          ctx.fillRect(45, y, tableW, row.height);
          ctx.strokeStyle = '#E2E8F0';
          ctx.lineWidth = 1;
          ctx.strokeRect(45, y, tableW, row.height);

          // Subtle vertical column dividers for clarity
          ctx.beginPath();
          for (let c = 1; c < colX.length; c++) {
            ctx.moveTo(colX[c], y);
            ctx.lineTo(colX[c], y + row.height);
          }
          ctx.stroke();

          // Col 0: S.No
          ctx.fillStyle = BRAND_COLORS.textMuted;
          ctx.font = 'bold 12px "Inter", sans-serif';
          ctx.textAlign = 'center';
          ctx.fillText(String(row.sno), colX[0] + colWidths[0] / 2, y + 23);

          // Col 1: Food Item + Optional Sub-items / Notes
          ctx.textAlign = 'left';
          ctx.fillStyle = BRAND_COLORS.textDark;
          ctx.font = 'bold 12.5px "Noto Sans Tamil", "Inter", sans-serif';
          row.dishLines.forEach((line, lIdx) => {
            ctx.fillText(line, colX[1] + 12, y + 22 + lIdx * 18);
          });

          if (row.noteLines.length > 0) {
            const notesStartY = y + 22 + row.dishLines.length * 18;
            ctx.fillStyle = BRAND_COLORS.textMuted;
            ctx.font = '10.5px "Noto Sans Tamil", "Inter", sans-serif';
            row.noteLines.forEach((nLine, nIdx) => {
              ctx.fillText(nLine, colX[1] + 14, notesStartY + nIdx * 14);
            });
          }

          // Col 2: Category
          drawFittedText(
            ctx,
            row.categoryText,
            colX[2] + 12,
            y + 23,
            colWidths[2] - 24,
            12,
            9.5,
            '"Noto Sans Tamil", "Inter", sans-serif',
            'normal',
            BRAND_COLORS.textBody,
            'left'
          );

          // Col 3: Quantity (Right-aligned)
          const isUnsetQty =
            row.quantityText === L.notSpecified ||
            row.quantityText === 'Not specified' ||
            row.quantityText === 'குறிப்பிடப்படவில்லை';
          drawFittedText(
            ctx,
            row.quantityText,
            colX[3] + colWidths[3] - 14,
            y + 23,
            colWidths[3] - 24,
            isUnsetQty ? 10.5 : 12.5,
            9,
            '"Noto Sans Tamil", "Inter", sans-serif',
            isUnsetQty ? 'italic' : 'bold',
            isUnsetQty ? BRAND_COLORS.textMuted : BRAND_COLORS.textDark,
            'right'
          );

          // Col 4: Unit (Centered)
          drawFittedText(
            ctx,
            isUnsetQty ? '—' : row.unitText,
            colX[4] + colWidths[4] / 2,
            y + 23,
            colWidths[4] - 20,
            11.5,
            9,
            '"Noto Sans Tamil", "Inter", sans-serif',
            'bold',
            isUnsetQty ? BRAND_COLORS.textSubtle : BRAND_COLORS.primaryDark,
            'center'
          );

          ctx.textAlign = 'left';
          y += row.height;
        }
      }
    }

    // ─── PAYMENT SUMMARY & NOTES (NO SIGNATURE BOX EVER) ────────────────────
    if (pageSpec.showSummary) {
      y += 20;
      const summaryCardX = PAGE_WIDTH - 45 - summaryCardW;

      // Left Column: Special Notes + Thank You Message
      if (wrappedNotes.length > 0) {
        ctx.fillStyle = '#FFF7ED';
        roundRect(ctx, 45, y, notesW, notesBoxH, 8);
        ctx.fill();
        ctx.strokeStyle = BRAND_COLORS.borderWarm;
        ctx.lineWidth = 1;
        ctx.stroke();

        ctx.fillStyle = BRAND_COLORS.primaryDark;
        ctx.font = 'bold 12px "Noto Sans Tamil", "Inter", sans-serif';
        ctx.fillText(`★ ${L.notesTitle}`, 58, y + 24);

        ctx.fillStyle = BRAND_COLORS.textBody;
        ctx.font = '11.5px "Noto Sans Tamil", "Inter", sans-serif';
        wrappedNotes.forEach((nLine, nIdx) => {
          ctx.fillText(nLine, 58, y + 46 + nIdx * 16);
        });
      }

      const thankYouY = wrappedNotes.length > 0 ? y + notesBoxH + 22 : y + 22;
      ctx.font = 'italic 11.5px "Noto Sans Tamil", "Inter", sans-serif';
      const tyLines = wrapCanvasText(ctx, L.thankYou, notesW);
      ctx.fillStyle = BRAND_COLORS.textMuted;
      tyLines.forEach((tLine, tIdx) => {
        ctx.fillText(tLine, 45, thankYouY + tIdx * 16);
      });

      // Right Column: Payment Summary Card
      const payRows: [string, string, boolean][] = [
        [L.totalAmt, formatInr(summary.totalAmount), true],
      ];

      if (payments.length === 0) {
        payRows.push([L.noPayments, L.noPaymentsVal, false]);
      } else {
        payments.forEach((p, idx) => {
          const dStr = p.date ? formatDate(p.date, isTa) : '';
          const refStr = p.transactionRef ? ` · ${p.transactionRef}` : '';
          const payLabel = isTa
            ? `தவணை #${idx + 1} (${p.method}${dStr ? ' · ' + dStr : ''}${refStr}):`
            : `Payment #${idx + 1} (${p.method}${dStr ? ' · ' + dStr : ''}${refStr}):`;
          payRows.push([payLabel, formatInr(p.amount), false]);
        });
      }

      payRows.push([L.totalPaid, formatInr(totalPaid), true]);
      payRows.push([L.balanceDue, formatInr(balanceDue), true]);

      ctx.fillStyle = BRAND_COLORS.cardBg;
      roundRect(ctx, summaryCardX, y, summaryCardW, cardH, 8);
      ctx.fill();
      ctx.strokeStyle = BRAND_COLORS.borderWarm;
      ctx.lineWidth = 1.5;
      ctx.stroke();

      ctx.fillStyle = BRAND_COLORS.primary;
      roundRect(ctx, summaryCardX, y, summaryCardW, 32, 8);
      ctx.fill();
      ctx.fillRect(summaryCardX, y + 18, summaryCardW, 14);

      ctx.fillStyle = '#FFFFFF';
      ctx.font = 'bold 12px "Noto Sans Tamil", "Inter", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(L.summaryTitle, summaryCardX + summaryCardW / 2, y + 21);
      ctx.textAlign = 'left';

      let py = y + 54;
      for (const [label, val, isBold] of payRows) {
        drawFittedText(
          ctx,
          label,
          summaryCardX + 18,
          py,
          summaryCardW - 150,
          isBold ? 12 : 11.5,
          9.5,
          '"Noto Sans Tamil", "Inter", sans-serif',
          isBold ? 'bold' : 'normal',
          isBold ? BRAND_COLORS.textDark : BRAND_COLORS.textBody,
          'left'
        );

        ctx.font = isBold
          ? 'bold 13px "Noto Sans Tamil", "Inter", sans-serif'
          : '12px "Noto Sans Tamil", "Inter", sans-serif';
        ctx.fillStyle = isBold ? BRAND_COLORS.primary : BRAND_COLORS.textDark;
        ctx.textAlign = 'right';
        ctx.fillText(val, summaryCardX + summaryCardW - 18, py);
        ctx.textAlign = 'left';

        ctx.strokeStyle = '#E2E8F0';
        ctx.lineWidth = 0.5;
        ctx.beginPath();
        ctx.moveTo(summaryCardX + 18, py + 6);
        ctx.lineTo(summaryCardX + summaryCardW - 18, py + 6);
        ctx.stroke();

        py += 24;
      }

      const statusBg =
        paymentStatusCanonical === 'Paid'
          ? '#16A34A'
          : paymentStatusCanonical === 'Partially Paid'
          ? '#EA580C'
          : '#DC2626';
      ctx.fillStyle = statusBg;
      roundRect(ctx, summaryCardX + 18, py + 4, summaryCardW - 36, 26, 6);
      ctx.fill();

      const badgeLabel = isTa ? `நிலை: ${paymentStatusDisplay}` : `STATUS: ${paymentStatusDisplay}`;
      drawFittedText(
        ctx,
        badgeLabel,
        summaryCardX + summaryCardW / 2,
        py + 21,
        summaryCardW - 48,
        12,
        9.5,
        '"Noto Sans Tamil", "Inter", sans-serif',
        'bold',
        '#FFFFFF',
        'center'
      );

      // Relocated prominent bold system-generated notice (once per invoice, directly below payment status)
      const leftColBottomY =
        (wrappedNotes.length > 0 ? y + notesBoxH + 22 : y + 22) + tyLines.length * 16;
      const summaryBottomY = Math.max(y + cardH, leftColBottomY);
      renderInvoiceSystemNotice({
        ctx,
        y: summaryBottomY,
        pageWidth: PAGE_WIDTH,
        language: lang,
      });
    }

    // ─── COMPACT FOOTER (NOTICE REMOVED FROM FOOTER) ────────────────────────
    renderDocumentFooter({
      ctx,
      pageWidth: PAGE_WIDTH,
      pageHeight: PAGE_HEIGHT,
      language: lang,
      currentPage: pageIdx + 1,
      totalPages,
      docNumber: invoice.id,
      bizName,
      hideNotice: true,
    });

    const pageDataUrl = canvas.toDataURL('image/jpeg', 0.95);
    if (pageIdx > 0) {
      pdf.addPage();
    }
    pdf.addImage(pageDataUrl, 'JPEG', 0, 0, 210, 297, undefined, 'FAST');
  }

  pdf.save(`Kanchi-Ambal-Invoice-${displayOrderId}-${invoice.id}.pdf`);
}
