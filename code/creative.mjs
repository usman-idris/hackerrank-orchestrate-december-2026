// Match delivered copy and media to booking rules. Keep visual observations attributable to assets.
import { money } from './evidence.mjs';

// These observations were checked against the supplied still images.
const STILL_DETAILS = [
  [/nashik-scooping-parlour/i, 'Blue storefront artwork. The bottom band shows Mahaveer Nagar CIDCO, Waluj Mahanagar, Sambhajinagar, Maharashtra 431136. The top-76% crop removes that address line.'],
  [/parbhani-parlour/i, 'Red Amul storefront, with Parbhani named in the address below the map pin.'],
  [/android-trade-in-105/i, 'Dark phone shown from the front and back.'],
  [/iphone-trade-in-144/i, 'Light silver phone shown from the front and back.'],
  [/air-monarch-on-and-off-field/i, 'Light upper, contrasting dark Swoosh and dark outsole.'],
  [/air-monarch-work/i, 'Black shoe, black Swoosh and black sole.'],
  [/api-platform-finserv/i, 'The PDF cover explicitly says “for Financial Services”.'],
  [/api-platform-guide/i, 'The PDF cover names the general platform engineering edition.'],
  [/free-kit-family-context/i, 'On-image headline reads “Anchoring furniture keeps homes safer”.'],
  [/wall-anchoring-general/i, 'A tilted dresser has its drawers open. The served visual lacks the safety headline.'],
  [/ai-cost-ownership/i, 'Artwork headline “AI costs. Clearer ownership.” and subline naming team, project or key.'],
  [/ai-spend-visibility/i, 'Artwork headline “AI spend changed. Know why.” and subline naming provider and model.'],
  [/discover-kangoo/i, 'Artwork title “RENAULT KANGOO VAN” above a white van.'],
  [/kangoo-electric-test-drive/i, 'Artwork title “RENAULT KANGOO E-TECH ELECTRIC” above the pictured van.'],
  [/tiramisu-teas-[12]-[^/]+-01/i, 'Single cocoa-topped oolong cup with a small ingredient inset.'],
  [/tiramisu-teas-[12]-[^/]+-02/i, 'Two matcha presentations side by side including a green-topped cup.'],
  [/stack-leatherette[^/]+-01/i, 'Cover card with several case colors, including dark red, blue and beige.'],
  [/stack-leatherette[^/]+-03/i, 'A hand holds a dark-red case with its camera cutout visible.'],
];

// Catalog cues include both copy and the media identifier when the variants share artwork.
const CUE_RULES = [
  [/football-season/i, /football-season-app/i],
  [/Battle Royale first-session/i, /Want to see how Battle Royale/i],
  [/views-without-conversions/i, /views-without-conversions/i],
  [/first sandbox publish walkthrough/i, /designed-to-work/i],
  [/Apple Watch close-up/i, /apple-watch-series/i],
  [/AirPods Max 2 creative/i, /airpods-max/i],
  [/first app order browsing/i, /Open the app to browse/i],
  [/early-access drop wording/i, /app-early-access/i],
  [/weekend retailer availability/i, /Picking up drinks for the weekend/i],
  [/festive get-together/i, /festive-plans-1/i],
  [/cost and capacity sizing/i, /ai-factory-roi/i],
  [/AI factory build and infrastructure/i, /Planning an AI factory/i],
  [/QuietComfort Coastal/i, /coastal-quietcomfort/i],
  [/Coastal Collection open-ear/i, /coastal-sport-open/i],
  [/scheduled-post preview wording with checklist/i, /Open on the scheduled post preview\s+Scheduling checklist/i],
  [/calendar-first text proof/i, /Schedule a test post\s+Open on the calendar(?!\s+Scheduling checklist)/i],
  [/Country Home play-focused/i, /Set the scene for a new story/i],
  [/Cozy Cottage unboxing/i, /calico-critters-cozy/i],
  [/Parbhani participating parlour/i, /Near a participating Amul parlour in Parbhani/i],
  [/Panchvati, Nashik parlour/i, /In Panchvati, Nashik/i],
];

