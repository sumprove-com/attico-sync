# attico-sync

RELPER XML Feed → Webflow CMS sync service for Attico Group.

Runs every 30 minutes via GitHub Actions. Reads RELPER XML, geocodes addresses via Mapbox, syncs to Webflow CMS.

---

## Setup

### 1. Install dependencies
```bash
npm install
```

### 2. Configure environment
```bash
cp .env.example .env
```

Fill in `.env`:

| Variable | Description |
|---|---|
| `RELPER_FEED_URL` | RELPER XML feed URL (set to `mock://` for local testing) |
| `WEBFLOW_API_TOKEN` | Webflow API token (Site Settings → Integrations → API Access) |
| `WEBFLOW_COLLECTION_ID` | Nekretnine collection ID (from Webflow CMS URL or API) |
| `WEBFLOW_SITE_ID` | Site ID (required — used to resolve sr/en/ru locale IDs) |
| `MAPBOX_TOKEN` | Mapbox access token (for geocoding) |
| `DRY_RUN` | Set to `true` to log what would happen without writing to Webflow |

Auth for RELPER is embedded in `RELPER_FEED_URL` as a query param (`?secret=...`). `RELPER_API_KEY` in `.env.example` is unused by the code today.

### 3. Get your Webflow Collection ID
1. Open Webflow Designer → CMS → Nekretnine collection
2. The URL contains the collection ID: `webflow.com/dashboard/sites/{site-id}/cms/{collection-id}`
3. Or: call `GET https://api.webflow.com/v2/sites/{site-id}/collections` with your token

---

## Running locally

```bash
# Test with mock XML feed (no Webflow writes)
RELPER_FEED_URL=mock:// DRY_RUN=true npm start

# Test with mock XML feed + real Webflow writes
RELPER_FEED_URL=mock:// npm start

# Test with real RELPER feed + dry run
DRY_RUN=true npm start

# Full production run
npm start
```

On Windows PowerShell, set env vars separately or use a `.env` file with `dotenv`.

**Always do a dry run first** when connecting to the real RELPER feed for the first time. Check the logs, confirm the field mappings look right, then run without DRY_RUN.

---

## Multi-locale sync (sr / en / ru)

The sync writes to all three Webflow CMS locales on every create, update, publish, and unpublish operation by passing `cmsLocaleId` / `cmsLocaleIds` to the Webflow API.

**Requirements:**

- `WEBFLOW_SITE_ID` must be set — locale IDs are fetched from `GET /v2/sites/{siteId}` at the start of each run (requires `sites:read` scope on your API token)
- Alternatively, set `WEBFLOW_CMS_LOCALE_SR`, `WEBFLOW_CMS_LOCALE_EN`, and `WEBFLOW_CMS_LOCALE_RU` in `.env` (run `node scripts/fetch-locale-ids.mjs` once with a token that has `sites:read` to print these values)
- Webflow Localization must be enabled with Serbian (primary), English, and Russian
- For items that existed **before** localization was added, EN/RU variants must be added manually in the Webflow CMS panel (the API cannot add locales to existing items)

**RELPER translations:** The parser looks for optional `property_name_en`, `property_description_en`, `property_name_ru`, and `property_description_ru` XML fields. When those are missing, Azure AI Translator fills EN/RU `name` and `description` from Serbian source text. Translations are cached in `translate-cache.json` and only re-fetched when Serbian name or description changes.

**Azure Translator env vars:**

| Variable | Required | Description |
|---|---|---|
| `AZURE_TRANSLATOR_KEY` | Yes (for translation) | API key from Azure Portal → Keys and Endpoint |
| `AZURE_TRANSLATOR_REGION` | Yes | Resource region, e.g. `northeurope` |
| `TRANSLATE_ENABLED` | No | `true` (default when key set) or `false` to disable and use Serbian fallback |

Test translation: `node scripts/test-translator.mjs`

---

## Webflow CMS field slugs

