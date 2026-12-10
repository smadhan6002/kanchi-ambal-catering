import React from 'react';
import {
  UtensilsCrossed,
  Sparkles,
  Users,
  PartyPopper,
  Building2,
  Leaf,
  MapPin,
  Phone,
  MessageCircle,
  ExternalLink,
  HelpCircle,
  ChevronDown,
  ArrowUpRight,
} from 'lucide-react';
import { useLanguage } from '../context/LanguageContext';
import { siteConfig } from '../config/site';

interface ServiceItem {
  title: string;
  description: string;
  icon: React.ReactNode;
}

interface FaqItem {
  question: string;
  answer: string;
}

const GOOGLE_MAPS_URL =
  'https://www.google.com/maps/search/?api=1&query=No.+25+Mandapam+Street+Kanchipuram+Tamil+Nadu+631501+India';

export const CateringInfoSections: React.FC = () => {
  const { t, lang, businessName } = useLanguage();
  const isTa = lang === 'ta';
  const whatsappClean = siteConfig.whatsappNumber.replace(/\D/g, '');
  const whatsappLink = `https://wa.me/${whatsappClean.length === 10 ? `91${whatsappClean}` : whatsappClean}`;

  const services: ServiceItem[] = isTa
    ? [
        {
          title: 'திருமண & முகூர்த்த கேட்டரிங்',
          description:
            'காஞ்சிபுரம் மற்றும் சுற்றுப்புறங்களில் நடைபெறும் திருமணங்கள், நிச்சயதார்த்தம் மற்றும் முகூர்த்த விழாக்களுக்கு பாரம்பரிய தென்னிந்திய சைவ உணவு விருந்துகளைத் தயாரித்து வழங்குகிறோம்.',
          icon: <UtensilsCrossed className="w-5 h-5 text-primary" aria-hidden="true" />,
        },
        {
          title: 'வாழை இலை சாப்பாடு கேட்டரிங்',
          description:
            'சாத வகைகள், சாம்பார் & குழம்பு வகைகள், பொரியல் & கூட்டு, மற்றும் தொட்டுக்கைகள் ஆகியவற்றை உங்கள் விருப்பத்திற்கேற்ப தேர்ந்தெடுத்து வாழை இலை சாப்பாட்டை வடிவமைக்கலாம்.',
          icon: <Leaf className="w-5 h-5 text-emerald-700" aria-hidden="true" />,
        },
        {
          title: 'சாதாரண சாப்பாடு & மொத்த உணவு ஆர்டர்கள்',
          description:
            'சாதம், சாம்பார், கூட்டு, ரசம், வத்தக்குழம்பு, மோர், பொரியல், ஊறுகாய் மற்றும் அப்பளம் ஆகிய 9 உணவுகள் கொண்ட சாதாரண சாப்பாடு மற்றும் விருந்தினர் எண்ணிக்கை அல்லது கிலோ அளவிலான உணவு ஆர்டர்களைத் தேர்வு செய்யலாம்.',
          icon: <Users className="w-5 h-5 text-primary" aria-hidden="true" />,
        },
        {
          title: 'பிறந்தநாள் விழா கேட்டரிங்',
          description:
            'பிறந்தநாள் மற்றும் குடும்ப கொண்டாட்டங்களுக்கு ஸ்டார்ட்டர்ஸ், போண்டா & பஜ்ஜி, டிஃபின் வகைகள், இனிப்புகள் மற்றும் சிறப்பு கவுண்டர்களைத் தேர்ந்தெடுக்கலாம்.',
          icon: <PartyPopper className="w-5 h-5 text-primary" aria-hidden="true" />,
        },
        {
          title: 'குடும்ப மற்றும் கோயில் விழா கேட்டரிங்',
          description:
            'கிரகப்பிரவேசம், காதணி விழா, கோயில் திருவிழாக்கள் மற்றும் பாரம்பரிய குடும்ப நிகழ்வுகளுக்கான முழுமையான சைவ உணவு மெனுக்களை எளிதாகத் தேர்ந்தெடுக்கலாம்.',
          icon: <Sparkles className="w-5 h-5 text-primary" aria-hidden="true" />,
        },
        {
          title: 'நிறுவன & தனிப்பட்ட விருந்து சேவைகள்',
          description:
            'நிறுவன நிகழ்ச்சிகள் மற்றும் தனிப்பட்ட விருந்துகளுக்கு விருந்தினர் எண்ணிக்கைக்கு ஏற்ப உணவு பட்டியலைத் தயாரித்து WhatsApp வழியாக விசாரணை அனுப்பலாம்.',
          icon: <Building2 className="w-5 h-5 text-primary" aria-hidden="true" />,
        },
      ]
    : [
        {
          title: 'Wedding & Marriage Catering',
          description:
            'Traditional South Indian pure vegetarian catering in Kanchipuram for weddings, engagements, and marriage receptions with customizable festive menus.',
          icon: <UtensilsCrossed className="w-5 h-5 text-primary" aria-hidden="true" />,
        },
        {
          title: 'Banana Leaf Meals Catering',
          description:
            'Use our interactive Banana Leaf Meals customizer to choose your preferred rice varieties, kuzhambu and gravies, vegetable side dishes, and accompaniments.',
          icon: <Leaf className="w-5 h-5 text-emerald-700" aria-hidden="true" />,
        },
        {
          title: 'Normal Meals & Bulk Food Orders',
          description:
            'Order our 9-item Normal Meals (Rice, Sambar, Kootu, Tomato Rasam, Vatha Kuzhambu, Buttermilk, Poriyal, Pickle, and Appalam) by plate count or customize dishes by guest count and kilograms.',
          icon: <Users className="w-5 h-5 text-primary" aria-hidden="true" />,
        },
        {
          title: 'Birthday Party Catering',
          description:
            'Curate celebratory menus for birthday parties featuring starters, bonda and bajji, variety rice, tiffin options, sweets, beverages, and special counters.',
          icon: <PartyPopper className="w-5 h-5 text-primary" aria-hidden="true" />,
        },
        {
          title: 'Family Function & Temple Catering',
          description:
            'Traditional vegetarian catering for housewarmings, naming ceremonies, temple and traditional festivals, and family gatherings across Kanchipuram.',
          icon: <Sparkles className="w-5 h-5 text-primary" aria-hidden="true" />,
        },
        {
          title: 'Corporate Events & Private Banquets',
          description:
            'Select tailored vegetarian dishes for corporate meetings and private banquets, specify the number of guests, and submit your catering inquiry directly.',
          icon: <Building2 className="w-5 h-5 text-primary" aria-hidden="true" />,
        },
      ];

  const faqs: FaqItem[] = isTa
    ? [
        {
          question: 'காஞ்சி அம்பாள் கேட்டரிங்-ல் கேட்டரிங் ஆர்டர் செய்வது எப்படி?',
          answer:
            'உணவு மெனு பிரிவில் தேவையான உணவுகளை Add செய்யவும் (அல்லது வாழை இலை சாப்பாட்டை Customize செய்யவும்). பிறகு "உணவுக் கூடை" (View Cart) திறந்து விருந்தினர் எண்ணிக்கை அல்லது கிலோ அளவை குறிப்பிட்டு "கேட்டரிங் விசாரணையை அனுப்பவும்" மூலம் பெயர், கைப்பேசி எண், நிகழ்வு இடம் மற்றும் தேதியை உள்ளிட்டு WhatsApp வழியாக அனுப்பலாம்.',
        },
        {
          question: 'வாழை இலை சாப்பாட்டை நமது விருப்பப்படி மாற்றிக்கொள்ள முடியுமா?',
          answer:
            'ஆம். Meals & Sides பிரிவில் உள்ள "வாழை இலை சாப்பாடு" (Banana Leaf Meals) மீது உள்ள தேர்வு பொத்தானை அழுத்தினால் தனிப்பயனாக்கும் திரை திறக்கும். அதில் சாத வகைகள், சாம்பார் & குழம்பு வகைகள், பொரியல் & கூட்டு மற்றும் தொட்டுக்கைகள் ஆகியவற்றிலிருந்து தேவையான அனைத்து உணவுகளையும் சுதந்திரமாகத் தேர்ந்தெடுக்கலாம்.',
        },
        {
          question: 'விருந்தினர் எண்ணிக்கை அல்லது கிலோ அளவில் உணவு ஆர்டர் செய்ய முடியுமா?',
          answer:
            'ஆம். உணவுக் கூடையில் 50, 100, 150, 200 அல்லது தனிப்பயன் (Custom) விருந்தினர் எண்ணிக்கையைத் தேர்வு செய்யலாம். மேலும், தனிப்பட்ட உணவுகளுக்கு கிலோகிராம் (kg) அளவையும், சாதாரண சாப்பாட்டிற்கு (Normal Meals) தட்டு எண்ணிக்கையையும் குறிப்பிடலாம்.',
        },
        {
          question: 'காஞ்சி அம்பாள் கேட்டரிங் எந்த வகையான நிகழ்ச்சிகளுக்கு சேவை வழங்குகிறது?',
          answer:
            'திருமண விழாக்கள், பிறந்தநாள் விழாக்கள், குடும்ப சுப நிகழ்ச்சிகள், கோயில் மற்றும் பாரம்பரிய விழாக்கள், நிறுவன நிகழ்ச்சிகள் மற்றும் தனிப்பட்ட விருந்துகளுக்கு பாரம்பரிய சைவ கேட்டரிங் சேவைகளை வழங்குகிறோம்.',
        },
        {
          question: 'காஞ்சி அம்பாள் கேட்டரிங்கை எவ்வாறு தொடர்பு கொள்வது?',
          answer:
            '+91 72000 15790 (அழைப்பு & WhatsApp) அல்லது +91 95439 50049 என்ற எண்களில் தொடர்பு கொள்ளலாம். எங்கள் முகவரி: எண் 25, மண்டபம் தெரு, காஞ்சிபுரம், தமிழ்நாடு – 631501, இந்தியா.',
        },
      ]
    : [
        {
          question: 'How can I place a catering order with Kanchi Ambal Catering?',
          answer:
            'Browse the food menu above and add your preferred dishes (or customize Banana Leaf Meals and Normal Meals). Open View Cart, select the number of guests or add optional kilogram quantities, click Send Catering Inquiry, fill in your name, phone number, event address, and event date, and send the details directly on WhatsApp.',
        },
        {
          question: 'Can I customize Banana Leaf Meals?',
          answer:
            'Yes. Selecting Customize Meal on Banana Leaf Meals under Meals & Sides opens an interactive menu customizer where you can freely select dishes across Rice Varieties, Kuzhambu & Gravies, Vegetable Side Dishes, and Accompaniments & Crunchies without maximum item restrictions.',
        },
        {
          question: 'Can I order food based on the number of guests or in kilograms?',
          answer:
            'Yes. Inside the Cart drawer, you can select preset guest counts (50, 100, 150, 200) or enter any custom guest count, adjust plate counts for Normal Meals, and optionally specify dish quantities in kilograms (kg).',
        },
        {
          question: 'Which catering services are available in Kanchipuram?',
          answer:
            'Kanchi Ambal Catering offers traditional pure vegetarian South Indian catering in Kanchipuram for weddings, marriage functions, birthday parties, family celebrations, temple and traditional festivals, corporate events, and private banquets.',
        },
        {
          question: 'How can I contact Kanchi Ambal Catering?',
          answer:
            'You can call or send a WhatsApp inquiry to +91 72000 15790, call +91 95439 50049, or visit us at No. 25, Mandapam Street, Kanchipuram, Tamil Nadu – 631501, India.',
        },
      ];

  return (
    <div className="max-w-7xl mx-auto px-3 sm:px-6 lg:px-8 space-y-10 sm:space-y-12 py-8 sm:py-12 border-t border-slate-200 mt-4">
      {/* Catering Services Section */}
      <section id="services" aria-labelledby="services-heading" className="scroll-mt-24">
        <div className="mb-6">
          <span className="inline-block text-xs font-bold uppercase tracking-wider text-primary mb-1.5">
            {isTa ? 'கேட்டரிங் சேவைகள்' : 'Our Catering Services'}
          </span>
          <h2 id="services-heading" className="text-2xl sm:text-3xl font-bold text-slate-900 tracking-tight">
            {isTa ? 'காஞ்சிபுரத்தில் பாரம்பரிய கேட்டரிங் சேவைகள்' : 'Catering Services in Kanchipuram'}
          </h2>
          <p className="text-sm sm:text-base text-slate-600 mt-2 max-w-3xl leading-relaxed">
            {isTa
              ? `${siteConfig.tamilName} காஞ்சிபுரத்தில் சுப நிகழ்ச்சிகளுக்கு பாரம்பரிய தென்னிந்திய சைவ உணவுகளைத் தனிப்பயனாக்கப்பட்ட மெனு தேர்வுகளுடன் வழங்குகிறது.`
              : `${siteConfig.name} provides traditional South Indian vegetarian catering services in Kanchipuram with flexible menu customization for weddings, family ceremonies, birthday parties, and bulk food orders.`}
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 sm:gap-5">
          {services.map((service) => (
            <article
              key={service.title}
              className="bg-white rounded-2xl p-5 border border-slate-200 shadow-2xs hover:border-orange-300 hover:shadow-sm transition-all duration-150"
            >
              <div className="w-10 h-10 rounded-xl bg-orange-50 border border-orange-100 flex items-center justify-center mb-3.5">
                {service.icon}
              </div>
              <h3 className="text-base sm:text-lg font-bold text-slate-900 mb-2">{service.title}</h3>
              <p className="text-xs sm:text-sm text-slate-600 leading-relaxed">{service.description}</p>
            </article>
          ))}
        </div>
      </section>

      {/* About Kanchi Ambal Catering Section */}
      <section
        id="about"
        aria-labelledby="about-heading"
        className="scroll-mt-24 bg-white rounded-2xl p-6 sm:p-8 border border-slate-200 shadow-2xs"
      >
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 lg:gap-8 items-start">
          <div className="lg:col-span-2 space-y-3">
            <span className="inline-block text-xs font-bold uppercase tracking-wider text-primary">
              {isTa ? 'எங்களைப் பற்றி' : 'About Us'}
            </span>
            <h2 id="about-heading" className="text-2xl sm:text-3xl font-bold text-slate-900 tracking-tight">
              {isTa ? 'காஞ்சி அம்பாள் கேட்டரிங் பற்றி' : 'About Kanchi Ambal Catering'}
            </h2>
            <p className="text-sm sm:text-base text-slate-700 leading-relaxed">
              {isTa
                ? `${siteConfig.tamilName} (${siteConfig.name}) தமிழ்நாட்டின் காஞ்சிபுரத்தில் அமைந்துள்ள பாரம்பரிய சைவ கேட்டரிங் நிறுவனமாகும். ஸ்டார்ட்டர்ஸ், போண்டா & பஜ்ஜி, கலவை சாத வகைகள், வாழை இலை சாப்பாடு, சாதாரண சாப்பாடு, வடை வகைகள், பாயசம் வகைகள், டிஃபின் மற்றும் இனிப்புகள் உள்ளிட்ட 14 பிரிவுகளில் உணவுகளைத் தேர்ந்தெடுத்து உங்கள் நிகழ்ச்சிக்கு ஏற்ற மெனுவை உருவாக்கலாம்.`
                : `${siteConfig.name} (${siteConfig.tamilName}) is a traditional South Indian vegetarian caterer in Kanchipuram, Tamil Nadu. Customers can explore dishes across 14 menu categories—including Starters, Bonda & Bajji, Variety Rice, Meals & Sides, Vada Varieties, Payasam Varieties, Indian Breads, Gravy Varieties, Halwa, Sweets, Tiffin, Accompaniments, Beverages, and Special Counters—to plan customized menus for any occasion.`}
            </p>
            <p className="text-sm sm:text-base text-slate-700 leading-relaxed">
              {isTa
                ? 'வாழை இலை சாப்பாட்டில் விரும்பிய உணவுகளைச் சேர்க்கவும், சாதாரண சாப்பாட்டைத் தேர்ந்தெடுக்கவும், தமிழ் மற்றும் ஆங்கிலத்தில் முழு உணவு மெனுவை PDF வடிவில் பதிவிறக்கவும் மற்றும் WhatsApp வழியாக நேரடியாக கேட்டரிங் விசாரணையை அனுப்பவும் எங்கள் இணையதளம் எளிமையாக வடிவமைக்கப்பட்டுள்ளது.'
                : 'Our website makes menu planning straightforward with bilingual English and Tamil support, interactive Banana Leaf Meals customization, 9-item Normal Meals, guest-count or kilogram-based selections, downloadable PDF menus, and direct WhatsApp catering inquiries.'}
            </p>
          </div>

          <div className="bg-orange-50/70 rounded-xl p-5 border border-orange-200 space-y-3">
            <h3 className="text-base font-bold text-slate-900">
              {isTa ? 'விரைவு இணைப்புகள்' : 'Explore Menu & Order'}
            </h3>
            <p className="text-xs sm:text-sm text-slate-700 leading-relaxed">
              {isTa
                ? 'உங்கள் சுப நிகழ்விற்கு தேவையான உணவுப் பட்டியலை இப்போதே தேர்ந்தெடுங்கள்.'
                : 'Jump directly to popular menu categories to build your catering enquiry list.'}
            </p>
            <div className="flex flex-col gap-2 text-xs sm:text-sm font-semibold">
              <a
                href="#category-meals-sides"
                className="inline-flex items-center justify-between px-3.5 py-2 rounded-lg bg-white border border-orange-200 text-slate-800 hover:text-primary hover:border-primary transition-colors"
              >
                <span>{isTa ? 'வாழை இலை சாப்பாடு & சாதாரண சாப்பாடு' : 'Banana Leaf Meals & Normal Meals'}</span>
                <ArrowUpRight className="w-4 h-4 text-primary" aria-hidden="true" />
              </a>
              <a
                href="#category-variety-rice"
                className="inline-flex items-center justify-between px-3.5 py-2 rounded-lg bg-white border border-orange-200 text-slate-800 hover:text-primary hover:border-primary transition-colors"
              >
                <span>{isTa ? 'கலவை சாத வகைகள்' : 'Variety Rice Catering Menu'}</span>
                <ArrowUpRight className="w-4 h-4 text-primary" aria-hidden="true" />
              </a>
              <a
                href="#category-tiffin"
                className="inline-flex items-center justify-between px-3.5 py-2 rounded-lg bg-white border border-orange-200 text-slate-800 hover:text-primary hover:border-primary transition-colors"
              >
                <span>{isTa ? 'டிஃபின் & சைட் டிஷ் வகைகள்' : 'South Indian Tiffin Menu'}</span>
                <ArrowUpRight className="w-4 h-4 text-primary" aria-hidden="true" />
              </a>
              <a
                href="#food-menu"
                className="inline-flex items-center justify-between px-3.5 py-2 rounded-lg bg-primary text-white hover:bg-[#c2410c] transition-colors"
              >
                <span>{isTa ? 'முழு உணவு மெனுவைப் பார்க்க' : 'View All Food Categories'}</span>
                <ArrowUpRight className="w-4 h-4 text-white" aria-hidden="true" />
              </a>
            </div>
          </div>
        </div>
      </section>

      {/* Catering FAQ Section */}
      <section id="faq" aria-labelledby="faq-heading" className="scroll-mt-24">
        <div className="mb-6">
          <span className="inline-flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-primary mb-1.5">
            <HelpCircle className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{isTa ? 'கேள்வி பதில்' : 'Common Questions'}</span>
          </span>
          <h2 id="faq-heading" className="text-2xl sm:text-3xl font-bold text-slate-900 tracking-tight">
            {isTa
              ? 'காஞ்சி அம்பாள் கேட்டரிங் - அடிக்கடி கேட்கப்படும் கேள்விகள்'
              : 'Frequently Asked Questions'}
          </h2>
        </div>

        <div className="space-y-3">
          {faqs.map((faq, idx) => (
            <details
              key={faq.question}
              open={idx === 0}
              className="group bg-white rounded-2xl border border-slate-200 px-5 py-4 shadow-2xs open:border-orange-300 transition-colors"
            >
              <summary className="flex items-center justify-between gap-4 cursor-pointer list-none font-bold text-sm sm:text-base text-slate-900 select-none">
                <span>{faq.question}</span>
                <ChevronDown
                  className="w-4 h-4 text-primary shrink-0 transition-transform duration-200 group-open:rotate-180"
                  aria-hidden="true"
                />
              </summary>
              <p className="mt-3 pt-3 border-t border-slate-100 text-xs sm:text-sm text-slate-600 leading-relaxed">
                {faq.answer}
              </p>
            </details>
          ))}
        </div>
      </section>

      {/* Contact & Location Section */}
      <section
        id="contact"
        aria-labelledby="contact-heading"
        className="scroll-mt-24 bg-white rounded-2xl p-6 sm:p-8 border border-slate-200 shadow-2xs"
      >
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-6">
          <div className="space-y-3 max-w-2xl">
            <span className="inline-block text-xs font-bold uppercase tracking-wider text-primary">
              {isTa ? 'தொடர்பு விவரங்கள்' : 'Contact & Location'}
            </span>
            <h2 id="contact-heading" className="text-2xl sm:text-3xl font-bold text-slate-900 tracking-tight">
              {isTa
                ? `${businessName} - காஞ்சிபுரம் தொடர்புக்கு`
                : `Contact ${businessName} in Kanchipuram`}
            </h2>
            <p className="text-xs sm:text-sm text-slate-600 leading-relaxed">
              {isTa
                ? 'திருமணம், பிறந்தநாள் மற்றும் குடும்ப விழா கேட்டரிங் ஆர்டர்கள் மற்றும் உணவு மெனு விசாரணைகளுக்கு எங்களை நேரடியாக அழைக்கவும் அல்லது WhatsApp செய்யவும்.'
                : 'Reach out by phone or WhatsApp for wedding, birthday, and family function catering inquiries in Kanchipuram.'}
            </p>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2">
              <div className="flex items-start gap-3">
                <MapPin className="w-5 h-5 text-primary mt-0.5 shrink-0" aria-hidden="true" />
                <div className="text-xs sm:text-sm text-slate-700">
                  <p className="font-bold text-slate-900">{businessName}</p>
                  <address className="not-italic leading-relaxed text-slate-600 mt-0.5">
                    {t.addressLine1}
                    <br />
                    {t.addressLine2}
                  </address>
                  <a
                    href={GOOGLE_MAPS_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 mt-1.5 text-primary hover:underline font-semibold"
                  >
                    <span>{isTa ? 'Google Maps-ல் பார்க்க' : 'View on Google Maps'}</span>
                    <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                  </a>
                </div>
              </div>

              <div className="flex items-start gap-3">
                <Phone className="w-5 h-5 text-primary mt-0.5 shrink-0" aria-hidden="true" />
                <div className="text-xs sm:text-sm">
                  <p className="font-bold text-slate-900">{t.phoneNumbersLabel}</p>
                  <div className="flex flex-col gap-1 mt-1">
                    <a
                      href="tel:+917200015790"
                      className="text-slate-700 hover:text-primary font-semibold hover:underline"
                    >
                      +91 72000 15790
                    </a>
                    <a
                      href="tel:+919543950049"
                      className="text-slate-700 hover:text-primary font-semibold hover:underline"
                    >
                      +91 95439 50049
                    </a>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div className="flex flex-col sm:flex-row md:flex-col gap-3 shrink-0">
            <a
              href={whatsappLink}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center justify-center gap-2 px-5 py-3 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-xs sm:text-sm font-semibold shadow-xs transition-colors"
            >
              <MessageCircle className="w-4 h-4" aria-hidden="true" />
              <span>{isTa ? 'WhatsApp மூலம் தொடர்பு கொள்ள' : 'Message on WhatsApp'}</span>
            </a>
            <a
              href="tel:+917200015790"
              className="inline-flex items-center justify-center gap-2 px-5 py-3 rounded-xl bg-primary hover:bg-[#c2410c] text-white text-xs sm:text-sm font-semibold shadow-xs transition-colors"
            >
              <Phone className="w-4 h-4" aria-hidden="true" />
              <span>{isTa ? 'இப்போது அழைக்கவும்' : 'Call +91 72000 15790'}</span>
            </a>
          </div>
        </div>
      </section>
    </div>
  );
};
