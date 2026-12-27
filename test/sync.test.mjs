/**
 * Runs the real index.js against a fake RELPER + Webflow on localhost.
 * Every test has its own server and working directory, so they run in parallel.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const INDEX = fileURLToPath(new URL('../index.js', import.meta.url));

const png = (seed) =>
  sharp({ create: { width: 60, height: 40, channels: 3, background: { r: seed % 256, g: 90, b: 200 } } })
    .png()
    .toBuffer();

const setup = async (t, ids = [1, 2]) => {
  const w = {
    listings: ids.map((id) => ({ id, price: 1000, photos: [`/photo/${id}-a.png`, `/photo/${id}-b.png`] })),
    photos: {}, // path → Buffer | null (404)
    feedBody: undefined,
    feedStatus: 200,
    hangFeed: false,
    assetStatus: 200,
    items: new Map(),
    live: new Set(),
    assets: new Map(),
    calls: [],
    downloads: 0,
    patches: [],
    creates: [],
    publishes: [],
    publishStatus: 202,
  };
  for (const id of ids) {
    w.photos[`/photo/${id}-a.png`] = await png(id * 2);
    w.photos[`/photo/${id}-b.png`] = await png(id * 2 + 1);
  }

  const feed = () =>
    `<listings>${w.listings
      .map(
        (l) => `<listing><property_id>${l.id}</property_id><purpose_id>${l.purpose ?? 2}</purpose_id><property_name>${l.name ?? `Stan ${l.id}`}</property_name><property_name_en>${l.nameEn ?? ''}</property_name_en>
<property_price>${l.price}</property_price><property_type>${l.type ?? 'Stan'}</property_type>
<property_surface>${l.surface ?? 50}</property_surface><structure>${l.structure ?? ''}</structure><property_city>${l.city ?? ''}</property_city><heating><heating_type>${l.heating ?? ''}</heating_type></heating><deleted>0</deleted>
<property_location_lat>45.25123</property_location_lat><property_location_lng>19.83123</property_location_lng>
<images>${l.photos.map((p) => `<image>${w.base}${p}</image>`).join('')}</images></listing>`
      )
      .join('')}</listings>`;

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const path = req.url.split('?')[0];
    const json = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };

    if (path === '/feed') {
      if (w.hangFeed) return;
      res.writeHead(w.feedStatus);
      return res.end(w.feedBody ?? feed());
    }
    if (path.startsWith('/photo/')) {
      w.downloads++;
      if (!w.photos[path]) return res.writeHead(404).end();
      return res.end(w.photos[path]);
    }
    if (path === '/s3') {
      const text = body.toString('latin1');
      const key = /name="key"\r\n\r\n([^\r]+)/.exec(text)[1];
      assert.ok(text.indexOf('name="file"') > text.indexOf('name="Policy"'), 'S3 needs the file field last');
      const start = text.indexOf('\r\n\r\n', text.indexOf('name="file"')) + 4;
      w.assets.set(key, body.subarray(start, text.lastIndexOf('\r\n--')));
      return res.writeHead(201).end();
    }
    if (path.startsWith('/cdn/')) return res.writeHead(w.assets.has(path.slice(5)) ? 200 : 403).end();

    w.calls.push(`${req.method} ${path}`);
    const data = body.length ? JSON.parse(body) : null;
    if (path === '/v2/sites/site/assets') {
      if (w.assetStatus !== 200) return json(w.assetStatus, { code: 'missing_scopes' });
      const key = `${data.fileHash}_${data.fileName}`;
      return json(200, {
        uploadUrl: `${w.base}/s3`,
        uploadDetails: { key, Policy: 'p', success_action_status: '201', 'content-type': 'image/webp' },
        hostedUrl: `${w.base}/cdn/${key}`,
      });
    }
    if (path === '/v2/token/introspect')
      return json(200, { authorization: { scope: 'cms:read,cms:write,sites:read,assets:write' } });
    if (path === '/v2/collections/col')
      return json(200, { fields: [{ slug: 'name' }, { slug: 'tip-prikaz' }, { slug: 'other' }] });
    if (path === '/v2/sites/site/custom_domains')
      return json(200, { customDomains: [{ id: 'dom1', url: 'www.example.test' }] });
    if (path === '/v2/sites/site/publish') {
      w.publishes.push(data);
      return json(w.publishStatus, {});
    }
    const items = '/v2/collections/col/items';
    if (req.method === 'GET' && path === items) return json(200, { items: [...w.items.values()] });
    if (req.method === 'GET' && path === `${items}/live`)
      return json(200, { items: [...w.live].map((id) => ({ id })) });
    if (path === `${items}/bulk`) {
      const id = `item-${data.fieldData['estate-id']}`;
      w.items.set(id, { id, isArchived: false, fieldData: { ...data.fieldData } });
      w.creates.push(data.fieldData);
      return json(202, { items: [{ id }] });
    }
    if (path === `${items}/publish`) {
      for (const i of data.items) w.live.add(i.id);
      return json(202, {});
    }
    if (req.method === 'PATCH' && path === items) {
      if (data.items.some((p) => p.fieldData.name.length > 256)) return json(400, { code: 'validation_error' });
      for (const p of data.items) {
        const item = w.items.get(p.id);
        Object.assign(item.fieldData, p.fieldData);
        item.isArchived = p.isArchived;
        w.patches.push(p);
      }
      return json(200, {});
    }
    if (req.method === 'DELETE' && path === `${items}/live`) {
      for (const i of data.items) w.live.delete(i.id);
      return res.writeHead(204).end();
    }
    if (req.method === 'PATCH') {
      w.items.get(path.split('/').pop()).isArchived = data.isArchived;
      return json(200, {});
    }
    json(500, { message: `unexpected ${req.method} ${path}` });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  w.base = `http://127.0.0.1:${server.address().port}`;
  const cwd = await mkdtemp(join(tmpdir(), 'attico-'));
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await rm(cwd, { recursive: true, force: true });
  });

  w.statePath = join(cwd, 'sync-state.json');
  w.state = async () => JSON.parse(await readFile(w.statePath, 'utf8'));
  w.writes = () => w.calls.filter((c) => !c.startsWith('GET'));
  w.run = async (env = {}) => {
    w.calls = [];
    w.patches = [];
    w.creates = [];
    w.downloads = 0;
    const child = spawn(process.execPath, [INDEX], {
      cwd,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        RELPER_FEED_URL: `${w.base}/feed`,
        WEBFLOW_API_BASE: `${w.base}/v2`,
        WEBFLOW_REQUEST_DELAY_MS: '1',
        WEBFLOW_API_TOKEN: 'test',
        WEBFLOW_SITE_ID: 'site',
        WEBFLOW_COLLECTION_ID: 'col',
        WEBFLOW_CMS_LOCALE_SR: 'sr',
        WEBFLOW_CMS_LOCALE_EN: 'en',
        WEBFLOW_CMS_LOCALE_RU: 'ru',
        ...env,
      },
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const code = await new Promise((r) => child.on('close', r));
    return { code, out };
  };
  return w;
};

const ok = (r) => assert.equal(r.code, 0, r.out);
const isWebp = (url) => /\/cdn\/.+\.webp$/.test(url);

test('sync', { concurrency: 6 }, async (t) => {
  const it = (name, fn) => t.test(name, fn);
  await Promise.all([
    it('new listings get real WebP photos, unchanged ones are skipped', async (t) => {
      const w = await setup(t);
      ok(await w.run());
      assert.equal(w.creates.length, 2);
      for (const f of w.creates) {
        assert.equal(f.images.length, 2);
        assert.ok(f.images.every((i) => isWebp(i.url)));
        assert.equal(f['first-image'].url, f.images[0].url);
      }
      assert.equal(w.assets.size, 4);
      for (const [key, file] of w.assets) {
        assert.equal((await sharp(file).metadata()).format, 'webp');
        assert.ok(key.startsWith(crypto.createHash('md5').update(file).digest('hex')));
      }
      ok(await w.run());
      assert.deepEqual(w.writes(), []);
      assert.equal(w.downloads, 0);
    }),

    it('price change does not send photos', async (t) => {
      const w = await setup(t);
      ok(await w.run());
      w.listings[0].price = 2000;
      ok(await w.run());
      assert.equal(w.patches.length, 3);
      for (const p of w.patches) {
        assert.equal(p.fieldData.price, 2000);
        assert.ok(!('images' in p.fieldData) && !('first-image' in p.fieldData));
      }
      assert.equal(w.downloads, 0);
    }),

    it('added photo: only that one is converted, order is kept', async (t) => {
      const w = await setup(t);
      ok(await w.run());
      const before = w.items.get('item-1').fieldData.images.map((i) => i.url);
      w.photos['/photo/new.png'] = await png(200);
      w.listings[0].photos.unshift('/photo/new.png');
      ok(await w.run());
      assert.equal(w.downloads, 1);
      const after = w.items.get('item-1').fieldData.images.map((i) => i.url);
      assert.deepEqual(after.slice(1), before);
      assert.ok(isWebp(after[0]));
    }),

    it('same photos under new URLs are not sent again', async (t) => {
      const w = await setup(t);
      ok(await w.run());
      w.photos['/photo/renamed.png'] = w.photos['/photo/1-a.png'];
      w.listings[0].photos[0] = '/photo/renamed.png';
      ok(await w.run());
      assert.deepEqual(w.writes(), []);
    }),

    it('type and transaction labels are translated, option values stay Serbian', async (t) => {
      const w = await setup(t, [1]);
      ok(await w.run());
      const byLocale = Object.fromEntries([['sr', w.creates[0]], ...w.patches.map((p) => [p.cmsLocaleId, p.fieldData])]);
      const labels = { sr: ['Stan', 'Prodaja'], en: ['Apartment', 'Sale'], ru: ['Квартира', 'Продажа'] };
      for (const [locale, [type, transaction]] of Object.entries(labels)) {
        const f = byLocale[locale];
        assert.equal(f['tip-prikaz'], type);
        assert.equal(f['transakcija-prikaz'], transaction);
        assert.equal(f['property-type-3'], 'Stan');
        assert.equal(f.transakcija, 'Prodaja');
      }
    }),

    it('a translated title over 256 characters is shortened at a word', async (t) => {
      const w = await setup(t, [1, 2]);
      w.listings[0].nameEn = 'Three-room apartment '.repeat(13).trim(); // 272
      w.listings[1].nameEn = 'x'.repeat(256);
      ok(await w.run());
      const name = (id) => w.patches.find((p) => p.id === id && p.cmsLocaleId === 'en').fieldData.name;
      assert.equal(name('item-1'), `${'Three-room apartment '.repeat(12).trim()}…`);
      assert.equal(name('item-2'), 'x'.repeat(256));
    }),

    it('half rooms are sent as decimals', async (t) => {
      const w = await setup(t, [1, 2]);
      w.listings[0].structure = '0.5';
      w.listings[1].structure = '2.5';
      ok(await w.run());
      assert.deepEqual(w.creates.map((f) => f.room), [0.5, 2.5]);
    }),

    it('studios entered with 1 room are sent as 0.5', async (t) => {
      const w = await setup(t, [1, 2, 3, 4]);
      Object.assign(w.listings[0], { name: 'Izdavanje nameštene garsonjere', structure: '1' });
      Object.assign(w.listings[1], { name: 'Jednosoban stan', structure: '1' });
      Object.assign(w.listings[2], { name: 'Trosoban stan i garsonjera', structure: '3' });
      Object.assign(w.listings[3], { name: 'Kuća sa garsonjerom', type: 'Kuća', structure: '1' });
      ok(await w.run());
      assert.deepEqual(w.creates.map((f) => f.room), [0.5, 1, 3, 1]);
    }),

    it('land priced per m² gets the total price and a display text', async (t) => {
      const w = await setup(t, [1, 2, 3, 4]);
      Object.assign(w.listings[0], { type: 'Građevinsko zemljište', price: 140, surface: 12009 });
      Object.assign(w.listings[1], { type: 'Građevinsko zemljište', price: 250000, surface: 452 });
      Object.assign(w.listings[2], { type: 'Stan', price: 350, surface: 40 });
      Object.assign(w.listings[3], { type: 'Nepoznat tip', price: 350, surface: 40 });
      ok(await w.run());
      assert.deepEqual(
        w.creates.map((f) => [f.price, f['cena-prikaz']]),
        [[1681260, '140\u00a0€/m²'], [250000, '250.000\u00a0€'], [350, '350\u00a0€'], [350, '350\u00a0€']]
      );

      // Price corrected in RELPER to the total → the text is the total
      w.listings[0].price = 1681260;
      ok(await w.run());
      assert.equal(w.patches.length, 3);
      const texts = w.patches.map((p) => p.fieldData['cena-prikaz']);
      assert.ok(w.patches.every((p) => p.fieldData.price === 1681260));
      assert.deepEqual(texts, ['1.681.260\u00a0€', '€1,681,260', '1\u00a0681\u00a0260\u00a0€']);
    }),

    it('price text, heating and city per locale', async (t) => {
      const w = await setup(t, [1, 2, 3, 4]);
      Object.assign(w.listings[0], { price: 220000, city: 'Novi Sad', heating: 'Centralno' });
      Object.assign(w.listings[1], { price: 300, purpose: 1, city: 'Beograd', heating: 'Gas,EG' });
      Object.assign(w.listings[2], { type: 'Plac', price: 62.5, surface: 800 });
      Object.assign(w.listings[3], { price: '', heating: 'Podno,Novo grejanje' });
      const run = await w.run();
      ok(run);
      const byLocale = (n) => {
        const f = { sr: w.creates[n], en: null, ru: null };
        for (const p of w.patches) if (p.id === `item-${n + 1}`) f[p.cmsLocaleId] = p.fieldData;
        return Object.values(f).map((x) => [x['cena-prikaz'], x.heating, x.grad]);
      };
      assert.deepEqual(byLocale(0), [
        ['220.000\u00a0€', 'Centralno', 'Novi Sad'],
        ['€220,000', 'District heating', 'Novi Sad'],
        ['220\u00a0000\u00a0€', 'Центральное', 'Novi Sad'],
      ]);
      assert.deepEqual(byLocale(1), [
        ['300\u00a0€/mes.', 'Gas, Etažno', 'Beograd'],
        ['€300/month', 'Gas, Individual (apartment boiler)', 'Beograd'],
        ['300\u00a0€/мес.', 'Газовое, Индивидуальное', 'Beograd'],
      ]);
      assert.deepEqual(byLocale(2), [
        ['62,5\u00a0€/m²', null, null],
        ['€62.5/m²', null, null],
        ['62,5\u00a0€/м²', null, null],
      ]);
      assert.deepEqual(byLocale(3)[1], [null, 'Underfloor, Novo grejanje', null]);
      assert.match(run.out, /without a translation.*Novo grejanje/);
    }),

    it('new fields reach existing listings once, without photos', async (t) => {
      const w = await setup(t);
      ok(await w.run());
      // State as left by the version before a field was added: other data hash
      const state = await w.state();
      for (const item of Object.values(state.items)) item.data = 'before';
      await writeFile(w.statePath, JSON.stringify(state));
      ok(await w.run());
      assert.equal(w.patches.length, 6);
      assert.ok(w.patches.every((p) => p.fieldData['tip-prikaz'] && !('images' in p.fieldData)));
      assert.equal(w.downloads, 0);
      ok(await w.run());
      assert.deepEqual(w.writes(), []);
    }),

    it('broken photo falls back to the original, then is fixed on a later run', async (t) => {
      const w = await setup(t, [1]);
      const good = w.photos['/photo/1-b.png'];
      w.photos['/photo/1-b.png'] = Buffer.from('not an image');
      ok(await w.run());
      assert.ok(isWebp(w.creates[0].images[0].url));
      assert.equal(w.creates[0].images[1].url, `${w.base}/photo/1-b.png`);
      ok(await w.run());
      assert.deepEqual(w.writes(), []);
      w.photos['/photo/1-b.png'] = good;
      ok(await w.run());
      assert.ok(w.items.get('item-1').fieldData.images.every((i) => isWebp(i.url)));
    }),

    it('token without assets:write: listing still syncs, run reports an error', async (t) => {
      const w = await setup(t);
      w.assetStatus = 403;
      const r = await w.run();
      assert.equal(r.code, 1);
      assert.match(r.out, /assets:write/);
      assert.equal(w.creates.length, 2);
      assert.equal(w.creates[0].images.length, 2);
    }),

    it('bad feeds stop with an error and change nothing', async (t) => {
      const w = await setup(t);
      ok(await w.run());
      const bad = {
        empty: { feedBody: '' },
        emptyRoot: { feedBody: '<listings></listings>' },
        noValid: { feedBody: '<listings><listing><x>1</x></listing></listings>' },
        cutOff: { feedBody: '<listings><listing><property_id>1</property_id>' },
        html: { feedBody: '<html><body>Maintenance</body></html>' },
        error500: { feedStatus: 500 },
        noAnswer: { hangFeed: true },
      };
      for (const [name, change] of Object.entries(bad)) {
        Object.assign(w, { feedBody: undefined, feedStatus: 200, hangFeed: false }, change);
        const r = await w.run({ RELPER_TIMEOUT_MS: '500' });
        assert.equal(r.code, 1, `${name}: ${r.out}`);
        assert.deepEqual(w.writes(), [], name);
        assert.equal(w.live.size, 2, name);
      }
    }),

    it('feed that shrank a lot stops the run; force_removals overrides', async (t) => {
      const w = await setup(t, [1, 2, 3, 4, 5]);
      ok(await w.run());
      w.listings.splice(3);
      w.listings[0].price = 7;
      for (let i = 0; i < 3; i++) {
        const r = await w.run();
        assert.equal(r.code, 1);
        assert.deepEqual(w.writes(), []);
      }
      ok(await w.run({ FORCE_REMOVALS: 'true' }));
      assert.equal(w.live.size, 3);
    }),

    it('single missing listing is archived only on the second run in a row', async (t) => {
      const w = await setup(t, Array.from({ length: 12 }, (_, i) => i + 1));
      ok(await w.run());
      const [gone] = w.listings.splice(0, 1);
      ok(await w.run());
      assert.equal(w.live.size, 12);
      w.listings.unshift(gone); // back again → the counter restarts
      ok(await w.run());
      w.listings.shift();
      ok(await w.run());
      assert.equal(w.live.size, 12);
      ok(await w.run());
      assert.equal(w.live.size, 11);
      assert.equal(w.items.get('item-1').isArchived, true);
      // Restored listing keeps its photos
      w.listings.unshift(gone);
      ok(await w.run());
      assert.ok(w.live.has('item-1'));
      assert.ok(w.patches.every((p) => !('images' in p.fieldData)));
    }),

    it('daily publish: off by default, once a day when on', async (t) => {
      const w = await setup(t, [1]);
      ok(await w.run());
      ok(await w.run({ DAILY_SITE_PUBLISH: 'false' }));
      ok(await w.run({ DAILY_SITE_PUBLISH: '' }));
      assert.equal(w.publishes.length, 0);
      ok(await w.run({ DAILY_SITE_PUBLISH: 'true', DRY_RUN: 'true' }));
      assert.equal(w.publishes.length, 0);
      const on = { DAILY_SITE_PUBLISH: 'true', SITE_PUBLISH_DOMAINS: 'https://www.example.test/, webflow.io' };
      const typo = await w.run({ ...on, SITE_PUBLISH_DOMAINS: 'nope.test' });
      assert.equal(typo.code, 1);
      w.publishStatus = 403;
      assert.equal((await w.run(on)).code, 1);
      w.publishStatus = 202;
      w.publishes = [];
      ok(await w.run(on));
      ok(await w.run(on));
      assert.deepEqual(w.publishes, [{ customDomains: ['dom1'], publishToWebflowSubdomain: true }]);
      // Next day
      await writeFile(w.statePath, JSON.stringify({ ...(await w.state()), lastSitePublish: '2000-01-01' }));
      ok(await w.run({ DAILY_SITE_PUBLISH: 'true' }));
      assert.deepEqual(w.publishes[1], { customDomains: [], publishToWebflowSubdomain: true });
      // Never after a bad feed
      await writeFile(w.statePath, JSON.stringify({ ...(await w.state()), lastSitePublish: '2000-01-01' }));
      w.feedBody = '';
      assert.equal((await w.run(on)).code, 1);
      assert.equal(w.publishes.length, 2);
    }),

    it('dry run writes nothing', async (t) => {
      const w = await setup(t);
      const r = await w.run({ DRY_RUN: 'true' });
      ok(r);
      assert.match(r.out, /assets:write=yes, sites:write=NO/);
      assert.match(r.out, /MISSING: .*transakcija-prikaz.*not used by the sync: other/);
      assert.deepEqual(w.writes(), []);
      assert.equal(w.downloads, 0);
    }),
  ]);
});
