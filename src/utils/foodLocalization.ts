import { categories as staticCategories } from '../data/menu';
import { NORMAL_MEALS_DEFAULT_ITEMS } from '../data/normalMeals';
import { en } from '../locales/en';
import { ta } from '../locales/ta';
import { formatUnitLabel, formatQuantityWithUnit } from '../data/units';

export type SupportedLanguage = 'en' | 'ta';

interface DishTranslationMeta {
  dishId?: string;
  en: string;
  ta: string;
  categoryId?: string;
}

export const CATEGORY_UUID_TO_SLUG: Record<string, string> = {
  'c0000000-0000-0000-0000-000000000001': 'starters',
  'c0000000-0000-0000-0000-000000000002': 'bonda-bajji',
  'c0000000-0000-0000-0000-000000000003': 'beverages',
  'c0000000-0000-0000-0000-000000000004': 'variety-rice',
  'c0000000-0000-0000-0000-000000000005': 'meals-sides',
  'c0000000-0000-0000-0000-000000000006': 'vada-varieties',
  'c0000000-0000-0000-0000-000000000007': 'payasam-varieties',
  'c0000000-0000-0000-0000-000000000008': 'indian-breads',
  'c0000000-0000-0000-0000-000000000009': 'gravy-varieties',
  'c0000000-0000-0000-0000-000000000010': 'halwa-sweets',
  'c0000000-0000-0000-0000-000000000011': 'sweets',
  'c0000000-0000-0000-0000-000000000012': 'tiffin',
  'c0000000-0000-0000-0000-000000000013': 'accompaniments',
  'c0000000-0000-0000-0000-000000000014': 'special-counters',
};

const CATEGORY_TEXT_TO_SLUG: Record<string, string> = {
  starters: 'starters',
  starter: 'starters',
  'bonda & bajji': 'bonda-bajji',
  'bonda-bajji': 'bonda-bajji',
  beverages: 'beverages',
  beverage: 'beverages',
  'variety rice': 'variety-rice',
  'variety-rice': 'variety-rice',
  'rice varieties': 'variety-rice',
  'rice-varieties': 'variety-rice',
  'meals & sides': 'meals-sides',
  'meals-sides': 'meals-sides',
  'vada varieties': 'vada-varieties',
  'vada-varieties': 'vada-varieties',
  'payasam varieties': 'payasam-varieties',
  'payasam-varieties': 'payasam-varieties',
  'indian breads': 'indian-breads',
  'indian-breads': 'indian-breads',
  'gravy varieties': 'gravy-varieties',
  'gravy-varieties': 'gravy-varieties',
  halwa: 'halwa-sweets',
  'halwa & sweets': 'halwa-sweets',
  'halwa-sweets': 'halwa-sweets',
  sweets: 'sweets',
  'traditional sweets': 'sweets',
  tiffin: 'tiffin',
  'tiffin varieties': 'tiffin',
  accompaniments: 'accompaniments',
  'special counters': 'special-counters',
  'special-counters': 'special-counters',
  breakfast: 'breakfast',
  'main course': 'main-course',
  'main-course': 'main-course',
  snacks: 'snacks',
  desserts: 'desserts',
  'vegetable side dishes': 'vegetable-side-dishes',
  'vegetable-side-dishes': 'vegetable-side-dishes',
  chutneys: 'chutneys',
  'sambar varieties': 'sambar-varieties',
  'sambar-varieties': 'sambar-varieties',
  'rasam varieties': 'rasam-varieties',
  'rasam-varieties': 'rasam-varieties',
  'banana leaf meals': 'banana-leaf-meals',
  'banana-leaf-meals': 'banana-leaf-meals',
  'normal meals': 'normal-meals',
  'normal-meals': 'normal-meals',
  'customized meals': 'customized-meals',
  'customized-meals': 'customized-meals',
  'special menu items': 'special-menu-items',
  'special-menu-items': 'special-menu-items',
  general: 'general',
};

