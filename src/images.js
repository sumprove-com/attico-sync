/**
 * images.js
 * RELPER photo → WebP → Webflow asset. The CMS then imports the photo from the
 * asset URL, so listings never receive the original PNG/JPEG.
 */
import crypto from 'crypto';
import fetch from 'node-fetch';
import pLimit from 'p-limit';
import sharp from 'sharp';
import { uploadAsset, AssetPermissionError } from './webflow.js';

const WEBP_QUALITY = Number(process.env.WEBP_QUALITY || 82);
const DOWNLOAD_TIMEOUT_MS = 30000;
const DOWNLOAD_ATTEMPTS = 3;

// Photos handled at the same time. Webflow API calls stay throttled separately.
const photoLimit = pLimit(4);

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

export const hashList = (list) => sha256(JSON.stringify(list));

const downloadPhoto = async (url) => {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`download failed: ${res.status} ${res.statusText}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      if (attempt >= DOWNLOAD_ATTEMPTS) throw err;
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
};

/** Convert to WebP. rotate() bakes in the EXIF orientation, which WebP output drops. */
export const toWebp = async (input) => {
  const { data, info } = await sharp(input)
    .rotate()
    .webp({ quality: WEBP_QUALITY })
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
};

// Same photo content requested twice at once (e.g. in two listings) → one upload
const uploadsInFlight = new Map();

const convertAndUpload = (sha, input) => {
  if (!uploadsInFlight.has(sha)) {
    const job = (async () => {
      const webp = await toWebp(input);
      return uploadAsset({ fileName: `attico-${sha.slice(0, 16)}.webp`, ...webp });
    })();
    uploadsInFlight.set(sha, job);
    job.catch(() => {}).finally(() => uploadsInFlight.delete(sha));
  }
  return uploadsInFlight.get(sha);
};

const preparePhoto = async (src, cache, run) => {
  if (cache[src]) return cache[src];

  const input = await downloadPhoto(src);
  const sha = sha256(input);

  // RELPER gave the same photo a new URL — reuse the uploaded copy
  let entry = Object.values(cache).find((photo) => photo.sha === sha);
  if (!entry) {
    if (run.permissionError) throw run.permissionError;
    entry = { sha, url: await convertAndUpload(sha, input) };
    run.converted++;
  }
  cache[src] = entry;
  return entry;
};

/**
 * Get WebP URLs for all photos of a listing.
 *
 * cache: source URL → { sha, url }, kept in the sync state between runs.
 * run:   { converted, permissionError } shared by all listings of one run.
 *
 * A photo that can't be converted falls back to its original URL, so a listing
 * never loses photos. `complete` is then false and the sync retries next run.
 */
export const preparePhotos = async (prop, cache, run) => {
  let complete = true;

  const photos = await Promise.all(
    prop.slike.map((src) =>
      photoLimit(async () => {
        try {
          return await preparePhoto(src, cache, run);
        } catch (err) {
          complete = false;
          if (err instanceof AssetPermissionError) {
            if (!run.permissionError) console.error(`[images] ${err.message}`);
            run.permissionError = err;
          } else {
            console.warn(`[images] ${prop.relper_id}: photo not converted (${err.message}) — using the original`);
          }
          return { sha: null, url: src };
        }
      })
    )
  );

  return {
    urls: photos.map((photo) => photo.url),
    contentHash: complete ? hashList(photos.map((photo) => photo.sha)) : null,
    complete,
  };
};
