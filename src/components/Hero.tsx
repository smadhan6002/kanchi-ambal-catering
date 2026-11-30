import React, { useState } from 'react';
import { useLanguage } from '../context/LanguageContext';
import { Download, Utensils, ArrowDown } from 'lucide-react';

export const Hero: React.FC = () => {
  const { t, lang, businessName } = useLanguage();
  const [downloading, setDownloading] = useState(false);
  const isTa = lang === 'ta';

  async function handleDownloadMenu() {
    setDownloading(true);
    try {
      const { generateMenuPDF } = await import('../utils/generateMenuPDF');
      await generateMenuPDF(undefined, lang);
    } catch (err) {
      console.error(err);
    } finally {
      setDownloading(false);
    }
  }

  return (
    <section
      aria-label={isTa ? 'முகப்பு அறிமுகம்' : 'Hero Introduction'}
      className="relative w-full min-h-[360px] sm:min-h-[420px] md:min-h-[480px] flex items-center justify-center overflow-hidden border-b border-orange-100"
    >
      {/* Primary Hero Image: eager + high priority for optimal LCP */}
      <img
        src="/hero-banner.webp"
        srcSet="/hero-banner-mobile.webp 768w, /hero-banner.webp 1280w"
        sizes="100vw"
        alt={
          isTa
            ? 'காஞ்சி அம்பாள் கேட்டரிங் - காஞ்சிபுரத்தில் பாரம்பரிய தென்னிந்திய வாழை இலை விருந்து'
            : 'Kanchi Ambal Catering - Traditional South Indian banana leaf catering spread in Kanchipuram'
        }
        width={1280}
        height={721}
        fetchPriority="high"
        loading="eager"
        decoding="sync"
        className="absolute inset-0 z-0 w-full h-full object-cover object-center"
      />

      {/* Gentle overlay to preserve vibrant food colors while blending at bottom */}
      <div className="absolute inset-0 z-10 bg-gradient-to-b from-black/15 via-transparent to-white/70 pointer-events-none" />

      {/* Radial soft highlight centered behind text for contrast */}
      <div className="absolute inset-0 z-10 bg-[radial-gradient(ellipse_85%_75%_at_50%_50%,rgba(255,255,255,0.88)_0%,rgba(255,255,255,0.55)_55%,rgba(255,255,255,0.18)_100%)] pointer-events-none" />

      {/* Content */}
      <div className="relative z-20 text-center px-4 sm:px-6 max-w-4xl mx-auto flex flex-col items-center py-12 sm:py-16 md:py-20">
        {/* Welcome Tagline */}
        <div className="inline-flex items-center gap-2 px-3.5 py-1 rounded-full bg-white/95 border border-orange-200 text-primary font-semibold text-xs sm:text-sm tracking-wide shadow-2xs mb-4">
          <Utensils className="w-3.5 h-3.5 text-primary" aria-hidden="true" />
          <span>{t.welcome}</span>
        </div>

        {/* Brand Heading */}
        <h1 className="hero-title text-3xl sm:text-5xl md:text-6xl font-extrabold mb-3 sm:mb-4 tracking-tight leading-tight">
          {businessName}
        </h1>

        {/* Concise Local & Service Subtitle */}
        <p className="text-slate-800 text-sm sm:text-base md:text-lg max-w-2xl mx-auto mb-6 sm:mb-8 font-medium leading-relaxed">
          {t.heroDescription}
        </p>

        {/* Actions: Food Menu Anchor + Customer-facing Menu PDF Download */}
        <div className="flex flex-wrap items-center justify-center gap-3">
          <a
            href="#food-menu"
            className="inline-flex items-center gap-2 px-5 py-3 bg-white hover:bg-orange-50 text-slate-900 hover:text-primary text-xs sm:text-sm font-semibold rounded-xl shadow-xs hover:shadow-md transition-all duration-200 border border-orange-200 active:scale-[0.98]"
          >
            <ArrowDown className="w-4 h-4 text-primary" aria-hidden="true" />
            <span>{isTa ? 'உணவு மெனுவைப் பார்க்க' : 'Explore Food Menu'}</span>
          </a>

          <button
            onClick={handleDownloadMenu}
            disabled={downloading}
            className="inline-flex items-center gap-2 px-6 py-3 bg-primary hover:bg-[#c2410c] text-white text-xs sm:text-sm font-semibold rounded-xl shadow-md hover:shadow-lg transition-all duration-200 cursor-pointer disabled:opacity-60 border border-orange-600/30 active:scale-[0.98]"
          >
            {downloading ? (
              <>
                <span className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                <span>{isTa ? 'மெனு PDF உருவாக்கப்படுகிறது...' : 'Generating Menu PDF...'}</span>
              </>
            ) : (
              <>
                <Download className="w-4 h-4 text-white" aria-hidden="true" />
                <span>{isTa ? 'உணவு மெனு PDF பதிவிறக்கு' : 'Download Food Menu PDF'}</span>
              </>
            )}
          </button>
        </div>
      </div>
    </section>
  );
};
