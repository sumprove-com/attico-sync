import crypto from 'crypto';
import fetch from 'node-fetch';
import pLimit from 'p-limit';
import { getLocaleText } from './parser.js';
import { buildItemSlug } from './slug.js';

const BASE = 'https://api.webflow.com/v2';

const limit = pLimit(1);
const REQUEST_DELAY_MS = 1100;
const RETRYABLE_STATUS = new Set([500, 502, 503, 504]);
const MAX_SERVER_RETRIES = 3;
const SERVER_RETRY_DELAYS_MS = [5000, 15000, 30000];

let lastRequestTime = 0;
let siteLocales = null;

// One request at a time, spaced REQUEST_DELAY_MS apart. Retries happen
// outside the limiter — retrying inside it would deadlock pLimit(1).
const rawFetch = (url, options) =>
  limit(async () => {
    const elapsed = Date.now() - lastRequestTime;
    if (elapsed < REQUEST_DELAY_MS) {
      await sleep(REQUEST_DELAY_MS - elapsed);
    }
    lastRequestTime = Date.now();
    return fetch(url, options);
  });

/**
 * retryServerErrors: retry 5xx / network errors. Must be false for
 * non-idempotent calls (item create) — a 502 can still mean the item was
 * created, and retrying would make a duplicate.
 */
const throttledFetch = async (url, options, { retryServerErrors = true } = {}) => {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await rawFetch(url, options);
    } catch (err) {
      if (retryServerErrors && attempt < MAX_SERVER_RETRIES) {
        const wait = SERVER_RETRY_DELAYS_MS[attempt];
        console.warn(`[webflow] Network error (${err.message}) — retrying in ${wait / 1000}s (${attempt + 1}/${MAX_SERVER_RETRIES})`);
        await sleep(wait);
        continue;
      }
      throw err;
    }

    if (res.status === 429) {
      const retryAfter = parseInt(res.headers.get('retry-after') || '60', 10);
      console.warn(`[webflow] Rate limited — waiting ${retryAfter}s`);
      await sleep(retryAfter * 1000);
      continue;
    }

    if (retryServerErrors && RETRYABLE_STATUS.has(res.status) && attempt < MAX_SERVER_RETRIES) {
      const wait = SERVER_RETRY_DELAYS_MS[attempt];
      console.warn(`[webflow] ${res.status} ${res.statusText} — retrying in ${wait / 1000}s (${attempt + 1}/${MAX_SERVER_RETRIES})`);
      await sleep(wait);
      continue;
    }

    return res;
  }
};

const headers = () => ({
  'Content-Type': 'application/json',
  Authorization: `Bearer ${process.env.WEBFLOW_API_TOKEN}`,
  'accept-version': '2.0.0',
});

const resolveLocaleKey = (locale) => {
  const sub = (locale.subdirectory || '').toLowerCase();
  if (sub === 'en') return 'en';
  if (sub === 'ru') return 'ru';

  const tag = (locale.tag || '').toLowerCase();
  if (tag.startsWith('en')) return 'en';
  if (tag.startsWith('ru')) return 'ru';
  return 'sr';
};

const getLocales = () => {
  if (!siteLocales) {
    throw new Error('[webflow] Site locales not initialized — call fetchSiteLocales() first');
  }
  return siteLocales;
};

const buildLocaleConfig = (byKey) => {
  const keys = ['sr', 'en', 'ru'].filter((key) => byKey[key]?.cmsLocaleId);
  return {
    byKey,
    keys,
    cmsLocaleIds: keys.map((key) => byKey[key].cmsLocaleId),
  };
};

const loadLocalesFromEnv = () => {
  const sr = process.env.WEBFLOW_CMS_LOCALE_SR;
  const en = process.env.WEBFLOW_CMS_LOCALE_EN;
  const ru = process.env.WEBFLOW_CMS_LOCALE_RU;
  if (!sr || !en || !ru) return null;

  return buildLocaleConfig({
    sr: { cmsLocaleId: sr, tag: 'sr' },
    en: { cmsLocaleId: en, tag: 'en' },
    ru: { cmsLocaleId: ru, tag: 'ru' },
  });
};

