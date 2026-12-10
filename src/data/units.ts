export interface UnitDefinition {
  id: string;
  labelEn: string;
  labelTa: string;
  shortEn: string;
  shortTa: string;
  allowDecimals: boolean;
  step: string;
  min: number;
}

export const MEASUREMENT_UNITS: UnitDefinition[] = [
  { id: 'Kilograms', labelEn: 'Kilograms (KG)', labelTa: 'கிலோகிராம் (KG)', shortEn: 'KG', shortTa: 'கிலோ', allowDecimals: true, step: '0.1', min: 0.01 },
  { id: 'Grams', labelEn: 'Grams (G)', labelTa: 'கிராம் (G)', shortEn: 'G', shortTa: 'கிராம்', allowDecimals: true, step: '10', min: 1 },
  { id: 'Litres', labelEn: 'Litres (L)', labelTa: 'லிட்டர் (L)', shortEn: 'L', shortTa: 'லிட்டர்', allowDecimals: true, step: '0.1', min: 0.01 },
  { id: 'Millilitres', labelEn: 'Millilitres (ML)', labelTa: 'மில்லிலிட்டர் (ML)', shortEn: 'ML', shortTa: 'மி.லி', allowDecimals: true, step: '50', min: 1 },
  { id: 'Pieces', labelEn: 'Pieces (Pcs)', labelTa: 'எண்ணிக்கை (Pcs)', shortEn: 'Pcs', shortTa: 'எண்ணிக்கை', allowDecimals: false, step: '1', min: 1 },
  { id: 'Guests', labelEn: 'People / Guests', labelTa: 'விருந்தினர்கள்', shortEn: 'Guests', shortTa: 'விருந்தினர்கள்', allowDecimals: false, step: '1', min: 1 },
  { id: 'Plates', labelEn: 'Plates', labelTa: 'தட்டுகள்', shortEn: 'Plates', shortTa: 'தட்டு', allowDecimals: false, step: '1', min: 1 },
  { id: 'Bottles', labelEn: 'Bottles', labelTa: 'பாட்டில்கள்', shortEn: 'Bottles', shortTa: 'பாட்டில்கள்', allowDecimals: false, step: '1', min: 1 },
  { id: 'Meals', labelEn: 'Meals', labelTa: 'சாப்பாடு', shortEn: 'Meals', shortTa: 'சாப்பாடு', allowDecimals: false, step: '1', min: 1 },
  { id: 'Cups', labelEn: 'Cups', labelTa: 'கப்புகள்', shortEn: 'Cups', shortTa: 'கப்', allowDecimals: false, step: '1', min: 1 },
  { id: 'Boxes', labelEn: 'Boxes', labelTa: 'பெட்டிகள்', shortEn: 'Boxes', shortTa: 'பெட்டி', allowDecimals: false, step: '1', min: 1 },
  { id: 'Packets', labelEn: 'Packets', labelTa: 'பாக்கெட்டுகள்', shortEn: 'Pkts', shortTa: 'பாக்கெட்', allowDecimals: false, step: '1', min: 1 },
  { id: 'Portions', labelEn: 'Portions', labelTa: 'பங்குகள்', shortEn: 'Portions', shortTa: 'பங்கு', allowDecimals: false, step: '1', min: 1 },
];

const UNIT_ALIAS_MAP: Record<string, string> = {
  kg: 'Kilograms',
  kilogram: 'Kilograms',
  kilograms: 'Kilograms',
  g: 'Grams',
  gm: 'Grams',
  gms: 'Grams',
  gram: 'Grams',
  grams: 'Grams',
  l: 'Litres',
  ltr: 'Litres',
  litre: 'Litres',
  litres: 'Litres',
  liter: 'Litres',
  liters: 'Litres',
  ml: 'Millilitres',
  millilitre: 'Millilitres',
  millilitres: 'Millilitres',
  milliliter: 'Millilitres',
  pcs: 'Pieces',
  pc: 'Pieces',
  piece: 'Pieces',
  pieces: 'Pieces',
  people: 'Guests',
  guest: 'Guests',
  guests: 'Guests',
  pax: 'Guests',
  plate: 'Plates',
  plates: 'Plates',
  bottle: 'Bottles',
  bottles: 'Bottles',
  meal: 'Meals',
  meals: 'Meals',
  cup: 'Cups',
  cups: 'Cups',
  box: 'Boxes',
  boxes: 'Boxes',
  pkt: 'Packets',
  pkts: 'Packets',
  packet: 'Packets',
  packets: 'Packets',
  portion: 'Portions',
  portions: 'Portions',
};

