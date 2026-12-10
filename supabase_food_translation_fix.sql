-- ==============================================================================
-- KANCHI AMBAL CATERING — COMPLETE ENGLISH & TAMIL FOOD TRANSLATION MIGRATION
-- File: supabase_food_translation_fix.sql
-- Production URL: https://kanchiambalcatering01.vercel.app/
--
-- EXECUTION ORDER: Run AFTER supabase_schema_fix.sql (Step 2 of 4).
--
-- NON-DESTRUCTIVE GUARANTEES:
--   - Uses verified `categories (id, name, tamil_name)` and `dishes (id, category_id, name, tamil_name)`.
--   - Preserves ALL existing dish IDs, category IDs, prices, image URLs, and availability flags.
--   - NEVER deletes or duplicates existing records.
--   - Preserves valid Tamil translations already saved unless blank, missing Tamil script,
--     or known phonetic placeholder.
--
-- ROLLBACK:
--   - Restore from pre-migration database snapshot/backup taken in Step 1.
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- SECTION 1: UPDATE CATEGORY TAMIL NAMES (EXISTING RECORDS ONLY)
-- ------------------------------------------------------------------------------
WITH category_translations (en_key, ta_name) AS (
  VALUES
    ('starters', 'தொடக்க உணவுகள்'),
    ('starter', 'தொடக்க உணவுகள்'),
    ('bonda & bajji', 'போண்டா & பஜ்ஜி'),
    ('bonda-bajji', 'போண்டா & பஜ்ஜி'),
    ('beverages', 'பானங்கள்'),
    ('beverage', 'பானங்கள்'),
    ('variety rice', 'சாத வகைகள்'),
    ('rice varieties', 'சாத வகைகள்'),
    ('meals & sides', 'சாப்பாடு & துணை உணவுகள்'),
    ('vada varieties', 'வடை வகைகள்'),
    ('payasam varieties', 'பாயசம் வகைகள்'),
    ('indian breads', 'ரொட்டி வகைகள்'),
    ('gravy varieties', 'குருமா & கிரேவி வகைகள்'),
    ('halwa & sweets', 'அல்வா வகைகள்'),
    ('halwa', 'அல்வா வகைகள்'),
    ('traditional sweets', 'இனிப்பு வகைகள்'),
    ('sweets', 'இனிப்பு வகைகள்'),
    ('tiffin varieties', 'சிற்றுண்டி (டிஃபின்)'),
    ('tiffin', 'சிற்றுண்டி (டிஃபின்)'),
    ('accompaniments', 'தொட்டுக்கைகள் & சட்னி'),
    ('special counters', 'சிறப்பு கவுண்டர்கள்'),
    ('breakfast', 'காலை உணவு'),
    ('main course', 'முதன்மை உணவுகள்'),
    ('snacks', 'சிற்றுண்டி & தின்பண்டங்கள்'),
    ('desserts', 'இனிப்பு வகைகள்'),
    ('vegetable side dishes', 'காய்கறி துணை உணவுகள்'),
    ('chutneys', 'சட்னி வகைகள்'),
    ('sambar varieties', 'சாம்பார் வகைகள்'),
    ('rasam varieties', 'ரசம் வகைகள்'),
    ('banana leaf meals', 'வாழை இலை சாப்பாடு'),
    ('normal meals', 'சாதாரண சாப்பாடு'),
    ('customized meals', 'விருப்பத்திற்கேற்ற சாப்பாடு'),
    ('special menu items', 'சிறப்பு உணவு வகைகள்')
)
UPDATE public.categories c
SET tamil_name = ct.ta_name
FROM category_translations ct
WHERE LOWER(TRIM(c.name)) = ct.en_key
  AND (
    c.tamil_name IS NULL
    OR TRIM(c.tamil_name) = ''
    OR c.tamil_name !~ '[ஂ-௺]'
    OR LOWER(TRIM(c.tamil_name)) = LOWER(TRIM(c.name))
  );

