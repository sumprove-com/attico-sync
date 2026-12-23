/**
 * Display text for the property type and transaction, per locale.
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