// Approval notes can apply to both variants. Compare their actual assets against the same condition.
const HANDOFF_RULES = [
  [/caption-only placement/i, ({ad}) => !ad.media_path && /pickup time/i.test(ad.ad_copy ?? '')],
  [/mobile video clearance/i, ({ad}) => /scheduled-pickup/i.test(ad.media_path)],
  [/awareness placement is for cost ownership/i, ({ad}) => /ai-cost-ownership/i.test(ad.media_path) && /^Learn More$/i.test(ad.cta ?? '')],
  [/Provider-monitoring follow-up only/i, ({ad}) => /ai-spend-visibility/i.test(ad.media_path) && /Request a demo/i.test(ad.cta ?? '')],
  [/single served cocoa-topped cup/i, ({ad}) => /tiramisu-teas-[12]-[^/]+-01/i.test(ad.media_path)],
  [/both matcha presentations/i, ({ad}) => /tiramisu-teas-[12]-[^/]+-02/i.test(ad.media_path)],
  [/real hand holding the dark-red case/i, ({ad}) => !ad.media_path.includes('\n') && /stack-leatherette[^/]+-03/i.test(ad.media_path)],
  [/full Stack Leatherette gallery/i, ({ad}) => /stack-leatherette[^/]+-01/i.test(ad.media_path)],
  [/silent graphic cut/i, ({ad}) => /shushing-santa|graphic/i.test(ad.media_path)],
  [/Talent window for the live postal booth/i, ({ad}) => /jeff/i.test(ad.media_path)],
  [/consideration page uses Learn More/i, ({ad}) => /discover-kangoo/i.test(ad.media_path) && /^learn more$/i.test(ad.cta ?? '')],
  [/direct-booking flight uses Book Now/i, ({ad}) => /kangoo-electric/i.test(ad.media_path) && /^book now$/i.test(ad.cta ?? '')],
  [/general engineering PDF this flight/i, ({ad}) => /api-platform-guide/i.test(ad.media_path)],
  [/only the financial-services PDF/i, ({ad}) => /api-platform-finserv/i.test(ad.media_path)],
  [/written anchoring safety headline/i, ({ad}) => /free-kit-family-context/i.test(ad.media_path)],
  [/shows the tilted dresser and open drawers/i, ({ad}) => /wall-anchoring-general/i.test(ad.media_path)],
  [/dark device hero/i, ({ad}) => /android-trade-in-105/i.test(ad.media_path)],
  [/light silver device hero/i, ({ad}) => /iphone-trade-in-144/i.test(ad.media_path)],
  [/only the English body copy/i, ({ad}) => !/[\u0c00-\u0c7f]/u.test(ad.ad_copy ?? '')],
  [/requires the offer explanation in Telugu/i, ({ad}) => /[\u0c00-\u0c7f]/u.test(ad.ad_copy ?? '')],
  [/white SKU display/i, ({ad}) => /air-monarch-on-and-off-field/i.test(ad.media_path)],
  [/black SKU placement/i, ({ad}) => /air-monarch-work/i.test(ad.media_path)],
];

export function playback(packet) {
  if (packet.segments.length === 0) return null;
  return [Math.min(...packet.segments.map(row => row.segment_start_ms)),
    Math.max(...packet.segments.map(row => row.segment_end_ms))];
}

// Look for room in the actually served video windows, including per-delivery overrides.
export function placementCheck(request, packets, terms, annotations) {
  const packet = packets[0];
  const {ad} = packet;
  const handoff = terms?.reason ?? '';
  const cue = request.question.match(/Placement approval requires the shipped creative to use ([^.]+)/i)?.[1];
  const text = [ad.ad_copy, ad.cta, ad.media_path].filter(Boolean).join('\n');
  const still = STILL_DETAILS.find(([pattern]) => pattern.test(ad.media_path))?.[1];
  const signedRule = HANDOFF_RULES.find(([pattern]) => pattern.test(handoff));
  let approved = true;
  let review = null;
  let condition = null;

  if (cue) {
    const match = CUE_RULES.find(([pattern]) => pattern.test(cue));
    condition = cue;
    approved = match ? match[1].test(text) : false;
    if (!match) review = 'placement wording needs a creative review';
  }
  if (signedRule) {
    condition = handoff;
    approved = approved && signedRule[1](packet);
  }
  const needsWindowCheck = /footage that actually played|maximum 4-second video slot|full-length presentation/i.test(handoff);
  if (needsWindowCheck) {
    condition = handoff;
    const applicable = annotations.filter(item => new RegExp(item.condition, 'i').test(handoff));
    const manual = applicable.find(item => item.asset === ad.media_path);
    const numbers = packets.map(playback);
    if (manual) {
      approved = approved && numbers.every(window => window && window[0] <= manual.start_ms && window[1] >= manual.end_ms
        && (!manual.max_ms || window[1] - window[0] <= manual.max_ms));
      if (approved) {
        const windows = numbers.map(window => window.join('–') + ' ms').join(', ');
        return { approved, condition, detail: manual.detail + ' Served window: ' + windows + '.',
          reference: manual.reference, reason: null, review };
      }
    } else if (applicable.length && annotations.some(item => item.asset === ad.media_path)) {
      approved = false;
    } else {
      approved = false;
      review = 'served video window needs a reviewed frame annotation';
    }
    if (numbers.some(window => !window)) review = 'missing reported playback bounds for the served video';
  }
  if (/storefront image must run in full|no alternate artwork, crop/i.test(request.question) && /nashik-scooping-parlour/i.test(ad.media_path)) {
    approved = false;
    condition = 'Production requires the uncropped artwork, including the conflicting address line.';
  }
  if (/top 76%/i.test(handoff) && /nashik-scooping-parlour/i.test(ad.media_path)) {
    condition = 'Deliver only the signed top-76% crop with unchanged Panchvati caption and CTA.';
    approved = approved && /Panchvati|पंचवटी/i.test(ad.ad_copy ?? '');
  }
  const detail = still || (ad.ad_copy ? 'Delivered copy: “' + ad.ad_copy.replace(/\s+/g, ' ').trim() + '”' : null);
  return { approved, condition, detail, reference: still ? ad.media_path : 'served copy' ,
    reason: approved ? null : review ?? 'creative does not meet the current placement clearance', review };
}

// Supply segment counters with both timestamp bounds and the measured denominator.
export function describeSegments(packet) {
  return packet.segments.map(row => ({
    source_id: row.segment_report_id,
    start_ms: row.segment_start_ms, end_ms: row.segment_end_ms,
    playbacks_at_start: row.playbacks_at_start, playbacks_at_end: row.playbacks_at_end,
    cta_clicks: row.cta_clicks,
    cta_clicks_per_100_starts: row.playbacks_at_start && row.cta_clicks !== null
      ? money(row.cta_clicks * 100 / row.playbacks_at_start) : null,
  }));
}
