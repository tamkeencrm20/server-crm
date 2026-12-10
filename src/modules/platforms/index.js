/**
 * Wiring for the two networks that share the generic router. Meta keeps its own
 * module because its webhook never carries answers — it always needs the Graph
 * pull, and its handshake uses hub.mode as well as hub.verify_token.
 */
import { AD_PLATFORM } from '../../config/constants.js';
import * as tiktokService from '../../services/tiktok.service.js';
import * as snapchatService from '../../services/snapchat.service.js';
import { createPlatformRouter } from './platform.routes.js';

/**
 * TikTok posts a Meta-shaped envelope: { object, entry: [...], time }, where
 * `object` is 1 for a lead and each entry holds the answers inline under
 * `changes`. A single batch may carry up to a thousand entries, and TikTok
 * promises at-least-once delivery, so duplicates are expected and left to the
 * unique lead-id index downstream.
 *
 * `data` / `events` / a bare array are tolerated too. They are not in the
 * current specification, but a webhook is the one interface we cannot redeploy
 * our way out of if TikTok changes its mind mid-campaign.
 */
function extractTikTokDeliveries(body) {
  const events = Array.isArray(body)
    ? body
    : body.entry ?? body.data ?? body.events ?? [body];

  // `object: 1` means lead. Anything else on this callback is another
  // subscription's event and is not ours to turn into a customer.
  if (!Array.isArray(body) && body.object !== undefined && Number(body.object) !== 1) return [];

  return events
    .filter((e) => e && typeof e === 'object')
    .filter((e) => !e.event || String(e.event).includes('lead'))
    .map((e) => {
      const lead = e.data ?? e.lead ?? e;
      return {
        leadId: String(lead.id ?? lead.lead_id ?? ''),
        inlineLead: lead,
        envelope: {
          pageId: lead.page_id,
          // Carried because Tamkeen runs a form per branch, so the form's
          // name is what routes the lead to Ajman or Dubai when a replayed
          // record no longer has it inline.
          pageName: lead.page_name,
          adId: lead.ad_id,
          advertiserId: lead.advertiser_id,
          libraryId: lead.library_id || undefined,
          leadSource: lead.lead_source,
          createTime: lead.create_time ?? lead.created_time,
        },
      };
    })
    .filter((d) => d.leadId || d.inlineLead);
}

/** Snapchat batches submissions under `leads` or `data`. */
function extractSnapchatDeliveries(body) {
  const items = Array.isArray(body) ? body : body.leads ?? body.data ?? [body];

  return items
    .filter((i) => i && typeof i === 'object')
    .map((i) => {
      const lead = i.lead ?? i.data ?? i;
      return {
        leadId: String(lead.id ?? lead.lead_id ?? ''),
        inlineLead: lead,
        envelope: {
          formId: lead.lead_form_id,
          adId: lead.ad_id,
          createdAt: lead.created_at,
        },
      };
    })
    .filter((d) => d.leadId || d.inlineLead);
}

export const tiktokRouter = createPlatformRouter({
  platform: AD_PLATFORM.TIKTOK,
  // TikTok's documented header. Not x-tt-signature, which is the organic API's.
  signatureHeader: 'x-open-signature',
  service: tiktokService,
  extractDeliveries: extractTikTokDeliveries,
});

export const snapchatRouter = createPlatformRouter({
  platform: AD_PLATFORM.SNAPCHAT,
  signatureHeader: 'x-snap-signature',
  service: snapchatService,
  extractDeliveries: extractSnapchatDeliveries,
});

export { extractTikTokDeliveries, extractSnapchatDeliveries };