export const fetchSiteLocales = async () => {
  const fromEnv = loadLocalesFromEnv();
  if (fromEnv) {
    siteLocales = fromEnv;
    console.log(
      `[webflow] Locales (env): ${fromEnv.keys.map((key) => `${key}=${fromEnv.byKey[key].cmsLocaleId}`).join(', ')}`
    );
    return fromEnv;
  }

  const siteId = process.env.WEBFLOW_SITE_ID;
  if (!siteId) {
    throw new Error(
      '[webflow] WEBFLOW_SITE_ID is required (or set WEBFLOW_CMS_LOCALE_SR/EN/RU env vars)'
    );
  }

  const res = await throttledFetch(`${BASE}/sites/${siteId}`, { headers: headers() });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(
      `[webflow] fetchSiteLocales failed: ${res.status} — ${body}. ` +
      'Add sites:read scope to your Webflow API token, or set WEBFLOW_CMS_LOCALE_SR, WEBFLOW_CMS_LOCALE_EN, and WEBFLOW_CMS_LOCALE_RU in .env'
    );
  }

  const data = await res.json();
  const byKey = {};

  const primary = data.locales?.primary;
  if (!primary?.cmsLocaleId) {
    throw new Error('[webflow] Site has no primary locale — enable localization in Webflow first');
  }

  byKey.sr = { cmsLocaleId: primary.cmsLocaleId, tag: primary.tag };

  for (const locale of data.locales?.secondary || []) {
    if (!locale.enabled || !locale.cmsLocaleId) continue;
    const key = resolveLocaleKey(locale);
    if (key !== 'sr') {
      byKey[key] = { cmsLocaleId: locale.cmsLocaleId, tag: locale.tag };
    }
  }

  const config = buildLocaleConfig(byKey);

  if (config.keys.length < 3) {
    console.warn(
      `[webflow] Expected 3 locales (sr/en/ru), found ${config.keys.length}: ${config.keys.join(', ')}`
    );
  }

  siteLocales = config;
  console.log(
    `[webflow] Locales: ${config.keys.map((key) => `${key}=${byKey[key].cmsLocaleId}`).join(', ')}`
  );
  return config;
};

export const fetchCMSItems = async () => {
  const collectionId = process.env.WEBFLOW_COLLECTION_ID;
  const all = [];
  let offset = 0;
  const limit_per_page = 100;

  while (true) {
    const url = `${BASE}/collections/${collectionId}/items?limit=${limit_per_page}&offset=${offset}`;
    const res = await throttledFetch(url, { headers: headers() });

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`[webflow] fetchCMSItems failed: ${res.status} — ${body}`);
    }

    const data = await res.json();
    all.push(...data.items);

    console.log(`[webflow] Fetched items ${offset + 1}–${offset + data.items.length} (total so far: ${all.length})`);

    if (data.items.length < limit_per_page) break;
    offset += limit_per_page;
  }

  console.log(`[webflow] Total CMS items fetched: ${all.length}`);
  return all;
};

/** IDs of items currently published on the live site. */
export const fetchLiveItemIds = async () => {
  const collectionId = process.env.WEBFLOW_COLLECTION_ID;
  const ids = new Set();
  let offset = 0;
  const limit_per_page = 100;

  while (true) {
    const url = `${BASE}/collections/${collectionId}/items/live?limit=${limit_per_page}&offset=${offset}`;
    const res = await throttledFetch(url, { headers: headers() });

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`[webflow] fetchLiveItemIds failed: ${res.status} — ${body}`);
    }

    const data = await res.json();
    for (const item of data.items) ids.add(item.id);

    if (data.items.length < limit_per_page) break;
    offset += limit_per_page;
  }

  console.log(`[webflow] Live items on site: ${ids.size}`);
  return ids;
};

const buildSharedFieldData = (prop) => ({
  'estate-id': Number(prop.relper_id),
  'property-type-3': prop.tip,
  transakcija: prop.transakcija,
  room: prop.broj_soba,
  'square-footage': prop.kvadratura != null ? String(prop.kvadratura) : null,
  price: prop.cena,
  location: prop.lokacija,
  street: prop.adresa,
  floor: prop.sprat,
  images: prop.slike.map((url) => ({ url })),
  'first-image': prop.prva_slika ? { url: prop.prva_slika } : null,
  heating: prop.heating,
  beds: prop.beds,
  fridge: prop.fridge,
  'closets-cabinets': prop.closets,
  sink: prop.sink,
  'kitchen-elements': prop.kitchen_elements,
  parking: prop.parking,
  elevator: prop.elevator,
  terrace: prop.terrace,
  stove: prop.stove,
  'washing-machine': prop.washing_machine,
  'air-conditioning': prop.air_conditioning,
  tv: prop.tv,
  'video-surveillance': prop.video_surveillance,
  dishwasher: prop.dishwasher,
  'pet-friendly': prop.pet_friendly,
  lat: prop.lat,
  lng: prop.lng,
});

const buildFieldData = (prop, locale) => {
  const text = getLocaleText(prop, locale);
  return {
    ...buildSharedFieldData(prop),
    name: text.naziv,
    'description-plain': text.opis_plain,
    'description-rich': text.opis_html,
  };
};

/**
 * Hash of everything we send to Webflow for this property (all locales).
 * Compared with the hash stored after the last successful push, so we only
 * update items whose RELPER data actually changed. Comparing with Webflow's
 * own fieldData doesn't work: Webflow rehosts images on its CDN, so image
 * URLs never match the RELPER URLs.
 */
