/**
 * Display text per locale: property type, transaction, heating and price.
 *
 * Webflow Option fields share their option names between locales, so the site
 * shows these plain text fields instead. The Option fields stay Serbian: the
 * listing filter depends on their values. The wording matches the filter's own
 * translations on the site.
 */
const TYPE_LABELS = {
  Stan: { sr: 'Stan', en: 'Apartment', ru: 'Квартира' },
  Kuca: { sr: 'Kuća', en: 'House', ru: 'Дом' },
  Lokal: { sr: 'Lokal', en: 'Commercial space', ru: 'Коммерческое помещение' },
  Garaza: { sr: 'Garaža', en: 'Garage', ru: 'Гараж' },
  Plac: { sr: 'Plac', en: 'Plot', ru: 'Участок' },
  'Gradjevinsko zemljiste': { sr: 'Građevinsko zemljište', en: 'Building land', ru: 'Участок под застройку' },
  Vikendica: { sr: 'Vikendica', en: 'Holiday home', ru: 'Дача' },
};

const TRANSACTION_LABELS = {
  Prodaja: { sr: 'Prodaja', en: 'Sale', ru: 'Продажа' },
  Iznajmljivanje: { sr: 'Iznajmljivanje', en: 'Rent', ru: 'Аренда' },
};

// A value without a translation is shown as it is
const label = (labels, value, locale) => labels[value]?.[locale] ?? value;

export const typeLabel = (value, locale) => label(TYPE_LABELS, value, locale);
export const transactionLabel = (value, locale) => label(TRANSACTION_LABELS, value, locale);

const HEATING_LABELS = {
  Centralno: { sr: 'Centralno', en: 'District heating', ru: 'Центральное' },
  EG: { sr: 'Etažno', en: 'Individual (apartment boiler)', ru: 'Индивидуальное' },
  Električno: { sr: 'Električno', en: 'Electric', ru: 'Электрическое' },
  Gas: { sr: 'Gas', en: 'Gas', ru: 'Газовое' },
  Podno: { sr: 'Podno', en: 'Underfloor', ru: 'Тёплый пол' },
  Kombinovano: { sr: 'Kombinovano', en: 'Combined', ru: 'Комбинированное' },
  'Toplotne pumpe': { sr: 'Toplotne pumpe', en: 'Heat pump', ru: 'Тепловой насос' },
  'Norveški radijatori': { sr: 'Norveški radijatori', en: 'Electric panel heaters', ru: 'Электрические конвекторы' },
  'Čvrsta goriva': { sr: 'Čvrsta goriva', en: 'Solid fuel', ru: 'Твёрдое топливо' },
  'Kaljeva peć': { sr: 'Kaljeva peć', en: 'Tiled stove', ru: 'Изразцовая печь' },
};

// RELPER sends several types as one comma-separated text, e.g. "Podno,Gas"
const heatingTypes = (value) => (value ?? '').split(',').map((s) => s.trim()).filter(Boolean);

export const heatingLabel = (value, locale) =>
  heatingTypes(value).map((type) => label(HEATING_LABELS, type, locale)).join(', ') || null;

export const unknownHeatingTypes = (value) => heatingTypes(value).filter((type) => !HEATING_LABELS[type]);

// Formatted by hand: Intl output differs between Node versions
const formatNumber = (n, thousands, decimal) => {
  const [int, dec] = String(n).split('.');
  const grouped = int.replace(/\B(?=(\d{3})+$)/g, thousands);
  return dec ? `${grouped}${decimal}${dec}` : grouped;
};

const NBSP = '\u00a0';

const PRICE_FORMAT = {
  sr: { number: (n) => formatNumber(n, '.', ','), euro: (n) => `${n}${NBSP}€`, month: '/mes.', m2: '/m²' },
  en: { number: (n) => formatNumber(n, ',', '.'), euro: (n) => `€${n}`, month: '/month', m2: '/m²' },
  ru: { number: (n) => formatNumber(n, NBSP, ','), euro: (n) => `${n}${NBSP}€`, month: '/мес.', m2: '/м²' },
};

/** "220.000 €", "300 €/mes." or, for land priced per m², "140 €/m²" */
export const priceLabel = ({ cena, cena_po_m2, transakcija }, locale) => {
  const f = PRICE_FORMAT[locale] ?? PRICE_FORMAT.sr;
  if (cena_po_m2) return `${f.euro(f.number(cena_po_m2))}${f.m2}`;
  if (!cena) return null;
  return `${f.euro(f.number(cena))}${transakcija === 'Iznajmljivanje' ? f.month : ''}`;
};