// Legacy phonetic Tamil strings preserved solely to normalize older saved order snapshots cleanly
const LEGACY_TA_TO_EN: Record<string, string> = {
  'பனானா லீஃப் மீல்ஸ்': 'Banana Leaf Meals',
  'சாம்பார் ரைஸ்': 'Sambar Rice',
  'டாமரிண்ட் ரைஸ்': 'Tamarind Rice',
  'லெமன் ரைஸ்': 'Lemon Rice',
  'கர்ட் ரைஸ்': 'Curd Rice',
  'டொமேட்டோ ரைஸ்': 'Tomato Rice',
  'கோகோநட் ரைஸ்': 'Coconut Rice',
  'கறி லீவ்ஸ் ரைஸ்': 'Curry Leaves Rice',
  'பெப்பர் ரைஸ்': 'Pepper Rice',
  'கோபி ரைஸ்': 'Gobi Rice',
  'மேங்கோ ரைஸ்': 'Mango Rice',
  'வெஜ் பிரியாணி': 'Veg Biryani',
  'வெஜ் புலாவ்': 'Veg Pulao',
  'வெஜ் ரோல்': 'Veg Roll',
  'வெஜ் கட்லெட்': 'Veg Cutlet',
  'வெஜ் லாலிபாப்': 'Veg Lollipop',
  'வெஜ் வஞ்சரம்': 'Veg Vanjaram',
  'வெஜ் குருமா': 'Veg Kurma',
  'டீ': 'Tea',
  'பாதாம் மில்க்': 'Badam Milk',
  'வெல்கம் ஜூஸ்': 'Welcome Juice',
  'ஃப்ரெஷ் ஜூஸ்': 'Fresh Juice',
  'பட்டர்மில்க்': 'Buttermilk',
  'பிக்கிள்': 'Pickle',
  'பனானா': 'Banana',
  'வாட்டர் பாட்டில்': 'Water Bottle',
  'பொட்டேட்டோ சிப்ஸ்': 'Potato Chips',
  'பனானா சிப்ஸ்': 'Banana Chips',
  'டபியோகா சிப்ஸ்': 'Tapioca Chips',
  'கோகோநட் சட்னி': 'Coconut Chutney',
  'டொமேட்டோ தொக்கு': 'Tomato Thokku',
  'டொமேட்டோ சட்னி': 'Tomato Chutney',
  'பீநட் சட்னி': 'Peanut Chutney',
  'பொட்டேட்டோ மசாலா': 'Potato Masala',
  'பொட்டேட்டோ போண்டா': 'Potato Bonda',
  'ஆனியன் போண்டா': 'Onion Bonda',
  'ஆனியன் வடை': 'Onion Vada',
  'ஆனியன் ஊத்தப்பம்': 'Onion Uthappam',
  'மெது வடை': 'Medu Vada',
  'கர்ட் வடை': 'Curd Vada',
  'மசால் வடை': 'Masal Vada',
  'மசால் போண்டா': 'Masal Bonda',
  'சன்னா மசாலா': 'Chana Masala',
  'ரைஸ்': 'Rice',
  'டொமேட்டோ ரசம்': 'Tomato Rasam',
  'பெப்பர் ரசம்': 'Pepper Rasam',
  'பைனாப்பிள் ரசம்': 'Pineapple Rasam',
  'கார்லிக் ரசம்': 'Garlic Rasam',
  'பீட்டல் லீஃப் பாயசம்': 'Betel Leaf Payasam',
  'மூங் தால் பாயசம்': 'Moong Dal Payasam',
  'ஸ்வீட் பொங்கல்': 'Sweet Pongal',
  'மைசூர் பாக்': 'Mysore Pak',
  'கீ மைசூர் பாக்': 'Ghee Mysore Pak',
  'கீ லட்டு': 'Ghee Laddu',
  'கீ பொடி தோசை': 'Ghee Podi Dosa',
  'கீ தோசை': 'Ghee Dosa',
  'வீட் தோசை': 'Wheat Dosa',
  'மில்லட் தோசை வெரைட்டீஸ்': 'Millet Dosa Varieties',
  'மசால் தோசை': 'Masal Dosa',
  'ரா பனானா பஜ்ஜி': 'Raw Banana Bajji',
  'சில்லி பஜ்ஜி': 'Chilli Bajji',
  'கேஷ்யூ பக்கோடா': 'Cashew Pakoda',
  'காட்டன் கேண்டி': 'Cotton Candy',
  'ஃப்ரூட் சாலட்': 'Fruit Salad',
  'சிறுதானிய தோசை வெரைட்டீஸ்': 'Millet Dosa Varieties',
  'பகாலா பாத்': 'Bagala Bath',
  'கல்கண்டு ரைஸ்': 'Kalkandu Rice',
  'லெமன் சேவை': 'Lemon Sevai',
  'டாமரிண்ட் சேவை': 'Tamarind Sevai',
  'கறிவேப்பிலை சாதம்': 'Curry Leaves Rice',
  'கொண்டைக் கடலை (சுண்டல்)': 'Sundal',
};