export function normalizeUnitId(unit?: string): string {
  if (!unit) return 'Pieces';
  const clean = unit.trim().toLowerCase();
  return UNIT_ALIAS_MAP[clean] || unit.trim();
}

export function getUnitDefinition(unit?: string): UnitDefinition | undefined {
  if (!unit) return undefined;
  const canonical = normalizeUnitId(unit).toLowerCase();
  return MEASUREMENT_UNITS.find(
    (u) =>
      u.id.toLowerCase() === canonical ||
      u.shortEn.toLowerCase() === canonical
  );
}

export function formatUnitLabel(unit?: string, isTamil = false): string {
  if (!unit) return isTamil ? 'குறிப்பிடப்படவில்லை' : 'Not specified';
  const found = getUnitDefinition(unit);
  if (!found) return unit;
  return isTamil ? found.shortTa : found.shortEn;
}

/**
 * Suggested default unit and available unit options based on category.
 * Dishes can override this individually.
 */
export const CATEGORY_UNIT_SUGGESTIONS: Record<string, { defaultUnit: string; options: string[] }> = {
  beverages: {
    defaultUnit: 'Cups',
    options: ['Cups', 'Litres', 'Millilitres', 'Bottles'],
  },
  'bonda-bajji': {
    defaultUnit: 'Pieces',
    options: ['Pieces', 'Kilograms', 'Grams', 'Packets'],
  },
  starters: {
    defaultUnit: 'Pieces',
    options: ['Pieces', 'Kilograms', 'Grams', 'Portions'],
  },
  'vada-varieties': {
    defaultUnit: 'Pieces',
    options: ['Pieces', 'Kilograms', 'Grams'],
  },
  'variety-rice': {
    defaultUnit: 'Kilograms',
    options: ['Kilograms', 'Grams', 'Plates', 'Portions'],
  },
  'meals-sides': {
    defaultUnit: 'Meals',
    options: ['Meals', 'Guests', 'Plates', 'Kilograms', 'Litres', 'Bottles', 'Pieces'],
  },
  'payasam-varieties': {
    defaultUnit: 'Litres',
    options: ['Litres', 'Millilitres', 'Cups'],
  },
  'indian-breads': {
    defaultUnit: 'Pieces',
    options: ['Pieces', 'Packets', 'Plates'],
  },
  'gravy-varieties': {
    defaultUnit: 'Litres',
    options: ['Litres', 'Kilograms', 'Grams', 'Portions'],
  },
  'halwa-sweets': {
    defaultUnit: 'Kilograms',
    options: ['Kilograms', 'Grams', 'Boxes', 'Pieces'],
  },
  sweets: {
    defaultUnit: 'Pieces',
    options: ['Pieces', 'Kilograms', 'Grams', 'Boxes'],
  },
  tiffin: {
    defaultUnit: 'Pieces',
    options: ['Pieces', 'Plates', 'Portions', 'Kilograms'],
  },
  accompaniments: {
    defaultUnit: 'Kilograms',
    options: ['Kilograms', 'Grams', 'Litres', 'Portions'],
  },
  'special-counters': {
    defaultUnit: 'Portions',
    options: ['Portions', 'Guests', 'Cups', 'Pieces'],
  },
};

/**
 * Returns the recommended unit configuration for a dish
 */
export function getDishUnitConfig(categoryId?: string, customDefault?: string, customSupported?: string[]): {
  defaultUnit: string;
  options: string[];
} {
  if (customDefault && customSupported && customSupported.length > 0) {
    return {
      defaultUnit: customDefault,
      options: customSupported,
    };
  }

  const catConfig = categoryId ? CATEGORY_UNIT_SUGGESTIONS[categoryId] : undefined;
  if (catConfig) {
    return {
      defaultUnit: customDefault || catConfig.defaultUnit,
      options: customSupported && customSupported.length > 0 ? customSupported : catConfig.options,
    };
  }

  return {
    defaultUnit: customDefault || 'Kilograms',
    options:
      customSupported && customSupported.length > 0
        ? customSupported
        : ['Kilograms', 'Grams', 'Litres', 'Millilitres', 'Pieces', 'Guests', 'Plates', 'Bottles', 'Meals'],
  };
}

/**
 * Formats a quantity with its unit for clean display
 */
export function formatQuantityWithUnit(qty: number | null | undefined, unit?: string, isTamil = false): string {
  if (qty === null || qty === undefined || Number.isNaN(qty)) {
    return isTamil ? 'குறிப்பிடப்படவில்லை' : 'Not specified';
  }
  const formattedQty = Number.isInteger(qty) ? String(qty) : String(Number(qty.toFixed(3)));
  if (!unit) return formattedQty;
  return `${formattedQty} ${formatUnitLabel(unit, isTamil)}`;
}