export const buildFingerprint = (prop) => {
  const locales = getLocales();
  const payload = locales.keys.map((locale) => [locale, buildFieldData(prop, locale)]);
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
};

const logLocaleFallback = (prop, locale) => {
  if (locale === 'sr' || !prop.locale_fallback?.[locale]) return;
  console.warn(
    `[webflow] ${prop.relper_id} (${locale}): no translation available — using Serbian content`
  );
};

const previewFieldData = (fieldData) => ({
  ...fieldData,
  images: `[${fieldData.images.length} images]`,
});

const logDryRunFieldData = (action, prop, locale, locales) => {
  logLocaleFallback(prop, locale);
  const fieldData = buildFieldData(prop, locale);
  if (action === 'create' && locale === 'sr') {
    fieldData.slug = buildItemSlug(prop);
    console.log(
      `[webflow] DRY RUN — would bulk create (${locales.keys.join(', ')}) ` +
      `cmsLocaleIds=[${locales.cmsLocaleIds.join(', ')}]: ${prop.relper_id} — ${prop.naziv}`
    );
    console.log(
      JSON.stringify(
        {
          isArchived: false,
          isDraft: false,
          cmsLocaleIds: locales.cmsLocaleIds,
          fieldData: previewFieldData(fieldData),
        },
        null,
        2
      )
    );
    return;
  }
  if (action === 'create') {
    console.log(`[webflow] DRY RUN — would patch (${locale}): ${prop.relper_id} — ${prop.naziv}`);
    console.log(JSON.stringify(previewFieldData(fieldData), null, 2));
    return;
  }
  console.log(`[webflow] DRY RUN — would ${action} (${locale}): ${prop.relper_id} — ${prop.naziv}`);
  console.log(JSON.stringify(previewFieldData(fieldData), null, 2));
};

const publishItems = async (collectionId, itemId, locales) => {
  const res = await throttledFetch(
    `${BASE}/collections/${collectionId}/items/publish`,
    {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        items: [{ id: itemId, cmsLocaleIds: locales.cmsLocaleIds }],
      }),
    }
  );

  if (!res.ok) {
    const body = await res.text();
    console.error(`[webflow] Publish failed: ${res.status} — ${body}`);
    return false;
  }

  return true;
};

const patchItemLocales = async (collectionId, itemId, prop, locales, localeKeys) => {
  const items = localeKeys.map((locale) => {
    logLocaleFallback(prop, locale);
    return {
      id: itemId,
      cmsLocaleId: locales.byKey[locale].cmsLocaleId,
      // Item is in the feed, so it must be visible — this also restores
      // listings that were archived/unpublished and came back to RELPER.
      isDraft: false,
      isArchived: false,
      fieldData: buildFieldData(prop, locale),
    };
  });

  const res = await throttledFetch(
    `${BASE}/collections/${collectionId}/items`,
    {
      method: 'PATCH',
      headers: headers(),
      body: JSON.stringify({ items }),
    }
  );

  if (!res.ok) {
    const body = await res.text();
    console.error(`[webflow] Locale patch failed for ${prop.relper_id}: ${res.status} — ${body}`);
    return false;
  }

  return true;
};

export const createItem = async (prop) => {
  const locales = getLocales();

  if (process.env.DRY_RUN === 'true') {
    for (const locale of locales.keys) {
      logDryRunFieldData('create', prop, locale, locales);
    }
    return true;
  }

  const collectionId = process.env.WEBFLOW_COLLECTION_ID;

  const res = await throttledFetch(
    `${BASE}/collections/${collectionId}/items/bulk?skipInvalidFiles=true`,
    {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        cmsLocaleIds: locales.cmsLocaleIds,
        isArchived: false,
        isDraft: false,
        fieldData: {
          ...buildFieldData(prop, 'sr'),
          slug: buildItemSlug(prop),
        },
      }),
    },
    { retryServerErrors: false }
  );

  if (!res.ok) {
    const body = await res.text();
    console.error(`[webflow] Bulk create failed for ${prop.relper_id}: ${res.status} — ${body}`);
    return false;
  }

  const data = await res.json();
  const itemId = data.id || data.items?.[0]?.id;
  if (!itemId) {
    console.error(`[webflow] Bulk create response missing item id for ${prop.relper_id}`);
    return false;
  }

  const secondaryLocales = locales.keys.filter((key) => key !== 'sr');
  if (secondaryLocales.length > 0) {
    const patched = await patchItemLocales(collectionId, itemId, prop, locales, secondaryLocales);
    if (!patched) {
      console.warn(`[webflow] Created ${itemId} but secondary locale patch failed for ${prop.relper_id}`);
      return false;
    }
  }

  const published = await publishItems(collectionId, itemId, locales);

  if (published) {
    console.log(
      `[webflow] Created (${locales.keys.join(', ')}): ${prop.relper_id} — ${prop.naziv} (${itemId})`
    );
    return true;
  }

  console.warn(`[webflow] Created draft but publish failed for ${prop.relper_id} (${itemId})`);
  return false;
};

