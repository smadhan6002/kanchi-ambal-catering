import React from 'react';
import { useLanguage } from '../context/LanguageContext';
import { MapPin, Phone, ChefHat, ExternalLink } from 'lucide-react';
import { siteConfig } from '../config/site';
import logoImg from '../assets/logo-thumb.webp';

const GOOGLE_MAPS_URL =
  'https://www.google.com/maps/search/?api=1&query=No.+25+Mandapam+Street+Kanchipuram+Tamil+Nadu+631501+India';

export const Footer: React.FC = () => {
  const { t, lang, businessName } = useLanguage();
  const isTa = lang === 'ta';

  return (
    <footer className="bg-slate-900 text-slate-300 pt-12 pb-8 border-t border-slate-800 shadow-inner">
      <div className="max-w-7xl mx-auto px-4 md:px-6 lg:px-8">
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-8 md:gap-10 pb-10 border-b border-slate-800">
          {/* Brand Info */}
          <div className="space-y-4">
            <div className="flex items-center gap-3">
              <img
                src={logoImg}
                alt={isTa ? `${businessName} சின்னம்` : `${businessName} Logo`}
                width={48}
                height={48}
                decoding="async"
                className="w-12 h-12 rounded-full bg-white p-0.5 border border-orange-500/40 shadow-md object-contain"
              />
              <div>
                <h3 className="text-lg font-bold text-white tracking-tight">{businessName}</h3>
                <p className="text-xs text-orange-300">{isTa ? siteConfig.name : siteConfig.tamilName}</p>
              </div>
            </div>
            <p className="text-xs sm:text-sm text-slate-400 leading-relaxed">
              {isTa
                ? 'திருமணங்கள், குடும்ப சுப நிகழ்ச்சிகள், நிறுவன நிகழ்வுகள் மற்றும் கோயில் திருவிழாக்களுக்கான பாரம்பரிய தென்னிந்திய சைவ கேட்டரிங் சேவைகள்.'
                : 'Traditional South Indian pure vegetarian catering in Kanchipuram for weddings, birthday parties, family functions, corporate events, and temple festivals.'}
            </p>
            <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-slate-800/80 border border-slate-700/80 text-xs text-orange-300 font-medium">
              <ChefHat size={14} className="text-primary" aria-hidden="true" />
              <span>
                {isTa
                  ? 'காஞ்சிபுரம் பாரம்பரிய சுவை & சமையல்'
                  : 'Traditional Kanchipuram Vegetarian Catering'}
              </span>
            </div>
          </div>

          {/* Services Section */}
          <div>
            <h3 className="text-base sm:text-lg font-bold text-white mb-4 tracking-wide flex items-center gap-2">
              <span className="w-1.5 h-4 bg-primary rounded-full inline-block" />
              {t.servicesOffered}
            </h3>
            <ul className="space-y-2.5 text-xs sm:text-sm">
              {t.servicesList.map((service, index) => (
                <li key={index} className="flex items-start">
                  <span className="text-primary mr-2 mt-0.5">•</span>
                  <span className="leading-relaxed text-slate-300">{service}</span>
                </li>
              ))}
            </ul>
          </div>

          {/* Quick Internal Links */}
          <div>
            <h3 className="text-base sm:text-lg font-bold text-white mb-4 tracking-wide flex items-center gap-2">
              <span className="w-1.5 h-4 bg-primary rounded-full inline-block" />
              {isTa ? 'பகுதிகள்' : 'Quick Links'}
            </h3>
            <nav aria-label={isTa ? 'அடிக்குறிப்பு இணைப்புகள்' : 'Footer navigation'}>
              <ul className="space-y-2.5 text-xs sm:text-sm">
                <li>
                  <a href="#food-menu" className="text-slate-300 hover:text-orange-300 transition-colors hover:underline">
                    {isTa ? 'தென்னிந்திய உணவு மெனு' : 'Traditional South Indian Food Menu'}
                  </a>
                </li>
                <li>
                  <a href="#category-meals-sides" className="text-slate-300 hover:text-orange-300 transition-colors hover:underline">
                    {isTa ? 'வாழை இலை & சாதாரண சாப்பாடு' : 'Banana Leaf & Normal Meals'}
                  </a>
                </li>
                <li>
                  <a href="#services" className="text-slate-300 hover:text-orange-300 transition-colors hover:underline">
                    {isTa ? 'காஞ்சிபுரம் கேட்டரிங் சேவைகள்' : 'Catering Services in Kanchipuram'}
                  </a>
                </li>
                <li>
                  <a href="#about" className="text-slate-300 hover:text-orange-300 transition-colors hover:underline">
                    {isTa ? 'காஞ்சி அம்பாள் கேட்டரிங் பற்றி' : 'About Kanchi Ambal Catering'}
                  </a>
                </li>
                <li>
                  <a href="#faq" className="text-slate-300 hover:text-orange-300 transition-colors hover:underline">
                    {isTa ? 'அடிக்கடி கேட்கப்படும் கேள்விகள்' : 'Catering FAQ'}
                  </a>
                </li>
                <li>
                  <a href="#contact" className="text-slate-300 hover:text-orange-300 transition-colors hover:underline">
                    {isTa ? 'தொடர்பு & முகவரி' : 'Contact & Location'}
                  </a>
                </li>
              </ul>
            </nav>
          </div>

          {/* Location & Contact Section */}
          <div>
            <h3 className="text-base sm:text-lg font-bold text-white mb-4 tracking-wide flex items-center gap-2">
              <span className="w-1.5 h-4 bg-primary rounded-full inline-block" />
              {t.locationAndContact}
            </h3>

            <div className="space-y-4 text-xs sm:text-sm">
              {/* Address */}
              <div className="flex items-start gap-3">
                <MapPin className="w-4 h-4 text-primary mt-1 flex-shrink-0" aria-hidden="true" />
                <div>
                  <h4 className="font-semibold text-white mb-0.5">{t.addressLabel}</h4>
                  <address className="not-italic leading-relaxed text-slate-400">
                    {t.addressLine1}
                    <br />
                    {t.addressLine2}
                  </address>
                  <a
                    href={GOOGLE_MAPS_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 mt-1.5 text-orange-300 hover:text-white text-xs font-medium hover:underline"
                  >
                    <span>{isTa ? 'Google Maps-ல் பார்க்க' : 'View on Google Maps'}</span>
                    <ExternalLink className="w-3 h-3" aria-hidden="true" />
                  </a>
                </div>
              </div>

              {/* Phone Numbers */}
              <div className="flex items-start gap-3">
                <Phone className="w-4 h-4 text-primary mt-1 flex-shrink-0" aria-hidden="true" />
                <div>
                  <h4 className="font-semibold text-white mb-0.5">{t.phoneNumbersLabel}</h4>
                  <div className="flex flex-col space-y-1">
                    <a
                      href="tel:+917200015790"
                      className="text-slate-400 hover:text-white transition-colors hover:underline"
                    >
                      +91 72000 15790
                    </a>
                    <a
                      href="tel:+919543950049"
                      className="text-slate-400 hover:text-white transition-colors hover:underline"
                    >
                      +91 95439 50049
                    </a>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Bottom copyright */}
        <div className="pt-6 text-center text-xs text-slate-500">
          <p>
            © {new Date().getFullYear()} {businessName} ({isTa ? siteConfig.name : siteConfig.tamilName}). All rights reserved. | Kanchipuram, Tamil Nadu
          </p>
        </div>
      </div>
    </footer>
  );
};