-- ------------------------------------------------------------------------------
-- SECTION 2: FIX KNOWN LEGACY TAMIL TRANSLATION STRINGS ON EXISTING DISHES
-- ------------------------------------------------------------------------------
UPDATE public.dishes
SET tamil_name = 'கொண்டைக்கடலை சுண்டல்'
WHERE LOWER(TRIM(name)) = 'sundal'
  AND (
    tamil_name IS NULL
    OR TRIM(tamil_name) = ''
    OR tamil_name = 'கொண்டைக் கடலை (சுண்டல்)'
    OR tamil_name !~ '[ஂ-௺]'
  );

-- ------------------------------------------------------------------------------
-- SECTION 3: COMPREHENSIVE BILINGUAL FOOD TRANSLATION UPDATES (BY NORMALIZED ENGLISH NAME)
-- ------------------------------------------------------------------------------
WITH dish_translations (en_key, ta_name) AS (
  VALUES
    -- Starters
    ('veg cutlet', 'காய்கறி கட்லெட்'),
    ('spring roll', 'ஸ்பிரிங் ரோல்'),
    ('cheese ball', 'சீஸ் பால்'),
    ('veg roll', 'காய்கறி ரோல்'),
    ('paneer roll', 'பனீர் ரோல்'),
    ('french fries', 'பிரெஞ்சு பிரைஸ்'),
    ('veg lollipop', 'காய்கறி லாலிபாப்'),
    ('veg vanjaram', 'சைவ வஞ்சரம்'),
    ('aloo tikka', 'உருளைக்கிழங்கு டிக்கா'),
    ('cauliflower chilli', 'காலிஃபிளவர் சில்லி'),
    ('smiley veg', 'ஸ்மைலி காய்கறி'),
    ('mushroom 65', 'காளான் 65'),
    ('baby corn 65', 'பேபி கார்ன் 65'),
    ('sundal', 'கொண்டைக்கடலை சுண்டல்'),

    -- Bonda & Bajji
    ('bonda', 'போண்டா'),
    ('mysore bonda', 'மைசூர் போண்டா'),
    ('medu pakoda', 'மெது பக்கோடா'),
    ('masal bonda', 'மசாலா போண்டா'),
    ('masala bonda', 'மசாலா போண்டா'),
    ('onion bonda', 'வெங்காய போண்டா'),
    ('potato bonda', 'உருளைக்கிழங்கு போண்டா'),
    ('raw banana bajji', 'வாழைக்காய் பஜ்ஜி'),
    ('bread bajji', 'ரொட்டி பஜ்ஜி'),
    ('chilli bajji', 'மிளகாய் பஜ்ஜி'),
    ('cashew pakoda', 'முந்திரி பக்கோடா'),
    ('onion bajji', 'வெங்காய பஜ்ஜி'),
    ('potato bajji', 'உருளைக்கிழங்கு பஜ்ஜி'),
    ('paneer bajji', 'பனீர் பஜ்ஜி'),

    -- Beverages
    ('tea', 'தேநீர்'),
    ('coffee', 'காபி'),
    ('filter coffee', 'ஃபில்டர் காபி'),
    ('horlicks', 'ஹார்லிக்ஸ்'),
    ('boost', 'பூஸ்ட்'),
    ('bournvita', 'போர்ன்விட்டா'),
    ('chukku coffee', 'சுக்கு காபி'),
    ('ragi malt', 'கேழ்வரகு கூழ்'),
    ('badam milk', 'பாதாம் பால்'),
    ('welcome juice', 'வரவேற்பு பழச்சாறு'),
    ('fresh juice', 'புதிய பழச்சாறு'),
    ('milk', 'பால்'),
    ('rose milk', 'ரோஸ் மில்க்'),
    ('lemon juice', 'எலுமிச்சை பழச்சாறு'),
    ('water bottle', 'தண்ணீர் பாட்டில்'),

    -- Variety Rice
    ('sambar rice', 'சாம்பார் சாதம்'),
    ('bisi bele bath', 'பிசிபேளா பாத்'),
    ('tamarind rice', 'புளி சாதம்'),
    ('lemon rice', 'எலுமிச்சை சாதம்'),
    ('bagala bath', 'பகாலா பாத் (தயிர் சாதம்)'),
    ('curd rice', 'தயிர் சாதம்'),
    ('tomato rice', 'தக்காளி சாதம்'),
    ('veg biryani', 'காய்கறி பிரியாணி'),
    ('veg pulao', 'காய்கறி புலாவ்'),
    ('mushroom biryani', 'காளான் பிரியாணி'),
    ('gobi rice', 'காலிஃபிளவர் சாதம்'),
    ('mango rice', 'மாங்காய் சாதம்'),
    ('coconut rice', 'தேங்காய் சாதம்'),
    ('curry leaves rice', 'கறிவேப்பிலை சாதம்'),
    ('pudina rice', 'புதினா சாதம்'),
    ('mint rice', 'புதினா சாதம்'),
    ('pepper rice', 'மிளகு சாதம்'),
    ('samba rice', 'சம்பா சாதம்'),
    ('coriander rice', 'கொத்தமல்லி சாதம்'),
    ('vegetable rice', 'காய்கறி சாதம்'),
    ('jeera rice', 'சீரக சாதம்'),
    ('ghee rice', 'நெய் சாதம்'),

    -- Meals & Sides
    ('banana leaf meals', 'வாழை இலை சாப்பாடு'),
    ('banana leaf meals (customized)', 'விருப்பத்திற்கேற்ற வாழை இலை சாப்பாடு'),
    ('customized banana leaf meals', 'விருப்பத்திற்கேற்ற வாழை இலை சாப்பாடு'),
    ('normal meals', 'சாதாரண சாப்பாடு'),
    ('rice', 'சாதம்'),
    ('white rice', 'வெள்ளை சாதம்'),
    ('sambar', 'சாம்பார்'),
    ('vatha kuzhambu', 'வத்தக்குழம்பு'),
    ('rasam', 'ரசம்'),
    ('tomato rasam', 'தக்காளி ரசம்'),
    ('pepper rasam', 'மிளகு ரசம்'),
    ('pineapple rasam', 'அன்னாசி ரசம்'),
    ('garlic rasam', 'பூண்டு ரசம்'),
    ('buttermilk', 'மோர்'),
    ('poriyal', 'பொரியல்'),
    ('beans poriyal', 'பீன்ஸ் பொரியல்'),
    ('cabbage poriyal', 'முட்டைக்கோஸ் பொரியல்'),
    ('potato fry', 'உருளைக்கிழங்கு வறுவல்'),
    ('kootu', 'கூட்டு'),
    ('appalam', 'அப்பளம்'),
    ('pickle', 'ஊறுகாய்'),
    ('aviyal', 'அவியல்'),
    ('potato chips', 'உருளைக்கிழங்கு சிப்ஸ்'),
    ('banana chips', 'வாழைக்காய் சிப்ஸ்'),
    ('tapioca chips', 'மரவள்ளிக்கிழங்கு சிப்ஸ்'),
    ('nendran chips', 'நேந்திரன் சிப்ஸ்'),
    ('beeda', 'பீடா'),
    ('vathal varieties', 'வத்தல் வகைகள்'),
    ('lemon sevai', 'எலுமிச்சை சேவை'),
    ('tamarind sevai', 'புளி சேவை'),
    ('banana', 'வாழைப்பழம்'),

    -- Vada Varieties
    ('medu vada', 'உளுந்து வடை'),
    ('sago vada', 'ஜவ்வரிசி வடை'),
    ('aamai vada', 'ஆமை வடை'),
    ('thavalai vada', 'தவளை வடை'),
    ('onion vada', 'வெங்காய வடை'),
    ('masal vada', 'மசாலா வடை'),
    ('masala vada', 'மசாலா வடை'),
    ('curd vada', 'தயிர் வடை'),
    ('keerai vada', 'கீரை வடை'),

    -- Payasam Varieties
    ('payasam', 'பாயசம்'),
    ('manorama payasam', 'மனோரமா பாயசம்'),
    ('semiya payasam', 'சேமியா பாயசம்'),
    ('aval payasam', 'அவல் பாயசம்'),
    ('sago payasam', 'ஜவ்வரிசி பாயசம்'),
    ('javvarisi payasam', 'ஜவ்வரிசி பாயசம்'),
    ('semiya sago payasam', 'சேமியா ஜவ்வரிசி பாயசம்'),
    ('elaneer payasam', 'இளநீர் பாயசம்'),
    ('betel leaf payasam', 'வெற்றிலை பாயசம்'),
    ('moong dal payasam', 'பாசிப்பருப்பு பாயசம்'),
    ('paruppu payasam', 'பருப்பு பாயசம்'),
    ('paal payasam', 'பால் பாயசம்'),
    ('ada pradhaman', 'அடை பிரதமன்'),
    ('badam kheer', 'பாதாம் கீர்'),

    -- Indian Breads
    ('chapathi', 'சப்பாத்தி'),
    ('chapati', 'சப்பாத்தி'),
    ('parotta', 'பரோட்டா'),
    ('aloo parotta', 'உருளைக்கிழங்கு பரோட்டா'),
    ('paneer parotta', 'பனீர் பரோட்டா'),
    ('phulka roti', 'புல்கா ரொட்டி'),
    ('phulka', 'புல்கா'),
    ('rumali roti', 'ரூமாலி ரொட்டி'),
    ('butter naan', 'பட்டர் நான்'),
    ('naan', 'நான்'),
    ('garlic naan', 'பூண்டு நான்'),
    ('kulcha', 'குல்ச்சா'),
    ('roti', 'ரொட்டி'),

    -- Gravy Varieties
    ('chana masala', 'கொண்டைக்கடலை மசாலா'),
    ('channa masala', 'கொண்டைக்கடலை மசாலா'),
    ('paneer butter masala', 'பனீர் பட்டர் மசாலா'),
    ('kadai paneer', 'கடாய் பனீர்'),
    ('gobi masala', 'காலிஃபிளவர் மசாலா'),
    ('mushroom masala', 'காளான் மசாலா'),
    ('dal makhani', 'தால் மக்கனி'),
    ('dal tadka', 'பருப்பு தட்கா'),
    ('dal fry', 'பருப்பு வறுவல்'),
    ('mixed vegetable gravy', 'கலவை காய்கறி கிரேவி'),
    ('vegetable kurma', 'காய்கறி குருமா'),
    ('kurma', 'குருமா'),

    -- Halwa
    ('halwa', 'அல்வா'),
    ('fruit halwa', 'பழ அல்வா'),
    ('badam halwa', 'பாதாம் அல்வா'),
    ('cashew halwa', 'முந்திரி அல்வா'),
    ('tirunelveli halwa', 'திருநெல்வேலி அல்வா'),
    ('tender coconut halwa', 'இளநீர் அல்வா'),
    ('karupatti halwa', 'கருப்பட்டி அல்வா'),
    ('asoka halwa', 'அசோகா அல்வா'),
    ('kasi halwa', 'காசி அல்வா'),
    ('wheat halwa', 'கோதுமை அல்வா'),
    ('carrot halwa', 'கேரட் அல்வா'),
    ('bread halwa', 'பிரெட் அல்வா'),
    ('pineapple halwa', 'அன்னாசி அல்வா'),

    -- Sweets
    ('motichoor laddu', 'மோதிச்சூர் லட்டு'),
    ('tirupati laddu', 'திருப்பதி லட்டு'),
    ('boondi laddu', 'பூந்தி லட்டு'),
    ('laddu', 'லட்டு'),
    ('rasgulla', 'ரசகுல்லா'),
    ('sponge rasgulla', 'ஸ்பாஞ்ச் ரசகுல்லா'),
    ('jangiri', 'ஜாங்கிரி'),
    ('mini jangiri', 'மினி ஜாங்கிரி'),
    ('kova jangiri', 'கோவா ஜாங்கிரி'),
    ('jalebi', 'ஜிலேபி'),
    ('jilebi', 'ஜிலேபி'),
    ('mysore pak', 'மைசூர் பாகு'),
    ('ghee mysore pak', 'நெய் மைசூர் பாகு'),
    ('gulab jamun', 'குலாப் ஜாமுன்'),
    ('kala jamun', 'காலா ஜாமுன்'),
    ('arcot jamun', 'ஆற்காடு ஜாமுன்'),
    ('malpua', 'மால்புவா'),
    ('kaju peda', 'முந்திரி பேடா'),
    ('malai rasbhari', 'மலாய் ரஸ்பரி'),
    ('agra paan', 'ஆக்ரா பான்'),
    ('mango roll', 'மாம்பழ ரோல்'),
    ('pineapple roll', 'அன்னாசி ரோல்'),
    ('badam roll', 'பாதாம் ரோல்'),
    ('pista roll', 'பிஸ்தா ரோல்'),
    ('anarkali', 'அனார்கலி'),
    ('litchi sweet', 'லிச்சி இனிப்பு'),
    ('basundi', 'பாசுந்தி'),
    ('chocolate mysore pak', 'சாக்லேட் மைசூர் பாகு'),
    ('horlicks mysore pak', 'ஹார்லிக்ஸ் மைசூர் பாகு'),
    ('malai sandwich', 'மலாய் சாண்ட்விச்'),
    ('pineapple pudding', 'அன்னாசி புட்டிங்'),
    ('ghee laddu', 'நெய் லட்டு'),
    ('badam cassata', 'பாதாம் கசாட்டா'),
    ('malai cream roll', 'மலாய் கிரீம் ரோல்'),
    ('cashew roll', 'முந்திரி ரோல்'),
    ('kaju katli', 'காஜு கத்லி'),
    ('badam katli', 'பாதாம் கத்லி'),
    ('ajmeri cake', 'அஜ்மீரி கேக்'),
    ('sweet pongal', 'சர்க்கரை பொங்கல்'),
    ('kalkandu rice', 'கல்கண்டு சாதம்'),
    ('rava kesari', 'ரவை கேசரி'),
    ('kesari', 'கேசரி'),
    ('badusha', 'பாதுஷா'),

    -- Tiffin
    ('idli & sambar', 'இட்லி & சாம்பார்'),
    ('idli', 'இட்லி'),
    ('elaneer idli', 'இளநீர் இட்லி'),
    ('mini idli', 'மினி இட்லி'),
    ('kanchipuram idli', 'காஞ்சிபுரம் இட்லி'),
    ('thattu idli', 'தட்டு இட்லி'),
    ('khushboo idli', 'குஷ்பூ இட்லி'),
    ('heartin idli', 'ஹார்ட்டின் இட்லி'),
    ('ghee podi dosa', 'நெய் பொடி தோசை'),
    ('onion uthappam', 'வெங்காய ஊத்தப்பம்'),
    ('onion dosa', 'வெங்காய தோசை'),
    ('rava dosa', 'ரவை தோசை'),
    ('set dosa', 'செட் தோசை'),
    ('masal dosa', 'மசாலா தோசை'),
    ('masala dosa', 'மசாலா தோசை'),
    ('podi dosa', 'பொடி தோசை'),
    ('ragi dosa', 'கேழ்வரகு தோசை'),
    ('wheat dosa', 'கோதுமை தோசை'),
    ('millet dosa varieties', 'சிறுதானிய தோசை வகைகள்'),
    ('pesarattu', 'பாசிப்பயறு தோசை'),
    ('ghee dosa', 'நெய் தோசை'),
    ('dosa', 'தோசை'),
    ('appam', 'ஆப்பம்'),
    ('pongal', 'வெண் பொங்கல்'),
    ('ven pongal', 'வெண் பொங்கல்'),
    ('rava pongal', 'ரவா பொங்கல்'),
    ('thinai pongal', 'தினை பொங்கல்'),
    ('pongal vada', 'பொங்கல் வடை'),
    ('poori masala', 'பூரி மசாலா'),
    ('poori', 'பூரி'),
    ('chole bhature', 'சோலே பட்டூரே'),
    ('mini chole bhature', 'மினி சோலே பட்டூரே'),
    ('beetroot poori', 'பீட்ரூட் பூரி'),
    ('pudina poori', 'புதினா பூரி'),
    ('upma', 'உப்புமா'),
    ('rava upma', 'ரவை உப்புமா'),
    ('uthappam', 'ஊத்தப்பம்'),
    ('idiyappam', 'இடியாப்பம்'),

    -- Accompaniments
    ('tiffin sambar', 'டிஃபின் சாம்பார்'),
    ('gothsu', 'கொத்சு'),
    ('potato masala', 'உருளைக்கிழங்கு மசாலா'),
    ('veg kurma', 'காய்கறி குருமா'),
    ('pakoda kurma', 'பக்கோடா குருமா'),
    ('tomato thokku', 'தக்காளி தொக்கு'),
    ('coconut chutney', 'தேங்காய் சட்னி'),
    ('kara chutney', 'கார சட்னி'),
    ('pudina chutney', 'புதினா சட்னி'),
    ('mint chutney', 'புதினா சட்னி'),
    ('tomato chutney', 'தக்காளி சட்னி'),
    ('onion chutney', 'வெங்காய சட்னி'),
    ('peanut chutney', 'வேர்க்கடலை சட்னி'),
    ('vadacurry', 'வடகறி'),
    ('idli podi', 'இட்லி பொடி'),

    -- Special Counters
    ('cotton candy', 'பஞ்சு மிட்டாய்'),
    ('popcorn', 'பாப்கார்ன்'),
    ('fruit salad', 'பழக் கலவை'),
    ('ice varieties', 'ஐஸ் வகைகள்'),
    ('ice cream varieties', 'ஐஸ்கிரீம் வகைகள்'),
    ('live dosa counter', 'நேரடி தோசை கவுண்டர்'),
    ('chaat counter', 'சாட் கவுண்டர்'),
    ('pasta counter', 'பாஸ்தா கவுண்டர்'),
    ('ice cream counter', 'ஐஸ்கிரீம் கவுண்டர்'),
    ('juice counter', 'பழச்சாறு கவுண்டர்')
)
UPDATE public.dishes d
SET tamil_name = dt.ta_name
FROM dish_translations dt
WHERE LOWER(TRIM(d.name)) = dt.en_key
  AND (
    d.tamil_name IS NULL
    OR TRIM(d.tamil_name) = ''
    OR d.tamil_name !~ '[ஂ-௺]'
    OR LOWER(TRIM(d.tamil_name)) = LOWER(TRIM(d.name))
  );

COMMIT;

-- ------------------------------------------------------------------------------
-- SECTION 4: AUDIT ANY REMAINING UNTRANSLATED CATEGORIES OR DISHES IN SUPABASE
-- ------------------------------------------------------------------------------
SELECT 'category' AS kind, id::TEXT, name, tamil_name
FROM public.categories
WHERE tamil_name IS NULL OR TRIM(tamil_name) = '' OR tamil_name !~ '[ஂ-௺]'
UNION ALL
SELECT 'dish' AS kind, id::TEXT, name, tamil_name
FROM public.dishes
WHERE tamil_name IS NULL OR TRIM(tamil_name) = '' OR tamil_name !~ '[ஂ-௺]'
ORDER BY kind, name;
