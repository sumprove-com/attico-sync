/**
 * parser.js
 * Maps raw RELPER XML fields → Webflow CMS field schema.
 */

import { formatDescriptionHtml, formatDescriptionPlain } from './descriptionFormat.js';
import { unknownHeatingTypes } from './labels.js';

const TIP_MAP = {
  'Stan': 'Stan',
  'Kuca': 'Kuca',
  'Kuća': 'Kuca',
  'Lokal': 'Lokal',
  'Poslovni prostor': 'Lokal',
  'Garaza': 'Garaza',
  'Garaža': 'Garaza',
  'Plac': 'Plac',
  'Građevinsko zemljište': 'Gradjevinsko zemljiste',
  'Gradjevinsko zemljiste': 'Gradjevinsko zemljiste',
  'Vikendica': 'Vikendica',
};

const DEFAULT_TIP = 'Plac';

const LAND_TYPES = new Set(['Plac', 'Gradjevinsko zemljiste']);

// Land for sale is sometimes entered in RELPER with the price per m² instead of
// the total. No plot sells for less than this in total, so a lower price is per m².
const MAX_LAND_PRICE_PER_M2 = 1000;

const PURPOSE_MAP = {
  '1': 'Iznajmljivanje',
  '2': 'Prodaja',
};

const str = (val) => (val != null ? String(val).trim() : '');
const num = (val) => {
  const n = parseFloat(str(val));
  return isNaN(n) ? null : n;
};

/**
 * Returns the total price and, for land priced per m², that price as well.
 * The site shows the price per m²; the filter and the schema use the total.
 */
const parsePrice = ({ price, surface, isLandForSale }) => {
  const perM2 = isLandForSale && price > 0 && price < MAX_LAND_PRICE_PER_M2 && surface > 0;
  if (!perM2) return { cena: price, cena_po_m2: null };
  return {
    cena: Math.round(price * surface),
    cena_po_m2: price,
  };
};

/**
 * Studios count as 0.5 rooms in the site filter, but RELPER often has them
 * entered as 1, so a flat with 1 room and "garsonjera" in the title gets 0.5.
 */
const parseRooms = ({ rooms, tip_raw, naziv }) =>
  rooms === 1 && TIP_MAP[tip_raw] === 'Stan' && /garsonjer/i.test(naziv) ? 0.5 : rooms;

const parseElementSet = (container, key) => {
  const els = container?.[key];
  if (!els) return new Set();
  return new Set((Array.isArray(els) ? els : [els]).map((e) => str(e).toLowerCase()));
};

const amenityText = (set, ...labels) =>
  labels.some((l) => set.has(l.toLowerCase())) ? 'Yes' : null;

/**
 * Normalize a single RELPER XML item into the Webflow CMS field shape.
 * Returns null if the item is missing required fields or is deleted.
 */