The field slugs in `src/webflow.js` → `buildFieldData()` must match your Webflow CMS collection exactly.

To verify: Webflow Designer → CMS → Nekretnine → each field → Settings → the slug shown there.

Default mapping assumed:

| CMS Field Name | Expected Slug |
|---|---|
| Relper ID | `relper-id` |
| Naziv | `naziv` |
| Tip | `tip` |
| Transakcija | `transakcija` |
| Cena | `cena` |
| Kvadratura | `kvadratura` |
| Broj soba | `broj-soba` |
| Sprat | `sprat` |
| Lokacija | `lokacija` |
| Adresa | `adresa` |
| Lat | `lat` |
| Lng | `lng` |
| Opis SR | `opis-sr` |
| Namena lokala | `namena-lokala` |
| Featured | `featured` |
| Lift | `lift` |
| Parking | `parking` |
| Terasa | `terasa` |
| Podrum | `podrum` |
| Novogradnja | `novogradnja` |
| Eksluzivno | `eksluzivno` |
| Slike | `slike` |

---

## When you get the real RELPER XML feed

1. Fetch one page of raw XML manually (Postman or curl)
2. Compare field names to `mock-feed.xml`
3. Update field mappings in `src/parser.js` → `parseProperty()` if they differ
4. Set `RELPER_FEED_URL` in `.env`
5. Run `DRY_RUN=true npm start` — verify logs
6. Run `npm start` — first real sync

---

## Deploying with GitHub Actions

### 1. Create a private GitHub repo

Create an empty private repo (e.g. `attico-sync`) on GitHub.

### 2. Push this project

From the project root:

```powershell
git init
git add .
git status
git commit -m "Add RELPER to Webflow sync with GitHub Actions"
git branch -M main
git remote add origin https://github.com/YOUR_USERNAME/attico-sync.git
git push -u origin main
```

Before committing, run `git status` and confirm `.env`, `webflow/`, and `node_modules/` are **not** listed.

### 3. Add repository secrets

GitHub repo → **Settings** → **Secrets and variables** → **Actions** → **New repository secret**

| Secret | Value |
|---|---|
| `RELPER_FEED_URL` | Your RELPER feed URL |
| `WEBFLOW_API_TOKEN` | Webflow API token |
| `WEBFLOW_COLLECTION_ID` | Nekretnine collection ID |
| `WEBFLOW_SITE_ID` | Site ID |
| `MAPBOX_TOKEN` | Mapbox token |
| `DRY_RUN` | `true` for first test, then `false` |
| `WEBFLOW_CMS_LOCALE_SR` | Optional — sr `cmsLocaleId` if token lacks `sites:read` |
| `WEBFLOW_CMS_LOCALE_EN` | Optional — en `cmsLocaleId` if token lacks `sites:read` |
| `WEBFLOW_CMS_LOCALE_RU` | Optional — ru `cmsLocaleId` if token lacks `sites:read` |

### 4. Run and verify

1. Go to **Actions** → **RELPER Webflow Sync** → **Run workflow** (manual trigger)
2. Check logs for `[sync] DRY RUN: YES` and expected create/update counts
3. Set secret `DRY_RUN` to `false`
4. Run workflow again and confirm Webflow CMS updates
5. Scheduled runs fire every 30 minutes (UTC)

### Free tier

Private repos include 2,000 GitHub Actions minutes/month on the free plan. This sync (~1 min × 48 runs/day) fits comfortably.

---

## Property type and transaction labels

Webflow Option fields can't have translated option names, so the sync also fills two plain text fields per locale: `tip-prikaz` and `transakcija-prikaz` (translations are in `src/labels.js`). Show these on the site. Keep the listing filter on the Option fields, which stay Serbian in every locale.

## Price, heating and city

