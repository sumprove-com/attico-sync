import { readFile, writeFile } from 'fs/promises';
import { existsSync } from 'fs';

/**
 * Sync state persisted between runs (GitHub Actions cache):
 *  - items: RELPER ID → fingerprint of the data last pushed to Webflow
 *  - lastFeedCount: feed size from the last run that applied removals,
 *    used to detect a partial/broken feed before archiving listings
 *  - archivedAt: Webflow item ID → when the sync first saw it archived,
 *    used to delete archived items after ARCHIVE_DELETE_DAYS
 */
const STATE_FILE = './sync-state.json';

const emptyState = () => ({ version: 1, lastFeedCount: null, items: {}, archivedAt: {} });

export const loadSyncState = async () => {
  if (!existsSync(STATE_FILE)) {
    console.log('[state] No sync state found — all feed items will be pushed once');
    return emptyState();
  }
  try {
    const state = { ...emptyState(), ...JSON.parse(await readFile(STATE_FILE, 'utf-8')) };
    console.log(
      `[state] Loaded fingerprints for ${Object.keys(state.items).length} items (last feed size: ${state.lastFeedCount ?? 'unknown'})`
    );
    return state;
  } catch {
    console.warn('[state] Sync state corrupted — starting fresh');
    return emptyState();
  }
};

export const saveSyncState = async (state) => {
  await writeFile(STATE_FILE, JSON.stringify(state, null, 2));
  console.log(`[state] Saved fingerprints for ${Object.keys(state.items).length} items`);
};
