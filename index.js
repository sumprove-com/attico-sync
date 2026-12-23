import dotenv from 'dotenv';
dotenv.config();
import { fetchFeed } from './src/relper.js';
import { parseProperties } from './src/parser.js';
import { loadCache, saveCache, geocodeProperties } from './src/geocoder.js';
import {
  loadCache as loadTranslateCache,
  saveCache as saveTranslateCache,
  translateProperties,
  markTranslationPushed,
} from './src/translator.js';
import {
  fetchSiteLocales,
  fetchCMSItems,
  fetchLiveItemIds,
  createItem,
  updateItem,
  archiveItem,
  deleteItem,
  buildFingerprint,
  buildLegacyFingerprint,
  logTokenScopes,
} from './src/webflow.js';
import { preparePhotos, hashList } from './src/images.js';
import { publishSiteDaily } from './src/sitePublish.js';
import { loadSyncState, saveSyncState } from './src/syncState.js';

// Stop the whole run when the feed shrinks below this share of the last known size
// (protects the site from a partial/broken RELPER response).
const MIN_FEED_RATIO = Number(process.env.MIN_FEED_RATIO || 0.9);

// A listing is archived only after it was absent from this many feeds in a row,
// so one incomplete feed can't take it off the site.
const MISSING_RUNS_BEFORE_ARCHIVE = Number(process.env.MISSING_RUNS_BEFORE_ARCHIVE || 2);

// Archived items are deleted from the CMS after this many days, so they stop
// counting toward the Webflow CMS item limit.
const ARCHIVE_DELETE_DAYS = Number(process.env.ARCHIVE_DELETE_DAYS ?? 10);
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Index CMS items by RELPER ID. When several CMS items share one ID, keep the
 * best one (live, then not archived, then most recently updated) and return
 * the rest as duplicates to be archived.
 */
const indexCmsItems = (items, liveIds) => {
  const groups = new Map();
  let withoutId = 0;

  for (const item of items) {
    const id = item.fieldData['estate-id'];
    if (id == null || id === '') {
      withoutId++;
      continue;
    }
    const key = String(id);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }

  const rank = (item) => (liveIds.has(item.id) ? 2 : 0) + (item.isArchived ? 0 : 1);
  const cmsMap = new Map();
  const duplicates = [];

  for (const [key, group] of groups) {
    group.sort(
      (a, b) => rank(b) - rank(a) || String(b.lastUpdated ?? '').localeCompare(String(a.lastUpdated ?? ''))
    );
    cmsMap.set(key, group[0]);
    for (const dup of group.slice(1)) duplicates.push([key, dup]);
  }

  if (withoutId > 0) {
    console.warn(`[sync] ${withoutId} CMS items have no estate-id — left untouched`);
  }
  const activeDuplicates = duplicates.filter(([, item]) => !item.isArchived || liveIds.has(item.id));
  if (activeDuplicates.length > 0) {
    console.warn(`[sync] Found ${activeDuplicates.length} duplicate CMS items — extra copies will be archived`);
  }

  return { cmsMap, duplicates };
};

/**
 * Decide what has to be sent for an existing listing.
 * Returns { sendData, photos, next }: photos is null when they stay untouched,
 * next is the state to remember once the push succeeds.
 */
const planUpdate = async (prop, previous, { state, dryRun, photoRun }) => {
  const data = buildFingerprint(prop);
  const photoUrls = hashList(prop.slike);

  // First run after the upgrade: nothing changed → adopt the listing as it is,
  // so photos already converted in Webflow are not replaced.
  if (typeof previous === 'string') {
    previous =
      previous === buildLegacyFingerprint(prop)
        ? { data, photoUrls, photoContent: null, photosPending: false }
        : null;
  }

  const sendData = previous?.data !== data;
  const sameUrls = previous?.photoUrls === photoUrls;
  if (sameUrls && !previous.photosPending) {
    return { sendData, photos: null, next: { ...previous, data } };
  }

  // A dry run uploads nothing, so it only shows how many photos would be sent
  if (dryRun) return { sendData, photos: prop.slike, next: null };

  const prepared = await preparePhotos(prop, state.photos, photoRun);
  const next = {
    data,
    photoUrls,
    photoContent: prepared.contentHash,
    photosPending: !prepared.complete,
  };

  const stillFailing = sameUrls && !prepared.complete;
  const sameContent = prepared.complete && prepared.contentHash === previous?.photoContent;
  return { sendData, photos: stillFailing || sameContent ? null : prepared.urls, next };
};