const GROUP_TRANSLATIONS_EN_TO_TA: Record<string, string> = {
  'rice varieties': 'சாத வகைகள்',
  'kuzhambu & gravies': 'சாம்பார் & குழம்பு வகைகள்',
  'vegetable side dishes': 'காய்கறி துணை உணவுகள்',
  'accompaniments & crunchies': 'தொட்டுக்கைகள் & வறுவல்கள்',
  'sweets & desserts': 'இனிப்புகள்',
  'sweets': 'இனிப்பு வகைகள்',
  'tiffin': 'சிற்றுண்டி (டிஃபின்)',
  'includes': 'உள்ளடக்கியவை',
  'included': 'உள்ளடக்கியவை',
  'customized banana leaf meals': 'விருப்பத்திற்கேற்ற வாழை இலை சாப்பாடு',
  'banana leaf meals (customized)': 'விருப்பத்திற்கேற்ற வாழை இலை சாப்பாடு',
};

const ID_TO_META = new Map<string, DishTranslationMeta>();
const EN_LOWER_TO_META = new Map<string, DishTranslationMeta>();
const TA_TO_META = new Map<string, DishTranslationMeta>();

function registerMeta(meta: DishTranslationMeta) {
  if (meta.dishId && !ID_TO_META.has(meta.dishId)) {
    ID_TO_META.set(meta.dishId, meta);
  }
  const enKey = meta.en.trim().toLowerCase();
  if (enKey && !EN_LOWER_TO_META.has(enKey)) {
    EN_LOWER_TO_META.set(enKey, meta);
  }
  const taKey = meta.ta.trim().toLowerCase();
  if (taKey && !TA_TO_META.has(taKey)) {
    TA_TO_META.set(taKey, meta);
  }
}

// 1. Seed all static built-in menu categories & dishes
staticCategories.forEach((cat) => {
  cat.items.forEach((item) => {
    const enName = (en.dishes as Record<string, string>)[item.id] || item.name;
    const taName =
      (ta.dishes as Record<string, string>)[item.id] ||
      (ta.dishTranslationsByEnglishName as Record<string, string>)[enName] ||
      enName;
    registerMeta({
      dishId: item.id,
      en: enName,
      ta: taName,
      categoryId: cat.id,
    });
  });
});

// 2. Seed all English->Tamil dictionary entries & variants
Object.entries(ta.dishTranslationsByEnglishName || {}).forEach(([enName, taName]) => {
  const existing = EN_LOWER_TO_META.get(enName.trim().toLowerCase());
  registerMeta({
    dishId: existing?.dishId,
    en: enName,
    ta: taName,
    categoryId:
      existing?.categoryId ||
      (enName.toLowerCase() === 'sundal' ? 'starters' : undefined),
  });
});

// 3. Register Normal Meals default items
NORMAL_MEALS_DEFAULT_ITEMS.forEach((item) => {
  const existing = ID_TO_META.get(item.dishId);
  if (existing && !TA_TO_META.has(item.dishNameTa.toLowerCase())) {
    TA_TO_META.set(item.dishNameTa.toLowerCase(), existing);
  }
});

