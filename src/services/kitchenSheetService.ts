/**
 * kitchenSheetService — Kitchen Order Sheet persistence with Supabase & local storage
 */
import type { Order, KitchenOrderSheet, KitchenSheetItem, KitchenPrepStatus } from '../types/admin';
import { orderService } from './orderService';
import { getDishUnitConfig } from '../data/units';
import { ta } from '../locales/ta';
import { isSupabaseConfigured, hasAuthenticatedSession } from '../lib/supabase';
import { fetchVerifiedSiteSetting, upsertVerifiedSiteSetting } from './settingsService';
import { isNormalMeals } from '../data/normalMeals';
import {
  getLocalizedDishName,
  localizeOrderItemNotes,
} from '../utils/foodLocalization';
import { formatUnitLabel as sharedFormatUnitLabel } from '../data/units';

const KITCHEN_SHEETS_KEY = 'annapoorna_kitchen_sheets';
const SITE_SETTING_KITCHEN_SHEETS_KEY = 'kanchi_kitchen_sheets';

export interface KitchenUnitOption {
  value: string;
  labelEn: string;
  labelTa: string;
  shortEn: string;
  shortTa: string;
  allowDecimals: boolean;
}

export const KITCHEN_UNIT_OPTIONS: KitchenUnitOption[] = [
  { value: 'Kilograms', labelEn: 'Kilograms (KG)', labelTa: 'கிலோகிராம் (kg)', shortEn: 'KG', shortTa: 'கிலோ', allowDecimals: true },
  { value: 'Grams', labelEn: 'Grams (G)', labelTa: 'கிராம் (g)', shortEn: 'G', shortTa: 'கிராம்', allowDecimals: true },
  { value: 'Litres', labelEn: 'Litres (L)', labelTa: 'லிட்டர் (L)', shortEn: 'L', shortTa: 'லிட்டர்', allowDecimals: true },
  { value: 'Millilitres', labelEn: 'Millilitres (ML)', labelTa: 'மில்லிலிட்டர் (ml)', shortEn: 'ML', shortTa: 'மி.லி', allowDecimals: true },
  { value: 'Pieces', labelEn: 'Pieces (Pcs)', labelTa: 'எண்ணிக்கை (Pcs)', shortEn: 'Pcs', shortTa: 'எண்ணிக்கை', allowDecimals: false },
  { value: 'Guests', labelEn: 'People / Guests', labelTa: 'விருந்தினர்கள்', shortEn: 'Guests', shortTa: 'விருந்தினர்கள்', allowDecimals: false },
  { value: 'Plates', labelEn: 'Plates', labelTa: 'தட்டுகள்', shortEn: 'Plates', shortTa: 'தட்டு', allowDecimals: false },
  { value: 'Bottles', labelEn: 'Bottles', labelTa: 'பாட்டில்கள்', shortEn: 'Bottles', shortTa: 'பாட்டில்கள்', allowDecimals: false },
  { value: 'Meals', labelEn: 'Meals', labelTa: 'சாப்பாடு', shortEn: 'Meals', shortTa: 'சாப்பாடு', allowDecimals: false },
  { value: 'Cups', labelEn: 'Cups', labelTa: 'கப்புகள்', shortEn: 'Cups', shortTa: 'கப்', allowDecimals: false },
  { value: 'Packs', labelEn: 'Packs / Packets', labelTa: 'பாக்கெட்டுகள்', shortEn: 'Pkts', shortTa: 'பாக்கெட்', allowDecimals: false },
  { value: 'Trays', labelEn: 'Trays', labelTa: 'டிரேக்கள் (Trays)', shortEn: 'Trays', shortTa: 'டிரே', allowDecimals: false },
  { value: 'Buckets', labelEn: 'Buckets', labelTa: 'வாளிகள் (Buckets)', shortEn: 'Buckets', shortTa: 'வாளி', allowDecimals: false },
  { value: 'Servings', labelEn: 'Servings / Portions', labelTa: 'பங்குகள் (Servings)', shortEn: 'Servings', shortTa: 'பங்கு', allowDecimals: false },
  { value: 'Custom', labelEn: 'Other Custom Unit…', labelTa: 'மற்ற தனிப்பயன் அலகு…', shortEn: '', shortTa: '', allowDecimals: true },
];

export function getTamilDishName(dishName: string, dishId?: string): string {
  const translated = getLocalizedDishName(dishId, dishName, 'ta');
  if (translated && /[\u0B80-\u0BFF]/.test(translated)) {
    return translated;
  }
  if (ta.dishTranslationsByEnglishName?.[dishName]) {
    return ta.dishTranslationsByEnglishName[dishName];
  }
  if (dishId && (ta.dishes as Record<string, string>)[dishId]) {
    return (ta.dishes as Record<string, string>)[dishId];
  }
  return '';
}

