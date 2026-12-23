/**
 * sitePublish.js
 * Optional full-site publish, once a day after a successful sync. Webflow
 * refreshes the sitemap only on a full publish.
 *
 * OFF unless DAILY_SITE_PUBLISH is exactly "true": a full publish also puts
 * live everything that is waiting in the Designer.
 */
import { fetchCustomDomains, publishSite } from './webflow.js';

const WEBFLOW_SUBDOMAIN = 'webflow.io';

/** Calendar day in Serbia, e.g. "2026-12-23". */
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Belgrade' }).format(new Date());

const normalizeDomain = (domain) =>
  domain.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');

export const publishSiteDaily = async (state, dryRun) => {
  if (process.env.DAILY_SITE_PUBLISH !== 'true') {
    console.log('[publish] Daily site publish is OFF');
    return;
  }

  const day = today();
  if (state.lastSitePublish === day) {
    console.log(`[publish] Site already published today (${day})`);
    return;
  }

  const wanted = (process.env.SITE_PUBLISH_DOMAINS || WEBFLOW_SUBDOMAIN)
    .split(',')
    .map(normalizeDomain)
    .filter(Boolean);
  const customNames = wanted.filter((domain) => domain !== WEBFLOW_SUBDOMAIN);

  let customDomains = [];
  if (customNames.length > 0) {
    const available = await fetchCustomDomains();
    customDomains = customNames.map((name) => {
      const match = available.find((domain) => normalizeDomain(domain.url) === name);
      if (!match) {
        throw new Error(
          `[publish] Domain "${name}" is not on this Webflow site (found: ${available.map((d) => d.url).join(', ') || 'none'})`
        );
      }
      return match.id;
    });
  }

  if (dryRun) {
    console.log(`[publish] DRY RUN — would publish the whole site to: ${wanted.join(', ')}`);
    return;
  }

  await publishSite({ customDomains, publishToWebflowSubdomain: wanted.includes(WEBFLOW_SUBDOMAIN) });
  state.lastSitePublish = day;
  console.log(`[publish] Whole site published to: ${wanted.join(', ')}`);
};
