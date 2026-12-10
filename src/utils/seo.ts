/**
 * SEO Utility for Kanchi Ambal Catering
 * Manages dynamic document title, meta descriptions, canonical URLs,
 * OpenGraph, Twitter tags, and Search Engine Indexing (noindex for admin).
 */

export const SEO_CONFIG = {
  canonicalBase: 'https://kanchiambalcatering01.vercel.app',
  businessNameEn: 'Kanchi Ambal Catering',
  businessNameTa: 'காஞ்சி அம்பாள் கேட்டரிங்',
  phonePrimary: '+91 72000 15790',
  phoneSecondary: '+91 95439 50049',
  address: 'No. 25, Mandapam Street, Kanchipuram, Tamil Nadu – 631501, India.',
  geo: {
    latitude: '12.8342',
    longitude: '79.7036',
  },
  defaultImage: 'https://kanchiambalcatering01.vercel.app/og-image.jpg',
};

function setMetaTag(nameOrProperty: 'name' | 'property', attrValue: string, content: string) {
  let element = document.querySelector(`meta[${nameOrProperty}="${attrValue}"]`) as HTMLMetaElement | null;
  if (!element) {
    element = document.createElement('meta');
    element.setAttribute(nameOrProperty, attrValue);
    document.head.appendChild(element);
  }
  element.setAttribute('content', content);
}

function setCanonical(href: string) {
  let element = document.querySelector('link[rel="canonical"]') as HTMLLinkElement | null;
  if (!element) {
    element = document.createElement('link');
    element.setAttribute('rel', 'canonical');
    document.head.appendChild(element);
  }
  element.setAttribute('href', href);
}

/**
 * Updates page SEO metadata dynamically based on current route & language
 */
export function updatePageSEO(path: string, isTa: boolean = false) {
  const isAdmin = path.startsWith('/admin');

  // Update html lang attribute dynamically
  document.documentElement.lang = isTa ? 'ta-IN' : 'en-IN';

  if (isAdmin) {
    // Admin routes must NOT be indexed by search engines
    document.title = isTa
      ? 'நிர்வாக போர்டல் | காஞ்சி அம்பாள் கேட்டரிங்'
      : 'Admin Portal | Kanchi Ambal Catering';
    setMetaTag('name', 'robots', 'noindex, nofollow');
    setCanonical(`${SEO_CONFIG.canonicalBase}/admin`);
    return;
  }

  // Public Home & Food Menu
  setMetaTag('name', 'robots', 'index, follow, max-snippet:-1, max-image-preview:large, max-video-preview:-1');
  setCanonical(`${SEO_CONFIG.canonicalBase}/`);

  const title = isTa
    ? 'காஞ்சி அம்பாள் கேட்டரிங் | காஞ்சிபுரத்தில் பாரம்பரிய கேட்டரிங் சேவைகள்'
    : 'Kanchi Ambal Catering | Traditional Catering Services in Kanchipuram';

  const description = isTa
    ? 'காஞ்சி அம்பாள் கேட்டரிங் - காஞ்சிபுரத்தில் திருமணம், பிறந்தநாள் மற்றும் குடும்ப விழாக்களுக்கான பாரம்பரிய தென்னிந்திய சைவ கேட்டரிங் சேவைகள். உணவு மெனுவைப் பார்க்கவும்.'
    : 'Kanchi Ambal Catering offers traditional South Indian vegetarian catering services in Kanchipuram for weddings, birthdays, and family functions. Explore our menu.';

  document.title = title;

  setMetaTag('name', 'description', description);
  setMetaTag('name', 'author', SEO_CONFIG.businessNameEn);

  // OpenGraph Tags
  setMetaTag('property', 'og:title', title);
  setMetaTag('property', 'og:description', description);
  setMetaTag('property', 'og:url', `${SEO_CONFIG.canonicalBase}/`);
  setMetaTag('property', 'og:type', 'website');
  setMetaTag('property', 'og:site_name', isTa ? SEO_CONFIG.businessNameTa : SEO_CONFIG.businessNameEn);
  setMetaTag('property', 'og:image', SEO_CONFIG.defaultImage);
  setMetaTag('property', 'og:image:width', '1200');
  setMetaTag('property', 'og:image:height', '630');
  setMetaTag('property', 'og:locale', isTa ? 'ta_IN' : 'en_IN');
  setMetaTag('property', 'og:locale:alternate', isTa ? 'en_IN' : 'ta_IN');

  // Twitter Card Tags
  setMetaTag('name', 'twitter:card', 'summary_large_image');
  setMetaTag('name', 'twitter:url', `${SEO_CONFIG.canonicalBase}/`);
  setMetaTag('name', 'twitter:title', title);
  setMetaTag('name', 'twitter:description', description);
  setMetaTag('name', 'twitter:image', SEO_CONFIG.defaultImage);

  // Geo Tags for Local SEO
  setMetaTag('name', 'geo.region', 'IN-TN');
  setMetaTag('name', 'geo.placename', 'Kanchipuram');
  setMetaTag('name', 'geo.position', `${SEO_CONFIG.geo.latitude};${SEO_CONFIG.geo.longitude}`);
  setMetaTag('name', 'ICBM', `${SEO_CONFIG.geo.latitude}, ${SEO_CONFIG.geo.longitude}`);
}
