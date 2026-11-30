import React, { useState, useRef, useEffect, lazy, Suspense } from 'react';
import { BrowserRouter, Routes, Route, useNavigate } from 'react-router-dom';
import { User, ChevronDown, Check } from 'lucide-react';
import { categories } from './data/menu';
import { CartProvider, useCart } from './context/CartContext';
import { LanguageProvider, useLanguage, type Language } from './context/LanguageContext';
import { Hero } from './components/Hero';
import { CategoryNav } from './components/CategoryNav';
import { MenuSection } from './components/MenuSection';
import { CateringInfoSections } from './components/CateringInfoSections';
import { CartActionBar } from './components/CartActionBar';
import { Footer } from './components/Footer';
import { FoodImageDisclaimer } from './components/FoodImageDisclaimer';
import { updatePageSEO } from './utils/seo';
import logoImg from './assets/logo-thumb.webp';

const CartDrawer = lazy(() =>
  import('./components/CartDrawer').then((m) => ({ default: m.CartDrawer }))
);
const RiceSuggestionModal = lazy(() =>
  import('./components/RiceSuggestionModal').then((m) => ({ default: m.RiceSuggestionModal }))
);

const AdminPage = lazy(() =>
  import('./components/admin/AdminPage').then((m) => ({ default: m.AdminPage }))
);

function AdminRouteFallback() {
  return (
    <div className="min-h-screen bg-slate-50 flex flex-col items-center justify-center p-4">
      <div className="w-10 h-10 border-3 border-orange-200 border-t-primary rounded-full animate-spin mb-3" />
      <p className="text-slate-600 text-xs font-medium">Loading Admin Portal…</p>
    </div>
  );
}