export const parseProperty = (raw) => {
  if (str(raw.deleted) === '1') return null;

  const relper_id = str(raw.property_id);
  if (!relper_id) {
    console.warn('[parser] Skipping item with no ID');
    return null;
  }

  const tip_raw = str(raw.property_type);
  const tip = TIP_MAP[tip_raw] || DEFAULT_TIP;

  const transakcija = PURPOSE_MAP[str(raw.purpose_id)] || null;

  const kvadratura = num(raw.property_surface);
  const { cena, cena_po_m2 } = parsePrice({
    price: num(raw.property_price),
    surface: kvadratura,
    // TIP_MAP, not `tip`: unknown types fall back to 'Plac' and aren't land
    isLandForSale: LAND_TYPES.has(TIP_MAP[tip_raw]) && transakcija === 'Prodaja',
  });

  const ulica = str(raw.property_street);
  const broj = str(raw.property_street_number);
  const hood = str(raw.property_hood);
  const hoodPart = str(raw.property_hood_part);
  const city = str(raw.property_city);
  const lokacija = [hood, hoodPart].filter(Boolean).join(', ') || hood;

  const addressForGeocode = [ulica, broj, lokacija, city, 'Serbia']
    .filter(Boolean)
    .join(', ');

  const imagesRaw = raw.images?.image;
  let slike = [];
  if (imagesRaw) {
    slike = Array.isArray(imagesRaw) ? imagesRaw : [imagesRaw];
    slike = slike.filter(Boolean).map(str);
  }

  const other = parseElementSet(raw.other, 'other_element');
  const furniture = parseElementSet(raw.furniture, 'furniture_element');
  const equipment = parseElementSet(raw.equipment, 'equipment_element');

  const floor = str(raw.property_floor);
  const floors = str(raw.property_floors);
  const naziv = str(raw.property_name) || `${tip}, ${lokacija}`;
  const opis_sr = str(raw.property_description) || null;

  // Optional RELPER translation fields — confirm exact names with RELPER devs
  const naziv_en_raw = str(raw.property_name_en) || null;
  const opis_en_raw = str(raw.property_description_en) || null;
  const naziv_ru_raw = str(raw.property_name_ru) || null;
  const opis_ru_raw = str(raw.property_description_ru) || null;

  const naziv_en = naziv_en_raw || naziv;
  const naziv_ru = naziv_ru_raw || naziv;
  const opis_en = opis_en_raw || opis_sr;
  const opis_ru = opis_ru_raw || opis_sr;

  return {
    relper_id,
    naziv,
    naziv_en,
    naziv_ru,
    tip,
    transakcija,
    cena,
    cena_po_m2,
    kvadratura,
    broj_soba: parseRooms({ rooms: num(raw.structure), tip_raw, naziv }),
    sprat: floor ? `${floor}${floors ? `/${floors}` : ''}` : null,
    lokacija,
    grad: city || null,
    adresa: ulica || null,
    addressForGeocode,
    slike,
    prva_slika: slike[0] || null,
    opis_sr,
    opis_sr_plain: formatDescriptionPlain(opis_sr),
    opis_sr_html: formatDescriptionHtml(opis_sr),
    opis_en,
    opis_en_plain: formatDescriptionPlain(opis_en),
    opis_en_html: formatDescriptionHtml(opis_en),
    opis_ru,
    opis_ru_plain: formatDescriptionPlain(opis_ru),
    opis_ru_html: formatDescriptionHtml(opis_ru),
    locale_fallback: {
      en: !naziv_en_raw || !opis_en_raw,
      ru: !naziv_ru_raw || !opis_ru_raw,
    },
    heating: str(raw.heating?.heating_type) || null,
    beds: amenityText(furniture, 'Kreveti'),
    fridge: amenityText(furniture, 'Frižider'),
    closets: amenityText(furniture, 'Plakari/Ormani'),
    sink: amenityText(furniture, 'Sudopera'),
    kitchen_elements: amenityText(furniture, 'Kuhinjski elementi'),
    stove: amenityText(furniture, 'Šporet'),
    washing_machine: amenityText(furniture, 'Veš mašina'),
    dishwasher: amenityText(furniture, 'Mašina za sudove'),
    tv: amenityText(furniture, 'TV'),
    air_conditioning: amenityText(equipment, 'Klima'),
    parking: amenityText(other, 'Parking'),
    elevator: amenityText(other, 'Lift'),
    terrace: amenityText(other, 'Terasa'),
    video_surveillance: amenityText(other, 'Video nadzor'),
    pet_friendly: amenityText(other, 'Pet friendly', 'Ljubimci'),
    lat: num(raw.property_location_lat) ?? num(raw.location_lat),
    lng: num(raw.property_location_lng) ?? num(raw.location_lng),
  };
};

/**
 * Parse all items from the RELPER feed.
 * Filters out nulls (items that failed validation).
 */
export const parseProperties = (rawItems) => {
  const results = rawItems.map(parseProperty).filter(Boolean);
  console.log(`[parser] Parsed ${results.length}/${rawItems.length} items successfully`);
  const unknown = [...new Set(results.flatMap((p) => unknownHeatingTypes(p.heating)))];
  if (unknown.length) {
    console.warn(`[parser] Heating types without a translation (add them to src/labels.js): ${unknown.join(', ')}`);
  }
  return results;
};

const LOCALE_TEXT = {
  sr: { naziv: 'naziv', plain: 'opis_sr_plain', html: 'opis_sr_html' },
  en: { naziv: 'naziv_en', plain: 'opis_en_plain', html: 'opis_en_html' },
  ru: { naziv: 'naziv_ru', plain: 'opis_ru_plain', html: 'opis_ru_html' },
};

export const getLocaleText = (prop, locale) => {
  const keys = LOCALE_TEXT[locale] || LOCALE_TEXT.sr;
  return {
    naziv: prop[keys.naziv],
    opis_plain: prop[keys.plain],
    opis_html: prop[keys.html],
  };
};
