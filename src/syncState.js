import { readFile, writeFile } from 'fs/promises';
import { existsSync } from 'fs';

/**
 * Sync state persisted between runs (GitHub Actions cache):
 *  - items: RELPER ID → what was last pushed to Webflow:
 *      data          fingerprint of the listing data, without photos
 *      photoUrls     hash of the RELPER photo URLs
 *      photoContent  hash of the photo files (null = not known yet)
 *      photosPending true when some photo couldn't be converted to WebP
 *    A plain string is a fingerprint from before photos were tracked separately.
 *  - photos: RELPER photo URL → { sha, url } of its WebP copy in Webflow
 *  - missing: RELPER ID → number of runs in a row it was absent from the feed
 *  - lastSitePublish: day of the last full-site publish
 *  - lastFeedCount: feed size from the last run that applied removals,
 *    used to detect a partial/broken feed before archiving listings
 *  - archivedAt: Webflow item ID → when the sync first saw it archived,
 *    used to delete archived items after ARCHIVE_DELETE_DAYS
 */
const STATE_FILE = './sync-state.json';

const emptyState = () => ({
  version: 2,
  lastFeedCount: null,
  lastSitePublish: null,
  items: {},
  photos: {},
  missing: {},
  archivedAt: {},
});

export const loadSyncState = async () => {
  if (!existsSync(STATE_FILE)) {
    console.log('[state] No sync state found — all feed items will be pushed once');
    return emptyState();
  }
  try {
    const state = { ...emptyState(), ...JSON.parse(await readFile(STATE_FILE, 'utf-8')), version: 2 };
    console.log(
      `[state] Loaded fingerprints for ${Object.keys(state.items).length} items (last feed size: ${state.lastFeedCount ?? 'unknown'})`
    );
    return state;
  } catch {
    console.warn('[state] Sync state corrupted — starting fresh');
    return emptyState();
  }
};

export const saveSyncState = async (state, { quiet = false } = {}) => {
  await writeFile(STATE_FILE, JSON.stringify(state, null, 2));
  if (!quiet) console.log(`[state] Saved fingerprints for ${Object.keys(state.items).length} items`);
};