const run = async () => {
  const startTime = Date.now();
  const dryRun = process.env.DRY_RUN === 'true';
  console.log(`\n${'─'.repeat(60)}`);
  console.log(`[sync] Starting — ${new Date().toISOString()}`);
  console.log(`[sync] DRY RUN: ${dryRun ? 'YES (no changes will be written)' : 'NO'}`);
  console.log('─'.repeat(60));

  const stats = { created: 0, updated: 0, republished: 0, archived: 0, deleted: 0, skipped: 0, errors: 0 };
  let failed = false;
  let state = null;
  const photoRun = { converted: 0, permissionError: null };

  try {
    // ── Step 1: Fetch + parse RELPER XML ──────────────────────────
    const rawItems = await fetchFeed();
    const properties = parseProperties(rawItems);

    if (properties.length === 0) {
      throw new Error('No valid listings in the RELPER feed — stopped, nothing was changed');
    }

    // ── Step 1b: Resolve Webflow locale IDs (sr / en / ru) ───────
    await fetchSiteLocales();
    if (dryRun) await logTokenScopes();

    // ── Step 2: Fetch existing Webflow CMS items + live status ────
    const cmsItems = await fetchCMSItems();
    const liveIds = await fetchLiveItemIds();
    const { cmsMap, duplicates } = indexCmsItems(cmsItems, liveIds);
    console.log(`[sync] CMS has ${cmsMap.size} existing items`);

    const isLive = (item) => liveIds.has(item.id) && !item.isArchived;
    const liveListingCount = [...cmsMap.values()].filter(isLive).length;
    state = await loadSyncState();

    // ── Step 2b: Stop on an incomplete feed, before anything is written ──
    // Compare with the last run's feed size; on the first run (no state yet)
    // compare with how many listings are live on the site right now.
    const baseline = state.lastFeedCount ?? liveListingCount;
    const forceRemovals = process.env.FORCE_REMOVALS === 'true';
    if (properties.length < baseline * MIN_FEED_RATIO && !forceRemovals) {
      throw new Error(
        `Feed has ${properties.length} listings, last run had ${baseline} (limit is ${MIN_FEED_RATIO * 100}%) — ` +
        'stopped, nothing was changed. If they were really removed in RELPER, run the workflow manually with force_removals.'
      );
    }

    // ── Step 3: Geocode (Scenario B — no coords in XML) ───────────
    await loadCache();
    await geocodeProperties(properties, cmsMap);
    await saveCache();

    // ── Step 3b: Translate name + description (sr → en / ru) ────
    await loadTranslateCache();
    await translateProperties(properties);
    await saveTranslateCache();

    // ── Step 4: Create / Update ────────────────────────────────────
    // An existing item is pushed only when its data changed since the last
    // successful push (fingerprint) or when it isn't live on the site.
    for (const prop of properties) {
      const existing = cmsMap.get(prop.relper_id);
      // Mark as seen — what's left after this loop is no longer in the feed.
      // Done first, so a listing that fails below isn't archived as missing.
      cmsMap.delete(prop.relper_id);
      delete state.missing[prop.relper_id];

      try {
        const previous = existing ? state.items[prop.relper_id] : null;
        const { sendData, photos, next } = await planUpdate(prop, previous, { state, dryRun, photoRun });
        let pushed = false;

        if (!existing) {
          if (await createItem(prop, photos)) {
            stats.created++;
            pushed = true;
          } else stats.errors++;
        } else if (!isLive(existing) || sendData || photos) {
          const republish = !isLive(existing);
          if (republish) {
            console.log(
              `[sync] ${prop.relper_id} is in feed but not live (${existing.isArchived ? 'archived' : 'unpublished'}) — republishing`
            );
          }
          if (await updateItem(existing.id, prop, photos)) {
            if (republish) stats.republished++;
            else stats.updated++;
            pushed = true;
          } else stats.errors++;
        } else {
          stats.skipped++;
          if (!dryRun) state.items[prop.relper_id] = next;
        }

        if (pushed && !dryRun) {
          state.items[prop.relper_id] = next;
          markTranslationPushed(prop.relper_id, prop.naziv, prop.opis_sr);
          // Keep uploaded photos even if a long run gets interrupted
          if (photos) await saveSyncState(state, { quiet: true });
        }

      } catch (err) {
        console.error(`[sync] Error processing ${prop.relper_id}: ${err.message}`);
        stats.errors++;
        // Continue — don't let one bad item abort the whole run
      }
    }

    await saveTranslateCache();

    // ── Step 5: Archive items no longer in feed + duplicates ──────
    // Items that are already archived and not live are left alone.
    const notInFeed = cmsMap.size;
    const needsArchiving = ([, item]) => !item.isArchived || liveIds.has(item.id);

    const toRemove = duplicates.filter(needsArchiving);
    let waiting = 0;
    for (const entry of [...cmsMap.entries()].filter(needsArchiving)) {
      const [relper_id] = entry;
      state.missing[relper_id] = (state.missing[relper_id] ?? 0) + 1;
      if (forceRemovals || state.missing[relper_id] >= MISSING_RUNS_BEFORE_ARCHIVE) toRemove.push(entry);
      else waiting++;
    }
    for (const id of Object.keys(state.missing)) if (!cmsMap.has(id)) delete state.missing[id];
    if (waiting > 0) {
      console.log(`[sync] ${waiting} listings missing from the feed — kept until the next run confirms it`);
    }

    // Archived, not-live items that are no longer needed (not in feed, or
    // an extra duplicate copy) — candidates for deletion after the grace period.
    const archivedEntries = [
      ...[...cmsMap.entries()].map(([relper_id, item]) => ({ relper_id, item, duplicate: false })),
      ...duplicates.map(([relper_id, item]) => ({ relper_id, item, duplicate: true })),
    ].filter(({ item }) => item.isArchived && !liveIds.has(item.id));

    // Forget archive dates of items that were republished or deleted elsewhere
    const archivedIds = new Set(archivedEntries.map(({ item }) => item.id));
    for (const id of Object.keys(state.archivedAt)) {
      if (!archivedIds.has(id)) delete state.archivedAt[id];
    }

    console.log(
      `[sync] ${notInFeed} CMS items not in feed, ${duplicates.length} duplicates — ${toRemove.length} need archiving`
    );
    for (const [relper_id, item] of toRemove) {
      try {
        if (await archiveItem(item, relper_id, liveIds.has(item.id))) {
          stats.archived++;
          if (!dryRun) state.archivedAt[item.id] = new Date().toISOString();
        } else stats.errors++;
      } catch (err) {
        console.error(`[sync] Error archiving ${relper_id}: ${err.message}`);
        stats.errors++;
      }
    }

    // ── Step 6: Delete items archived longer than ARCHIVE_DELETE_DAYS ──
    // Items archived before this feature existed get their clock started now.
    const now = Date.now();
    const due = [];
    for (const entry of archivedEntries) {
      if (!state.archivedAt[entry.item.id]) state.archivedAt[entry.item.id] = new Date(now).toISOString();
      const ageDays = Math.floor((now - Date.parse(state.archivedAt[entry.item.id])) / DAY_MS);
      if (ageDays >= ARCHIVE_DELETE_DAYS) due.push({ ...entry, ageDays });
    }

    console.log(
      `[sync] ${archivedEntries.length} archived items — ${due.length} archived ${ARCHIVE_DELETE_DAYS}+ days, deleting`
    );
    for (const { relper_id, item, duplicate, ageDays } of due) {
      try {
        if (await deleteItem(item, relper_id, ageDays)) {
          stats.deleted++;
          if (!dryRun) {
            delete state.archivedAt[item.id];
            if (!duplicate) delete state.items[relper_id];
          }
        } else stats.errors++;
      } catch (err) {
        console.error(`[sync] Error deleting ${relper_id}: ${err.message}`);
        stats.errors++;
      }
    }

    if (!dryRun) {
      state.lastFeedCount = properties.length;
      const usedPhotos = new Set(properties.flatMap((prop) => prop.slike));
      for (const src of Object.keys(state.photos)) if (!usedPhotos.has(src)) delete state.photos[src];
    }

    if (photoRun.permissionError) {
      console.error('[sync] New photos were sent without WebP conversion — see the [images] error above');
      failed = true;
    }

    // ── Step 7: Full-site publish, once a day (off by default) ────
    await publishSiteDaily(state, dryRun);

  } catch (err) {
    // Top-level catch — XML fetch failed, Webflow API down, etc.
    console.error(`[sync] Fatal error: ${err.message}`);
    console.error(err.stack);
    failed = true;
  }

  if (state && !dryRun) {
    try {
      await saveSyncState(state);
    } catch (err) {
      console.error(`[state] Failed to save sync state: ${err.message}`);
    }
  }

  const duration = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log('─'.repeat(60));
  console.log(`[sync] Done in ${duration}s`);
  console.log(
    `[sync] Created: ${stats.created} | Updated: ${stats.updated} | Republished: ${stats.republished} | ` +
    `Archived: ${stats.archived} | Deleted: ${stats.deleted} | Skipped: ${stats.skipped} | ` +
    `Photos converted: ${photoRun.converted} | Errors: ${stats.errors}`
  );
  console.log('─'.repeat(60));

  if (failed) process.exit(1);
};

run();