- `cena-prikaz` has the price text in every locale: `220.000 €` / `€220,000` / `220 000 €`, with `/mes.`, `/month` or `/мес.` for rentals and `/m²` for land priced per m². Show this field on the site. Keep the filter and the schema on the number in `price`.
- `heating` is translated per locale (`src/labels.js`). A RELPER type without a translation is shown as it is, and the log lists it.
- `grad` is the city from RELPER, used for `addressLocality` in the schema.

A dry run reports any field the sync writes that is missing from the CMS collection.

---

## Land priced per m²

When land for sale (`Plac`, `Građevinsko zemljište`) has a price under 1,000 € in RELPER, that price is per m². The sync writes the total (price × surface) to `price`, which the filter and the schema use, and the site shows the price per m² (see above).

## Rooms

RELPER sends half rooms (`0.5`, `1.5`, `2.5`…). The CMS field `Room` must have the format **Any format**. With **Integer** Webflow rounds them up and the room filter breaks.

Studios are often entered in RELPER with 1 room. A flat with 1 room and "garsonjera" in its Serbian title is sent as `0.5`.

---

## Photos (WebP)

RELPER photos are converted to WebP (`src/images.js`), uploaded to the site's Webflow assets, and the CMS imports them from there.

- The API token needs the `assets:write` scope. Without it listings still sync with the original photos, but the run ends with an error.
- Photos are tracked separately from other listing data. A price or text change does not re-send them, so photos converted inside Webflow stay as they are.
- If RELPER changes a photo's URL but not the photo itself, nothing is re-sent.
- If one photo can't be converted, the original is used and the conversion is retried on the next run.
- The first run after this change leaves photos of unchanged listings alone. Convert those once in Webflow (CMS → More options → Compress assets → WebP).
- Optional: set the repository variable `WEBFLOW_ASSET_FOLDER_ID` to keep the uploads in one asset folder.

## Daily site publish (off by default)

Webflow refreshes the sitemap only on a full-site publish. When enabled, the first successful sync of the day (Serbian time) publishes the whole site.

**This publishes everything pending in the Designer, including unapproved pages.**

Repository → **Settings** → **Secrets and variables** → **Actions** → **Variables**:

| Variable | Value |
|---|---|
| `DAILY_SITE_PUBLISH` | `true` to enable; anything else, or no variable, keeps it off |
| `SITE_PUBLISH_DOMAINS` | Comma-separated domains, e.g. `www.example.com,webflow.io`. Default: `webflow.io` only |

The API token needs the `sites:write` scope (and `sites:read` for custom domains).

---

## Tests

```bash
npm test
```

Runs the whole sync against a fake RELPER and a fake Webflow on localhost. No real service is contacted.

---

## Geocode cache

`geocode-cache.json` is created automatically and maps address strings → `{ lat, lng }`.

- **Locally:** persists in the project root between runs (gitignored)
- **GitHub Actions:** persisted between runs via Actions cache (not committed to git)

## Translation cache

`translate-cache.json` stores Azure-translated EN/RU name and description per property. Translations are only re-fetched when Serbian source text changes. `pushedHash` tracks whether translated content has been written to Webflow (enables auto-backfill on first run).

- **Locally:** gitignored, persists between runs
- **GitHub Actions:** persisted via Actions cache (same pattern as geocode cache)

---

## Error handling

- If the XML feed is unreachable, empty, cut off, or has no valid listings → the run stops with an error and changes nothing
- If the feed has more than 10% fewer listings than last time → same; run the workflow with `force_removals` if the drop is real
- A listing is archived only after it is missing from two feeds in a row
- If a single property fails → logs error, continues with the rest
- If Webflow rate limits → waits for `retry-after` header duration, then retries once
- Unpublish (not delete) for properties removed from the feed — client can restore manually in Webflow
- Fatal errors exit with code 1 so GitHub Actions marks the run as failed

---

## Adjusting sync interval

Edit `.github/workflows/sync.yml` → `schedule.cron`. Standard cron syntax (UTC).

```
*/30 * * * *   every 30 minutes
0 * * * *      top of every hour
0 */2 * * *    every 2 hours
```