export function formatUnitLabel(unit: string, isTamil = false): string {
  const match = KITCHEN_UNIT_OPTIONS.find(
    (u) => u.value.toLowerCase() === unit.toLowerCase() || u.shortEn.toLowerCase() === unit.toLowerCase()
  );
  if (match) {
    return isTamil ? match.shortTa || match.labelTa : match.shortEn || match.labelEn;
  }
  return sharedFormatUnitLabel(unit, isTamil);
}

export const kitchenSheetService = {
  /**
   * Synchronize kitchen sheet preparation overrides from verified `site_settings`
   * (zero 404 queries on unmigrated `kitchen_sheets` table; order items stay in `orders` + `order_items`).
   */
  async syncFromSupabase(): Promise<void> {
    if (!(await hasAuthenticatedSession())) return;

    try {
      const remoteSheets = await fetchVerifiedSiteSetting<KitchenOrderSheet[]>(SITE_SETTING_KITCHEN_SHEETS_KEY);
      if (Array.isArray(remoteSheets)) {
        const local = this.getAll();
        const mergedMap = new Map<string, KitchenOrderSheet>();
        local.forEach((s) => {
          if (s?.orderId) mergedMap.set(s.orderId, s);
        });
        remoteSheets.forEach((s) => {
          if (s?.orderId) mergedMap.set(s.orderId, s);
        });
        localStorage.setItem(KITCHEN_SHEETS_KEY, JSON.stringify(Array.from(mergedMap.values())));
      }
    } catch (err) {
      console.warn('Kitchen sheets sync error:', err);
    }
  },

  getAll(): KitchenOrderSheet[] {
    try {
      return JSON.parse(localStorage.getItem(KITCHEN_SHEETS_KEY) || '[]') as KitchenOrderSheet[];
    } catch {
      return [];
    }
  },

  getByOrderId(orderId: string): KitchenOrderSheet | undefined {
    return this.getAll().find((s) => s.orderId === orderId);
  },

  getOrCreateForOrder(order: Order, defaultLang: 'en' | 'ta' = 'en'): KitchenOrderSheet {
    const existing = this.getByOrderId(order.id);

    const items: KitchenSheetItem[] = [];
    const processedDishIds = new Set<string>();

    (order.items || []).forEach((item, index) => {
      processedDishIds.add(item.dishId || item.dishName);

      const isNormal = isNormalMeals(item.dishId) || isNormalMeals(item.dishName);

      const matchedFq = order.foodQuantities?.find(
        (fq) => (item.dishId && fq.dishId === item.dishId) || fq.dishName === item.dishName
      );

      const customerQty = isNormal
        ? (item.quantity ?? order.guestCount ?? 1)
        : (item.quantity ?? matchedFq?.quantity ?? null);
      const customerUnit = isNormal ? 'Plates' : (item.unit ?? matchedFq?.unit ?? '');

      const unitCfg = getDishUnitConfig(item.categoryId);
      const chosenUnit = customerUnit || unitCfg.defaultUnit || 'Kilograms';

      const defaultNotes = isNormal
        ? localizeOrderItemNotes(
            item.notes ||
              'Included: Rice, Sambar, Kootu, Tomato Rasam, Vatha Kuzhambu, Buttermilk, Poriyal, Pickle, Appalam',
            defaultLang
          ) || ''
        : localizeOrderItemNotes(item.notes || matchedFq?.note, defaultLang) || '';

      const existingItem = existing?.items?.find(
        (ei) => ei.dishId === (item.dishId || `dish-${index + 1}`) || ei.dishName === item.dishName
      );

      items.push({
        id: existingItem?.id || `kos-item-${index + 1}-${Date.now()}`,
        dishId: item.dishId || `dish-${index + 1}`,
        dishName: getLocalizedDishName(item.dishId, item.dishName, 'en', item.dishNameTa),
        dishNameTa: getLocalizedDishName(item.dishId, item.dishName, 'ta', item.dishNameTa),
        customerQuantity: customerQty,
        customerUnit: customerUnit,
        prepQuantity:
          existingItem?.prepQuantity !== undefined && existingItem?.prepQuantity !== ''
            ? existingItem.prepQuantity
            : customerQty !== null
            ? customerQty
            : '',
        unit: existingItem?.unit || chosenUnit,
        isCustomUnit: !KITCHEN_UNIT_OPTIONS.some(
          (u) => u.value.toLowerCase() === (existingItem?.unit || chosenUnit).toLowerCase()
        ),
        kitchenNotes: existingItem?.kitchenNotes || defaultNotes,
      });
    });

    if (order.foodQuantities) {
      order.foodQuantities.forEach((fq, idx) => {
        if (!processedDishIds.has(fq.dishId) && !processedDishIds.has(fq.dishName)) {
          processedDishIds.add(fq.dishId || fq.dishName);
          const existingExtra = existing?.items?.find(
            (ei) => ei.dishId === fq.dishId || ei.dishName === fq.dishName
          );
          items.push({
            id: existingExtra?.id || `kos-item-extra-${idx + 1}-${Date.now()}`,
            dishId: fq.dishId || `dish-extra-${idx + 1}`,
            dishName: getLocalizedDishName(fq.dishId, fq.dishName, 'en'),
            dishNameTa: getLocalizedDishName(fq.dishId, fq.dishName, 'ta'),
            customerQuantity: fq.quantity,
            customerUnit: fq.unit,
            prepQuantity:
              existingExtra?.prepQuantity !== undefined && existingExtra?.prepQuantity !== ''
                ? existingExtra.prepQuantity
                : fq.quantity,
            unit: existingExtra?.unit || fq.unit || 'Kilograms',
            isCustomUnit: !KITCHEN_UNIT_OPTIONS.some(
              (u) => u.value.toLowerCase() === (fq.unit || '').toLowerCase()
            ),
            kitchenNotes: existingExtra?.kitchenNotes || fq.note || '',
          });
        }
      });
    }

    if (existing) {
      return {
        ...existing,
        customerName: order.customerName,
        mobile: order.mobile,
        alternativeMobile: order.alternativeMobile,
        cateringLocation: order.cateringLocation,
        eventAddress: order.eventAddress,
        city: order.city,
        pinCode: order.pinCode,
        landmark: order.landmark,
        eventType: order.eventType,
        orderDate: order.orderDate,
        deliveryTime: order.deliveryTime,
        guestCount: order.guestCount,
        items: items.length > 0 ? items : existing.items,
      };
    }

    const now = new Date().toISOString();
    const newSheet: KitchenOrderSheet = {
      id: `KOS-${order.id}`,
      orderId: order.id,
      customerName: order.customerName,
      mobile: order.mobile,
      alternativeMobile: order.alternativeMobile,
      cateringLocation: order.cateringLocation,
      eventAddress: order.eventAddress,
      city: order.city,
      pinCode: order.pinCode,
      landmark: order.landmark,
      eventType: order.eventType,
      orderDate: order.orderDate,
      deliveryTime: order.deliveryTime,
      guestCount: order.guestCount,
      createdAt: now,
      updatedAt: now,
      items,
      status: order.kitchenSheetStatus || 'Not Prepared',
      cookingInstructions: order.notes || '',
      chefNotes: '',
      pdfLanguage: defaultLang,
    };

    return newSheet;
  },

  save(sheet: KitchenOrderSheet): KitchenOrderSheet {
    const sheets = this.getAll();
    const idx = sheets.findIndex((s) => s.orderId === sheet.orderId);
    const updatedSheet: KitchenOrderSheet = {
      ...sheet,
      updatedAt: new Date().toISOString(),
    };

    if (idx >= 0) {
      sheets[idx] = updatedSheet;
    } else {
      sheets.push(updatedSheet);
    }

    localStorage.setItem(KITCHEN_SHEETS_KEY, JSON.stringify(sheets));

    try {
      const order = orderService.getById(sheet.orderId);
      if (order && order.kitchenSheetStatus !== sheet.status) {
        orderService.update(sheet.orderId, { kitchenSheetStatus: sheet.status }).catch(() => {});
      }
    } catch {
      // safe fallback
    }

    // Persist to Supabase site_settings cleanly
    if (isSupabaseConfigured) {
      upsertVerifiedSiteSetting(SITE_SETTING_KITCHEN_SHEETS_KEY, sheets).catch(() => {});
    }

    return updatedSheet;
  },

  updateStatus(orderId: string, status: KitchenPrepStatus): KitchenOrderSheet | undefined {
    const sheet = this.getByOrderId(orderId);
    if (!sheet) {
      const order = orderService.getById(orderId);
      if (!order) return undefined;
      const newSheet = this.getOrCreateForOrder(order);
      newSheet.status = status;
      return this.save(newSheet);
    }
    sheet.status = status;
    return this.save(sheet);
  },

  delete(orderId: string, orderNumber?: string): void {
    const sheets = this.getAll().filter((s) => {
      if (s.orderId === orderId) return false;
      if (orderNumber && s.orderId === orderNumber) return false;
      return true;
    });
    localStorage.setItem(KITCHEN_SHEETS_KEY, JSON.stringify(sheets));

    if (isSupabaseConfigured) {
      upsertVerifiedSiteSetting(SITE_SETTING_KITCHEN_SHEETS_KEY, sheets).catch((err) => {
        console.warn('[kitchenSheetService] Failed to sync kitchen sheet removal:', err);
      });
    }
  },
};

// Initial background sync
if (typeof window !== 'undefined' && isSupabaseConfigured) {
  setTimeout(() => {
    kitchenSheetService.syncFromSupabase().catch(() => {});
  }, 2200);
}
