import { siteConfig } from '../config/site';
import type { Order } from '../types/admin';
import type { Translations } from '../locales/en';
import { isNormalMeals, NORMAL_MEALS_DEFAULT_ITEMS } from '../data/normalMeals';
import {
  formatOrderItemQuantity,
  getLocalizedDishName,
  localizeOrderItemNotes,
  type SupportedLanguage,
} from './foodLocalization';

export const generateWhatsAppLink = (order: Order, t: Translations): string => {
  let number = siteConfig.whatsappNumber;
  const lang: SupportedLanguage = t.lang === 'ta' ? 'ta' : 'en';
  const isTa = lang === 'ta';

  // Ensure international format without '+' sign, assuming India (91) if it's 10 digits
  if (number.startsWith('+')) {
    number = number.substring(1);
  } else if (number.length === 10) {
    number = `91${number}`;
  }

  let message = t.waHeader;
  message += `${t.waOrderId}: ${order.orderNumber || order.id}\n\n`;

  message += `${t.waCustomerDetails}\n`;
  message += `${t.waCustomerName}: ${order.customerName}\n`;
  message += `${t.waMobile}: ${order.mobile}\n`;
  message += `${t.waDeliveryDate}: ${order.orderDate}\n`;
  if (order.eventType?.trim()) {
    message += `${t.waEventType}: ${order.eventType.trim()}\n`;
  }
  if (order.cateringLocation?.trim()) {
    message += `${t.waCateringLocation}: ${order.cateringLocation.trim()}\n`;
  }
  if (order.eventAddress?.trim()) {
    message += `${t.waCateringAddress}: ${order.eventAddress.trim()}\n`;
  }
  if (order.city?.trim()) {
    message += `${t.waCity}: ${order.city.trim()}\n`;
  }
  if (order.pinCode?.trim()) {
    message += `${t.waPinCode}: ${order.pinCode.trim()}\n`;
  }
  if (order.landmark?.trim()) {
    message += `${t.waLandmark}: ${order.landmark.trim()}\n`;
  }
  message += `\n`;

  message += `${t.waCateringDetails}\n`;
  message += `${t.waNumberOfPeople}: ${
    order.guestCount !== null && order.guestCount !== undefined && order.guestCount > 0
      ? `${order.guestCount}`
      : t.waNotProvided
  }\n\n`;

  message += `${t.waSelectedDishes}\n`;
  order.items.forEach((item, index) => {
    const isNormal = isNormalMeals(item.dishId) || isNormalMeals(item.dishName);
    if (isNormal) {
      const plates = item.quantity || order.guestCount || 1;
      const platesText = isTa ? `${plates} நபர்களுக்கான சாப்பாடு` : `${plates} Plates`;
      const name = getLocalizedDishName(item.dishId, item.dishName, lang, item.dishNameTa);
      message += `${index + 1}. ${name} – ${platesText}\n`;
      message += `   📋 ${isTa ? 'உள்ளடங்கிய உணவுகள்' : 'Included Items'}:\n`;
      NORMAL_MEALS_DEFAULT_ITEMS.forEach((d, dIdx) => {
        message += `      ${dIdx + 1}. ${getLocalizedDishName(d.dishId, d.dishName, lang, d.dishNameTa)}\n`;
      });
    } else {
      const displayName = getLocalizedDishName(item.dishId, item.dishName, lang, item.dishNameTa);
      const fqMatch = (order.foodQuantities ?? []).find(
        (fq) =>
          fq.dishId === item.dishId ||
          fq.dishName.toLowerCase() === item.dishName.toLowerCase()
      );
      const effectiveQty = item.quantity ?? fqMatch?.quantity;
      const effectiveUnit = item.unit || fqMatch?.unit;
      const qtyFmt =
        effectiveQty !== undefined && effectiveQty !== null && effectiveQty > 0
          ? ` (${formatOrderItemQuantity(effectiveQty, effectiveUnit, lang).combined})`
          : '';
      message += `${index + 1}. ${displayName}${qtyFmt}\n`;
      if (item.notes) {
        const localNotes = localizeOrderItemNotes(item.notes, lang);
        if (localNotes) {
          message += `   🌿 ${localNotes}\n`;
        }
      }
    }
  });
  message += `\n`;

  // Item-wise food quantities section
  message += `${t.waAdditionalQuantities}\n`;
  const quantities = order.foodQuantities ?? [];
  if (quantities.length > 0) {
    quantities.forEach((fq, index) => {
      const displayName = getLocalizedDishName(fq.dishId, fq.dishName, lang);
      const formattedQty = formatOrderItemQuantity(fq.quantity, fq.unit || 'Kilograms', lang).combined;
      message += `${index + 1}. ${displayName} – ${formattedQty}\n`;
    });
  } else {
    message += `${t.waNoneKg}\n`;
  }
  message += `\n`;

  message += `${t.waAdditionalReq}\n`;
  message += `${order.notes || t.waNone}\n\n`;

  message += t.waFooter;

  const encodedMessage = encodeURIComponent(message);
  return `https://wa.me/${number}?text=${encodedMessage}`;
};
