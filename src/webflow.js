import crypto from 'crypto';
import fetch, { Blob, FormData } from 'node-fetch';
import pLimit from 'p-limit';
import { heatingLabel, priceLabel, transactionLabel, typeLabel } from './labels.js';
import { getLocaleText } from './parser.js';
import { buildItemSlug } from './slug.js';

// The overrides exist for the local tests, which run against a fake Webflow.
const BASE = process.env.WEBFLOW_API_BASE || 'https://api.webflow.com/v2';

const limit = pLimit(1);
const REQUEST_DELAY_MS = Number(process.env.WEBFLOW_REQUEST_DELAY_MS || 1100);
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

/**
 * photos: image URLs to write, or null to leave the photos in the CMS alone.
 * Undefined fields are dropped from the JSON, and Webflow keeps the current
 * value of any field missing from a PATCH.
 */
const buildSharedFieldData = (prop, photos) => ({
  'estate-id': Number(prop.relper_id),
  'property-type-3': prop.tip,
  transakcija: prop.transakcija,
  room: prop.broj_soba,
  'square-footage': prop.kvadratura != null ? String(prop.kvadratura) : null,
  price: prop.cena,
  location: prop.lokacija,
  grad: prop.grad,
  street: prop.adresa,
  floor: prop.sprat,
  images: photos ? photos.map((url) => ({ url })) : undefined,
  'first-image': photos ? (photos[0] ? { url: photos[0] } : null) : undefined,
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

// Webflow rejects the whole item, in all locales, when a name is longer. A
// translation can go over the limit even when the Serbian title fits.
const MAX_NAME_LENGTH = 256;

const fitName = (name) => {
  if (!name || name.length <= MAX_NAME_LENGTH) return name;
  const cut = name.slice(0, MAX_NAME_LENGTH - 1);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > 0 ? cut.slice(0, lastSpace) : cut).replace(/[\s,;:–-]+$/, '')}…`;
};

const buildFieldData = (prop, locale, photos) => {
  const text = getLocaleText(prop, locale);
  return {
    ...buildSharedFieldData(prop, photos),
    name: fitName(text.naziv),
    'description-plain': text.opis_plain,
    'description-rich': text.opis_html,
    'tip-prikaz': typeLabel(prop.tip, locale),
    'transakcija-prikaz': transactionLabel(prop.transakcija, locale),
    'cena-prikaz': priceLabel(prop, locale),
    heating: heatingLabel(prop.heating, locale),
  };
};

/**
 * Hash of the listing data we send to Webflow (all locales), without photos.
 * Photos are tracked separately so a price change doesn't re-send them.
 * Compared with the hash stored after the last successful push, so we only
 * update items whose RELPER data actually changed. Comparing with Webflow's
 * own fieldData doesn't work: Webflow rehosts images on its CDN, so image
 * URLs never match the RELPER URLs.
 */
export const buildFingerprint = (prop) => {
  const locales = getLocales();
  const payload = locales.keys.map((locale) => [locale, buildFieldData(prop, locale, null)]);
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
  images: fieldData.images ? `[${fieldData.images.length} images]` : '[unchanged — not sent]',
});

const logDryRunFieldData = (action, prop, locale, locales, photos) => {
  logLocaleFallback(prop, locale);
  const fieldData = buildFieldData(prop, locale, photos);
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

const patchItemLocales = async (collectionId, itemId, prop, locales, localeKeys, photos) => {
  const items = localeKeys.map((locale) => {
    logLocaleFallback(prop, locale);
    return {
      id: itemId,
      cmsLocaleId: locales.byKey[locale].cmsLocaleId,
      // Item is in the feed, so it must be visible — this also restores
      // listings that were archived/unpublished and came back to RELPER.
      isDraft: false,
      isArchived: false,
      fieldData: buildFieldData(prop, locale, photos),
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

export const createItem = async (prop, photos) => {
  const locales = getLocales();

  if (process.env.DRY_RUN === 'true') {
    for (const locale of locales.keys) {
      logDryRunFieldData('create', prop, locale, locales, photos);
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
          ...buildFieldData(prop, 'sr', photos),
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
    const patched = await patchItemLocales(collectionId, itemId, prop, locales, secondaryLocales, photos);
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

/** photos: URLs to write, or null when the listing's photos didn't change. */
export const updateItem = async (itemId, prop, photos) => {
  const locales = getLocales();

  if (process.env.DRY_RUN === 'true') {
    for (const locale of locales.keys) {
      logDryRunFieldData('update', prop, locale, locales, photos);
    }
    return true;
  }

  const collectionId = process.env.WEBFLOW_COLLECTION_ID;
  const patched = await patchItemLocales(collectionId, itemId, prop, locales, locales.keys, photos);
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

/** The token can't upload assets — pointless to retry for every photo. */
export class AssetPermissionError extends Error {}

const waitUntilHosted = async (url) => {
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(15000) }).catch(() => null);
    if (res?.ok) return;
    await sleep(1000 * (attempt + 1));
  }
  throw new Error(`uploaded asset is not reachable: ${url}`);
};

/** Upload a WebP file to the site's assets and return its public URL. */
export const uploadAsset = async ({ fileName, data, width, height }) => {
  const siteId = process.env.WEBFLOW_SITE_ID;
  if (!siteId) throw new AssetPermissionError('WEBFLOW_SITE_ID is required to upload photos');

  const res = await throttledFetch(`${BASE}/sites/${siteId}/assets`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({
      fileName,
      fileHash: crypto.createHash('md5').update(data).digest('hex'),
      size: data.length,
      width,
      height,
      ...(process.env.WEBFLOW_ASSET_FOLDER_ID && { parentFolder: process.env.WEBFLOW_ASSET_FOLDER_ID }),
    }),
  });

  if (res.status === 401 || res.status === 403) {
    throw new AssetPermissionError(
      `Webflow refused the photo upload (${res.status}) — add the assets:write scope to WEBFLOW_API_TOKEN`
    );
  }
  if (!res.ok) throw new Error(`asset create failed: ${res.status} — ${await res.text()}`);

  const asset = await res.json();
  if (!asset.hostedUrl) throw new Error('asset response has no hostedUrl');

  // No uploadUrl → Webflow already has this exact file
  if (asset.uploadUrl) {
    const form = new FormData();
    for (const [key, value] of Object.entries(asset.uploadDetails ?? {})) form.append(key, value);
    form.append('file', new Blob([data], { type: 'image/webp' }), fileName);
    const upload = await fetch(asset.uploadUrl, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(60000),
    });
    if (!upload.ok) throw new Error(`asset upload failed: ${upload.status} — ${await upload.text()}`);
  }

  // Webflow silently skips CMS images it can't download, so wait for the file
  await waitUntilHosted(asset.hostedUrl);
  return asset.hostedUrl;
};

/** Dry-run helper: show whether the token has every scope the sync can need. */
export const logTokenScopes = async () => {
  const res = await throttledFetch(`${BASE}/token/introspect`, { headers: headers() });
  if (!res.ok) {
    console.warn(`[webflow] Could not read token scopes: ${res.status}`);
    return;
  }
  const scope = (await res.json()).authorization?.scope ?? '';
  const granted = new Set(Array.isArray(scope) ? scope : scope.split(/[\s,]+/));
  const needed = ['cms:read', 'cms:write', 'sites:read', 'assets:write', 'sites:write'];
  console.log(`[webflow] Token scopes: ${needed.map((s) => `${s}=${granted.has(s) ? 'yes' : 'NO'}`).join(', ')}`);
};

/** Dry-run helper: show fields the sync writes that the CMS collection doesn't have. */
export const checkCollectionFields = async (prop) => {
  const res = await throttledFetch(`${BASE}/collections/${process.env.WEBFLOW_COLLECTION_ID}`, { headers: headers() });
  if (!res.ok) {
    console.warn(`[webflow] Could not read the collection fields: ${res.status}`);
    return;
  }
  const existing = new Set((await res.json()).fields.map((field) => field.slug));
  const written = Object.keys(buildFieldData(prop, 'sr', prop.slike));
  const missing = written.filter((slug) => !existing.has(slug));
  if (missing.length === 0) {
    console.log(`[webflow] Collection fields: all ${written.length} found`);
  } else {
    const unused = [...existing].filter((slug) => !written.includes(slug));
    console.error(`[webflow] Collection fields MISSING: ${missing.join(', ')} (not used by the sync: ${unused.join(', ')})`);
  }
};

export const fetchCustomDomains = async () => {
  const res = await throttledFetch(`${BASE}/sites/${process.env.WEBFLOW_SITE_ID}/custom_domains`, {
    headers: headers(),
  });
  if (!res.ok) throw new Error(`[webflow] fetchCustomDomains failed: ${res.status} — ${await res.text()}`);
  return (await res.json()).customDomains ?? [];
};

/** Publish the whole site, including pending Designer changes. */
export const publishSite = async (target) => {
  const res = await throttledFetch(`${BASE}/sites/${process.env.WEBFLOW_SITE_ID}/publish`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify(target),
  });
  if (!res.ok) {
    throw new Error(
      `[webflow] Site publish failed: ${res.status} — ${await res.text()} (the token needs the sites:write scope)`
    );
  }
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