function LanguageSwitcher() {
  const { lang, setLang } = useLanguage();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, []);

  const options: { value: Language; label: string; native: string }[] = [
    { value: 'en', label: 'English', native: 'English' },
    { value: 'ta', label: 'Tamil', native: 'தமிழ்' },
  ];

  const current = options.find((o) => o.value === lang) ?? options[0];

  return (
    <div ref={ref} className="relative" id="language-switcher">
      <button
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`Language: ${current.native}`}
        className="bg-white hover:bg-orange-50 text-slate-800 text-xs sm:text-sm font-semibold px-2 sm:px-3 py-1.5 sm:py-2 rounded-xl border border-slate-200 transition-all duration-150 flex items-center gap-1 sm:gap-1.5 cursor-pointer shadow-2xs"
      >
        <span className="text-xs sm:text-sm leading-none">{lang === 'ta' ? '🇮🇳' : '🌐'}</span>
        <span className="hidden min-[380px]:inline text-xs sm:text-sm">{current.native}</span>
        <ChevronDown className={`w-3 h-3 text-primary transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>

      {open && (
        <div
          role="listbox"
          aria-label="Select language"
          className="absolute right-0 mt-1.5 w-32 bg-white rounded-xl shadow-lg border border-slate-200 py-1 z-50"
        >
          {options.map((opt) => (
            <button
              key={opt.value}
              role="option"
              aria-selected={lang === opt.value}
              onClick={() => {
                setLang(opt.value);
                setOpen(false);
              }}
              className={`w-full text-left px-3 py-2 text-xs sm:text-sm flex items-center justify-between transition-colors cursor-pointer ${
                lang === opt.value
                  ? 'bg-orange-50 text-primary font-bold'
                  : 'text-slate-700 hover:bg-slate-50'
              }`}
            >
              <span>{opt.native}</span>
              {lang === opt.value && <Check className="w-3.5 h-3.5 text-primary" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function AdminLoginButton() {
  const navigate = useNavigate();
  const { t } = useLanguage();
  return (
    <button
      onClick={() => navigate('/admin')}
      className="bg-primary hover:bg-[#c2410c] text-white text-xs sm:text-sm font-semibold px-2.5 py-1.5 sm:px-3.5 sm:py-2 rounded-xl shadow-xs hover:shadow-md transition-all duration-150 flex items-center gap-1.5 cursor-pointer border border-orange-600/30 active:scale-[0.98]"
      aria-label="Admin login"
    >
      <User className="w-3.5 h-3.5 sm:w-4 sm:h-4 text-white" />
      <span>{t.admin}</span>
    </button>
  );
}

function MainApp() {
  const { lang, businessName } = useLanguage();
  const { isCartDrawerOpen, isRiceSuggestionOpen } = useCart();
  const isTa = lang === 'ta';
  const [activeCategory, setActiveCategory] = React.useState(categories[0].id);

  React.useEffect(() => {
    updatePageSEO('/', isTa);
  }, [isTa]);

  React.useEffect(() => {
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.find((entry) => entry.isIntersecting);
        if (visible) {
          const id = visible.target.id.replace('category-', '');
          setActiveCategory(id);
        }
      },
      { rootMargin: '-20% 0px -70% 0px' }
    );

    categories.forEach((cat) => {
      const el = document.getElementById(`category-${cat.id}`);
      if (el) observer.observe(el);
    });

    return () => observer.disconnect();
  }, []);

  return (
    <div className="min-h-screen bg-[#F8FAFC] pb-24">
      {/* Header — White with Orange Branding */}
      <header className="sticky top-0 left-0 right-0 z-50 bg-white/95 backdrop-blur-md border-b border-slate-200 shadow-2xs">
        <div className="max-w-7xl mx-auto px-3 sm:px-6 lg:px-8 h-14 sm:h-16 md:h-18 flex items-center justify-between gap-2">
          {/* Logo & Business Name */}
          <a
            href="/"
            className="flex items-center gap-2 sm:gap-3 group min-w-0"
            aria-label={`${businessName} Home`}
          >
            <img
              src={logoImg}
              alt={isTa ? `${businessName} சின்னம்` : `${businessName} Logo`}
              width={48}
              height={48}
              decoding="async"
              className="h-9 w-9 sm:h-11 sm:w-11 md:h-12 md:w-12 object-contain rounded-full border border-slate-200 bg-white p-0.5 shadow-2xs transition-transform group-hover:scale-105 duration-200 flex-shrink-0"
            />
            <div className="min-w-0">
              <span className="block font-bold text-sm sm:text-base md:text-xl text-slate-900 tracking-tight truncate group-hover:text-primary transition-colors">
                {businessName}
              </span>
              <span className="hidden sm:block text-[10px] md:text-xs font-medium text-slate-500 -mt-0.5 truncate">
                {isTa
                  ? 'பாரம்பரிய சைவ கேட்டரிங் • காஞ்சிபுரம்'
                  : 'Traditional Vegetarian Catering • Kanchipuram'}
              </span>
            </div>
          </a>

          {/* Primary Navigation Links (Desktop) */}
          <nav
            aria-label={isTa ? 'முதன்மை வழிசெலுத்தல்' : 'Primary navigation'}
            className="hidden lg:flex items-center gap-5 text-sm font-semibold text-slate-700"
          >
            <a href="#food-menu" className="hover:text-primary transition-colors">
              {isTa ? 'உணவு மெனு' : 'Food Menu'}
            </a>
            <a href="#services" className="hover:text-primary transition-colors">
              {isTa ? 'சேவைகள்' : 'Services'}
            </a>
            <a href="#about" className="hover:text-primary transition-colors">
              {isTa ? 'எங்களைப் பற்றி' : 'About'}
            </a>
            <a href="#faq" className="hover:text-primary transition-colors">
              {isTa ? 'கேள்விகள்' : 'FAQ'}
            </a>
            <a href="#contact" className="hover:text-primary transition-colors">
              {isTa ? 'தொடர்பு' : 'Contact'}
            </a>
          </nav>

          {/* Controls: Language & Admin */}
          <div className="flex items-center gap-1.5 sm:gap-2.5 flex-shrink-0">
            <LanguageSwitcher />
            <AdminLoginButton />
          </div>
        </div>
      </header>

      {/* Hero Section */}
      <Hero />

      {/* Sticky Category Navigation */}
      <CategoryNav categories={categories} activeCategory={activeCategory} />

      {/* Main Content */}
      <main>
        {/* Food Menu Section */}
        <section
          id="food-menu"
          aria-labelledby="food-menu-heading"
          className="max-w-7xl mx-auto px-3 sm:px-6 lg:px-8 pt-6 sm:pt-8 scroll-mt-28"
        >
          <div className="mb-4 sm:mb-6">
            <h2 id="food-menu-heading" className="text-2xl sm:text-3xl font-bold text-slate-900 tracking-tight">
              {isTa
                ? 'பாரம்பரிய தென்னிந்திய சைவ உணவு மெனு'
                : 'Traditional South Indian Food Menu'}
            </h2>
            <p className="text-xs sm:text-sm md:text-base text-slate-600 mt-1.5 max-w-3xl leading-relaxed">
              {isTa
                ? 'காஞ்சிபுரத்தில் திருமணம், பிறந்தநாள் மற்றும் குடும்ப விழாக்களுக்கான சைவ உணவுகளைத் தேர்ந்தெடுக்கவும். வாழை இலை சாப்பாட்டைத் தனிப்பயனாக்கலாம் அல்லது சாதாரண சாப்பாட்டைச் சேர்க்கலாம்.'
                : 'Browse our pure vegetarian catering dishes for weddings, birthday parties, and family functions in Kanchipuram. Customize Banana Leaf Meals or add Normal Meals and side dishes to your enquiry.'}
            </p>
          </div>

          <FoodImageDisclaimer />

          {categories.map((category) => (
            <MenuSection key={category.id} category={category} />
          ))}
        </section>

        {/* Catering Services, About, FAQ & Contact Sections */}
        <CateringInfoSections />
      </main>

      {/* Footer */}
      <Footer />

      {/* Cart & Drawer (modals lazy-loaded on interaction) */}
      <CartActionBar />
      {isCartDrawerOpen && (
        <Suspense fallback={null}>
          <CartDrawer />
        </Suspense>
      )}
      {isRiceSuggestionOpen && (
        <Suspense fallback={null}>
          <RiceSuggestionModal />
        </Suspense>
      )}
    </div>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <LanguageProvider>
        <CartProvider>
          <Routes>
            <Route path="/" element={<MainApp />} />
            <Route
              path="/admin"
              element={
                <Suspense fallback={<AdminRouteFallback />}>
                  <AdminPage />
                </Suspense>
              }
            />
            <Route
              path="/admin/*"
              element={
                <Suspense fallback={<AdminRouteFallback />}>
                  <AdminPage />
                </Suspense>
              }
            />
          </Routes>
        </CartProvider>
      </LanguageProvider>
    </BrowserRouter>
  );
}