function readLocalJson<T>(key: string, fallback: T): T {
  if (typeof window === 'undefined' || !window.localStorage) return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

interface DynamicDishCache {
  enById: Map<string, string>;
  taById: Map<string, string>;
  catById: Map<string, string>;
  metaByEnLower: Map<string, { id: string; en: string; ta?: string; categoryId?: string }>;
  metaByTaLower: Map<string, { id: string; en: string; ta?: string; categoryId?: string }>;
}

function getDynamicDishCache(): DynamicDishCache {
  const adminDishes = readLocalJson<
    Array<{ id: string; name: string; nameTa?: string; categoryId?: string }>
  >('annapoorna_admin_dishes', []);
  const overrides = readLocalJson<
    Record<string, { name?: string; nameTa?: string; categoryId?: string }>
  >('annapoorna_dish_overrides', {});
  const customTamil = readLocalJson<Record<string, string>>('annapoorna_dish_tamil_names', {});

  const enById = new Map<string, string>();
  const taById = new Map<string, string>();
  const catById = new Map<string, string>();
  const metaByEnLower = new Map<
    string,
    { id: string; en: string; ta?: string; categoryId?: string }
  >();
  const metaByTaLower = new Map<
    string,
    { id: string; en: string; ta?: string; categoryId?: string }
  >();

  adminDishes.forEach((d) => {
    const ovr = overrides[d.id] || {};
    const finalEn = (ovr.name || d.name || '').trim();
    const finalTa = (ovr.nameTa || customTamil[d.id] || d.nameTa || '').trim();
    const finalCat = ovr.categoryId || d.categoryId;
    if (finalEn) {
      enById.set(d.id, finalEn);
      metaByEnLower.set(finalEn.toLowerCase(), {
        id: d.id,
        en: finalEn,
        ta: finalTa || undefined,
        categoryId: finalCat,
      });
    }
    if (finalTa) {
      taById.set(d.id, finalTa);
      metaByTaLower.set(finalTa.toLowerCase(), {
        id: d.id,
        en: finalEn,
        ta: finalTa,
        categoryId: finalCat,
      });
    }
    if (finalCat) catById.set(d.id, finalCat);
  });

  Object.entries(overrides).forEach(([id, ovr]) => {
    if (ovr.name) enById.set(id, ovr.name);
    if (ovr.nameTa) taById.set(id, ovr.nameTa);
    if (ovr.categoryId) catById.set(id, ovr.categoryId);
  });

  Object.entries(customTamil).forEach(([id, val]) => {
    if (val && !taById.has(id)) taById.set(id, val);
  });

  return { enById, taById, catById, metaByEnLower, metaByTaLower };
}

/**
 * Normalizes a category UUID, slug, or display name into a canonical slug.
 */
export function normalizeCategorySlug(categoryIdOrName?: string): string {
  if (!categoryIdOrName) return '';
  const trimmed = categoryIdOrName.trim();
  if (!trimmed) return '';
  if (CATEGORY_UUID_TO_SLUG[trimmed]) {
    return CATEGORY_UUID_TO_SLUG[trimmed];
  }
  const lower = trimmed.toLowerCase();
  if (CATEGORY_TEXT_TO_SLUG[lower]) {
    return CATEGORY_TEXT_TO_SLUG[lower];
  }
  // Check Tamil category names in reverse
  for (const [slug, label] of Object.entries(ta.categories)) {
    if (label.trim().toLowerCase() === lower) {
      return slug;
    }
  }
  for (const [slug, label] of Object.entries(en.categories)) {
    if (label.trim().toLowerCase() === lower) {
      return slug;
    }
  }
  return lower;
}

/**
 * Resolves the accurate category slug for an order item without ever forcing `'starters'`
 * onto non-starter items. Fixes legacy snapshots where `category_id` fell back to `'starters'`.
 */
export function resolveDishCategoryId(
  dishId?: string,
  dishName?: string,
  explicitCategoryId?: string
): string {
  const dyn = getDynamicDishCache();
  const cleanId = dishId?.trim() || '';
  const cleanName = dishName?.trim() || '';
  const nameLower = cleanName.toLowerCase();

  let catalogCat =
    (cleanId ? dyn.catById.get(cleanId) : undefined) ||
    (cleanId ? ID_TO_META.get(cleanId)?.categoryId : undefined);

  if (!catalogCat && nameLower) {
    const legacyEn = LEGACY_TA_TO_EN[cleanName];
    const lookupName = (legacyEn || cleanName).toLowerCase();
    catalogCat =
      dyn.metaByEnLower.get(lookupName)?.categoryId ||
      dyn.metaByTaLower.get(nameLower)?.categoryId ||
      EN_LOWER_TO_META.get(lookupName)?.categoryId ||
      TA_TO_META.get(nameLower)?.categoryId;

    if (!catalogCat && nameLower.includes('banana leaf')) {
      catalogCat = 'meals-sides';
    } else if (!catalogCat && nameLower.includes('normal meal')) {
      catalogCat = 'meals-sides';
    }
  }

  const normalizedExplicit = normalizeCategorySlug(explicitCategoryId);

  if (
    normalizedExplicit &&
    normalizedExplicit !== 'starters' &&
    normalizedExplicit !== 'general'
  ) {
    return normalizedExplicit;
  }

  if (catalogCat) {
    return normalizeCategorySlug(catalogCat) || catalogCat;
  }

  if (normalizedExplicit === 'starters') {
    return 'starters';
  }

  return 'general';
}

/**
 * Returns a localized dish name for English or Tamil.
 * Automatically resolves reverse Tamil->English and upgrades legacy phonetic Tamil names.
 */
export function getLocalizedDishName(
  dishId: string | undefined,
  canonicalOrStoredName: string | undefined,
  lang: SupportedLanguage,
  explicitTamilName?: string
): string {
  const rawId = dishId?.trim() || '';
  const rawName = (canonicalOrStoredName || '').trim();
  const rawLower = rawName.toLowerCase();

  // Customized Banana Leaf Meals special case
  if (
    rawLower === 'banana leaf meals (customized)' ||
    rawLower === 'customized banana leaf meals' ||
    rawLower === 'விருப்பத்திற்கேற்ற வாழை இலை சாப்பாடு' ||
    rawLower.includes('banana leaf meals (customized)')
  ) {
    return lang === 'ta'
      ? 'விருப்பத்திற்கேற்ற வாழை இலை சாப்பாடு'
      : 'Customized Banana Leaf Meals';
  }

  const dyn = getDynamicDishCache();
  const staticById = rawId ? ID_TO_META.get(rawId) : undefined;
  const legacyEn = rawName ? LEGACY_TA_TO_EN[rawName] : undefined;
  const nameLookup = (legacyEn || rawName).toLowerCase();

  const dynByEn = nameLookup ? dyn.metaByEnLower.get(nameLookup) : undefined;
  const dynByTa = rawLower ? dyn.metaByTaLower.get(rawLower) : undefined;
  const staticByEn = nameLookup ? EN_LOWER_TO_META.get(nameLookup) : undefined;
  const staticByTa = rawLower ? TA_TO_META.get(rawLower) : undefined;

  if (lang === 'ta') {
    if (explicitTamilName?.trim()) {
      const exp = explicitTamilName.trim();
      const mapped = LEGACY_TA_TO_EN[exp];
      if (mapped && EN_LOWER_TO_META.has(mapped.toLowerCase())) {
        return EN_LOWER_TO_META.get(mapped.toLowerCase())!.ta;
      }
      return exp;
    }

    const dynTa = (rawId ? dyn.taById.get(rawId) : undefined) || dynByEn?.ta || dynByTa?.ta;
    if (dynTa) {
      const upgraded = LEGACY_TA_TO_EN[dynTa];
      if (upgraded && EN_LOWER_TO_META.has(upgraded.toLowerCase())) {
        return EN_LOWER_TO_META.get(upgraded.toLowerCase())!.ta;
      }
      return dynTa;
    }

    if (staticByEn?.ta) return staticByEn.ta;
    if (staticById?.ta) return staticById.ta;
    if (staticByTa?.ta) return staticByTa.ta;
    if (rawId && (ta.dishes as Record<string, string>)[rawId]) {
      return (ta.dishes as Record<string, string>)[rawId];
    }
    return rawName || (rawId ? (ta.dishes as Record<string, string>)[rawId] || rawId : '');
  }

  // English mode
  const dynEn = (rawId ? dyn.enById.get(rawId) : undefined) || dynByTa?.en || dynByEn?.en;
  if (dynEn && !/[\u0B80-\u0BFF]/.test(dynEn)) {
    return dynEn;
  }
  if (legacyEn) return legacyEn;
  if (staticByTa?.en) return staticByTa.en;
  if (staticById?.en) return staticById.en;
  if (rawId && (en.dishes as Record<string, string>)[rawId]) {
    return (en.dishes as Record<string, string>)[rawId];
  }
  return rawName || '';
}

/**
 * Returns the localized category display name.
 */
export function getLocalizedCategoryName(
  categoryIdOrName: string | undefined,
  lang: SupportedLanguage,
  fallbackName?: string
): string {
  const slug = normalizeCategorySlug(categoryIdOrName || fallbackName);
  const dict = lang === 'ta' ? ta.categories : en.categories;
  if (slug && dict[slug]) {
    return dict[slug];
  }
  if (categoryIdOrName && dict[categoryIdOrName.toLowerCase()]) {
    return dict[categoryIdOrName.toLowerCase()];
  }
  if (fallbackName) {
    const fbSlug = normalizeCategorySlug(fallbackName);
    if (fbSlug && dict[fbSlug]) return dict[fbSlug];
    return fallbackName;
  }
  return lang === 'ta' ? ta.categories.general || 'பிற உணவுகள்' : 'General';
}

/**
 * Translates structured order item notes (e.g., Customized Banana Leaf sub-items
 * or Normal Meals `Included: Rice, Sambar, ...`) into the target language.
 */
export function localizeOrderItemNotes(
  notes: string | undefined,
  lang: SupportedLanguage
): string | undefined {
  if (!notes || !notes.trim()) return undefined;
  const trimmed = notes.trim();

  // Translate "Includes: Group: dish1, dish2 | Group2: dish3" or "Included: dish1, dish2"
  const translateCommaDishes = (listStr: string): string =>
    listStr
      .split(',')
      .map((token) => {
        const clean = token.trim();
        if (!clean) return '';
        return getLocalizedDishName(undefined, clean, lang);
      })
      .filter(Boolean)
      .join(', ');

  // Handle piped customizer segments
  if (trimmed.includes('Includes:') || trimmed.includes('Included:') || trimmed.includes('உள்ளடக்கியவை:')) {
    const isIncludedOnly = trimmed.startsWith('Included:') || trimmed.startsWith('உள்ளடக்கியவை:');
    const prefixRemoved = trimmed
      .replace(/^Includes:\s*/i, '')
      .replace(/^Included:\s*/i, '')
      .replace(/^உள்ளடக்கியவை:\s*/, '');

    const segments = prefixRemoved.split('|').map((seg) => seg.trim()).filter(Boolean);
    const translatedSegments = segments.map((seg) => {
      const colonIdx = seg.indexOf(':');
      if (colonIdx !== -1) {
        const groupRaw = seg.slice(0, colonIdx).trim();
        const itemsRaw = seg.slice(colonIdx + 1).trim();
        const groupLower = groupRaw.toLowerCase();

        let groupTranslated = groupRaw;
        if (lang === 'ta') {
          groupTranslated =
            GROUP_TRANSLATIONS_EN_TO_TA[groupLower] ||
            getLocalizedCategoryName(groupRaw, 'ta', groupRaw);
        } else {
          // Reverse group Tamil -> English if needed
          const matchedEntry = Object.entries(GROUP_TRANSLATIONS_EN_TO_TA).find(
            ([, taVal]) => taVal.toLowerCase() === groupLower
          );
          if (matchedEntry) {
            groupTranslated = matchedEntry[0]
              .split(' ')
              .map((w) => (w === '&' ? '&' : w.charAt(0).toUpperCase() + w.slice(1)))
              .join(' ');
          } else {
            groupTranslated = getLocalizedCategoryName(groupRaw, 'en', groupRaw);
          }
        }
        return `${groupTranslated}: ${translateCommaDishes(itemsRaw)}`;
      }
      return translateCommaDishes(seg);
    });

    const headerLabel = lang === 'ta' ? 'உள்ளடக்கியவை' : isIncludedOnly ? 'Included' : 'Includes';
    return `${headerLabel}: ${translatedSegments.join(' | ')}`;
  }

  return trimmed;
}

/**
 * Formats an order item's quantity & unit consistently for EN or TA.
 */
export function formatOrderItemQuantity(
  quantity: number | null | undefined,
  unit: string | undefined,
  lang: SupportedLanguage
): { quantityText: string; unitText: string; combined: string } {
  const isTa = lang === 'ta';
  if (quantity === null || quantity === undefined || Number.isNaN(Number(quantity)) || Number(quantity) <= 0) {
    const notSpec = isTa ? 'குறிப்பிடப்படவில்லை' : 'Not specified';
    return {
      quantityText: notSpec,
      unitText: unit ? formatUnitLabel(unit, isTa) : '-',
      combined: notSpec,
    };
  }
  const num = Number(quantity);
  const qtyText = Number.isInteger(num) ? String(num) : String(Number(num.toFixed(3)));
  const unitText = unit ? formatUnitLabel(unit, isTa) : '-';
  return {
    quantityText: qtyText,
    unitText,
    combined: unit ? formatQuantityWithUnit(num, unit, isTa) : qtyText,
  };
}

/**
 * Bilingual search matcher across English name, Tamil name, category names, and dish IDs.
 */
export function matchesDishSearchQuery(
  dish: {
    id: string;
    name: string;
    nameTa?: string;
    categoryId?: string;
    categoryName?: string;
  },
  query: string
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;

  const enName = getLocalizedDishName(dish.id, dish.name, 'en').toLowerCase();
  const taName = getLocalizedDishName(dish.id, dish.name, 'ta', dish.nameTa).toLowerCase();
  const catEn = getLocalizedCategoryName(dish.categoryId, 'en', dish.categoryName).toLowerCase();
  const catTa = getLocalizedCategoryName(dish.categoryId, 'ta', dish.categoryName).toLowerCase();

  return (
    enName.includes(q) ||
    taName.includes(q) ||
    dish.name.toLowerCase().includes(q) ||
    (dish.nameTa || '').toLowerCase().includes(q) ||
    catEn.includes(q) ||
    catTa.includes(q)
  );
}

export interface TranslationAuditReport {
  totalAudited: number;
  englishCount: number;
  tamilCount: number;
  untranslatedCount: number;
  untranslatedItems: Array<{ id: string; name: string; categoryId: string }>;
}

/**
 * Audits all static dishes + cached Supabase/admin dishes for complete English and Tamil coverage.
 */
export function auditMenuTranslations(): TranslationAuditReport {
  const dyn = getDynamicDishCache();
  const seenIds = new Set<string>();
  const allItems: Array<{ id: string; name: string; nameTa: string; categoryId: string }> = [];

  staticCategories.forEach((cat) => {
    cat.items.forEach((item) => {
      if (seenIds.has(item.id)) return;
      seenIds.add(item.id);
      const enVal = getLocalizedDishName(item.id, item.name, 'en');
      const taVal = getLocalizedDishName(item.id, item.name, 'ta');
      allItems.push({ id: item.id, name: enVal, nameTa: taVal, categoryId: cat.id });
    });
  });

  // Include admin / Supabase dynamic dishes
  dyn.enById.forEach((enName, id) => {
    if (seenIds.has(id)) return;
    seenIds.add(id);
    const taVal = getLocalizedDishName(id, enName, 'ta', dyn.taById.get(id));
    allItems.push({
      id,
      name: enName,
      nameTa: taVal,
      categoryId: dyn.catById.get(id) || 'general',
    });
  });

  // Ensure Supabase "Sundal" if not in localStorage cache yet
  const hasSundal = allItems.some((d) => d.name.trim().toLowerCase() === 'sundal');
  if (!hasSundal) {
    allItems.push({
      id: 'supabase-sundal',
      name: 'Sundal',
      nameTa: getLocalizedDishName(undefined, 'Sundal', 'ta'),
      categoryId: 'starters',
    });
  }

  let englishCount = 0;
  let tamilCount = 0;
  const untranslatedItems: Array<{ id: string; name: string; categoryId: string }> = [];

  allItems.forEach((item) => {
    const hasEn = Boolean(item.name && item.name.trim().length > 0);
    const hasTamilScript = /[\u0B80-\u0BFF]/.test(item.nameTa || '');
    if (hasEn) englishCount++;
    if (hasTamilScript && item.nameTa.trim() !== item.name.trim()) {
      tamilCount++;
    } else {
      untranslatedItems.push({
        id: item.id,
        name: item.name,
        categoryId: item.categoryId,
      });
    }
  });

  return {
    totalAudited: allItems.length,
    englishCount,
    tamilCount,
    untranslatedCount: untranslatedItems.length,
    untranslatedItems,
  };
}