export const updateItem = async (itemId, prop) => {
  const locales = getLocales();

  if (process.env.DRY_RUN === 'true') {
    for (const locale of locales.keys) {
      logDryRunFieldData('update', prop, locale, locales);
    }
    return true;
  }

  const collectionId = process.env.WEBFLOW_COLLECTION_ID;
  const patched = await patchItemLocales(collectionId, itemId, prop, locales, locales.keys);
  if (!patched) return false;

  const published = await publishItems(collectionId, itemId, locales);

  if (published) {
    console.log(
      `[webflow] Updated (${locales.keys.join(', ')}): ${prop.relper_id} — ${prop.naziv}`
    );
    return true;
  }

  console.warn(`[webflow] Updated draft but publish failed for ${prop.relper_id} (${itemId})`);
  return false;
};

const unpublishLive = async (collectionId, itemId, relper_id, locales) => {
  const res = await throttledFetch(
    `${BASE}/collections/${collectionId}/items/live`,
    {
      method: 'DELETE',
      headers: headers(),
      body: JSON.stringify({
        items: [{ id: itemId, cmsLocaleIds: locales.cmsLocaleIds }],
      }),
    }
  );

  if (!res.ok && res.status !== 404) {
    const body = await res.text();
    console.error(`[webflow] Unpublish failed for item ${itemId}: ${res.status} — ${body}`);
    return false;
  }

  console.log(
    `[webflow] Unpublished (${locales.keys.join(', ')}) item ${itemId} (RELPER ID: ${relper_id})`
  );
  return true;
};

/**
 * Remove a listing that is no longer in the RELPER feed (or is a duplicate):
 * take it off the live site, then archive it in the CMS. Archived items are
 * skipped on later runs, and are restored automatically by updateItem if the
 * listing comes back to RELPER. Archiving is reversible, unlike deleting.
 */
export const archiveItem = async (item, relper_id, isLive) => {
  const locales = getLocales();

  if (process.env.DRY_RUN === 'true') {
    console.log(
      `[webflow] DRY RUN — would ${isLive ? 'unpublish + ' : ''}archive item ${item.id} (RELPER ID: ${relper_id}) — ${item.fieldData?.name}`
    );
    return true;
  }

  const collectionId = process.env.WEBFLOW_COLLECTION_ID;

  if (isLive && !(await unpublishLive(collectionId, item.id, relper_id, locales))) {
    return false;
  }

  const res = await throttledFetch(
    `${BASE}/collections/${collectionId}/items/${item.id}`,
    {
      method: 'PATCH',
      headers: headers(),
      body: JSON.stringify({
        isArchived: true,
        fieldData: { name: item.fieldData.name, slug: item.fieldData.slug },
      }),
    }
  );

  if (!res.ok) {
    const body = await res.text();
    console.error(`[webflow] Archive failed for item ${item.id} (RELPER ID: ${relper_id}): ${res.status} — ${body}`);
    return false;
  }

  console.log(`[webflow] Archived item ${item.id} (RELPER ID: ${relper_id}) — ${item.fieldData.name}`);
  return true;
};

/**
 * Permanently delete an archived (not live) item from the CMS so it stops
 * counting toward the plan's CMS item limit. Not reversible — if the listing
 * comes back to RELPER later, the sync simply creates it again.
 */
export const deleteItem = async (item, relper_id, ageDays) => {
  const locales = getLocales();

  if (process.env.DRY_RUN === 'true') {
    console.log(
      `[webflow] DRY RUN — would delete item ${item.id} (RELPER ID: ${relper_id}, archived ${ageDays}d) — ${item.fieldData?.name}`
    );
    return true;
  }

  const collectionId = process.env.WEBFLOW_COLLECTION_ID;
  const res = await throttledFetch(
    `${BASE}/collections/${collectionId}/items`,
    {
      method: 'DELETE',
      headers: headers(),
      body: JSON.stringify({
        items: [{ id: item.id, cmsLocaleIds: locales.cmsLocaleIds }],
      }),
    }
  );

  if (!res.ok && res.status !== 404) {
    const body = await res.text();
    console.error(`[webflow] Delete failed for item ${item.id} (RELPER ID: ${relper_id}): ${res.status} — ${body}`);
    return false;
  }

  console.log(
    `[webflow] Deleted item ${item.id} (RELPER ID: ${relper_id}, archived ${ageDays}d) — ${item.fieldData?.name}`
  );
  return true;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
