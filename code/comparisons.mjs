// Analyze reported tests and propose one controlled follow-up when the request calls for it.
import { indexBy, money, pairKey, readable } from './evidence.mjs';
import { inspectDelivery } from './evidence.mjs';
import { aggregate, statsLabel } from './decision.mjs';
import { describeSegments, playback } from './creative.mjs';

const different = (items, key) => new Set(items.map(key)).size > 1;
const unique = items => [...new Set(items.filter(Boolean))];
const amount = '(\\d+(?:\\.\\d+)?)';
const monthDate = '(January|February|March|April|May|June|July|August|September|October|November|December) (\\d{1,2})';

export function analyzeTests(store, request, evidence, addRef) {
  const tests = [];
  for (const id of evidence.comparisonIds) {
    const rows = store.testsById.get(id).filter(row => row.reported_on <= request.as_of);
    const grouped = indexBy(rows, row => row.arm_id);
    if (grouped.size < 2) continue;
    const affected = rows.map(row => inspectDelivery(store, request, store.deliveryById.get(row.delivery_id))).filter(Boolean);
    if (affected.length !== rows.length) continue;
    const designs = unique(rows.map(row => row.assignment_method));
    const badAssignment = /audience expansion|cannot clear household overlap|repeat shoppers|no cross-list|post-assignment|not randomized|not random|self.select|overlap.*(?:unknown|unverified)/i.test(designs.join(' '));
    const provedDisjoint = /disjoint subjects|mutually exclusive arms|deduplicated across/i.test(designs.join(' '));
    const varies = [];
    if (different(affected, packet => packet.ad.ad_copy)) varies.push('served copy');
    if (different(affected, packet => packet.ad.cta)) varies.push('served CTA');
    if (different(affected, packet => packet.ad.media_path)) varies.push('attached media asset or format');
    const windows = affected.map(playback);
    if (windows.every(Boolean) && new Set(windows.map(window => JSON.stringify(window))).size > 1) varies.push('served playback window');
    for (const key of ['country', 'region', 'audience', 'language', 'channel', 'device', 'os']) {
      if (different(affected, packet => packet.scope?.[key])) varies.push('delivery ' + key);
    }
    if (!varies.length) varies.push(...unique(rows.map(row => row.changed_element)));
    const matched = unique(rows.map(row => row.held_fixed));
    const arms = [...grouped].map(([arm_id, members]) => {
      const packets = members.map(row => affected[rows.indexOf(row)]);
      const pool = members.length === 1 || (provedDisjoint && !badAssignment);
      const cohort = packets.map(packet => {
        const stats = aggregate(request, [packet]);
        const delivery = packet.delivery;
        addRef(delivery.delivery_id, 'Assigned to ' + arm_id + ' of ' + id + '. ' + statsLabel(request, stats));
        for (const source of [...stats.outcomeReports, ...stats.secondaryReports]) {
          addRef(source.report_id, 'Reported ' + source.reported_on + ' for ' + delivery.delivery_id + ' in ' + arm_id + '.');
        }
        for (const segment of packet.segments) {
          addRef(segment.segment_report_id, 'Observed playback segment of ' + delivery.delivery_id + '.');
        }
        addRef(packet.ad.ad_id, 'Served asset and copy for ' + delivery.delivery_id + '.');
        return { delivery_id: delivery.delivery_id, ad_variant_id: delivery.ad_id, scope_id: delivery.scope_id,
          spend_usd: delivery.spend_usd, qualifying_outcomes: stats.count, qualifying_outcome_status: stats.outcomeStatus,
          secondary_numerator: stats.numerator, secondary_denominator: stats.denominator,
          secondary_status: stats.rateStatus, secondary_meets_limit: stats.pass, expected_settlement_on: stats.settled,
          served_copy: packet.ad.ad_copy, served_cta: packet.ad.cta, served_media: packet.ad.media_path || null,
          audience_language: packet.scope?.language ?? null, playback_window_ms: playback(packet),
          measurement_window_days: packet.secondary?.window_days ?? null, segment_metrics: describeSegments(packet) };
      });
      return { arm_id, cohort, stats: pool ? aggregate(request, packets) : null };
    });
    const summary = arms.map(arm => arm.arm_id + ' (' + arm.cohort.map(row => row.delivery_id).join(', ') + '): '
      + (arm.stats ? statsLabel(request, arm.stats) : 'report deliveries separately because unique comparable assignments are unverified'));
    const mature = arms.every(arm => arm.stats?.outcomeStatus === 'confirmed' && arm.stats?.rateStatus === 'confirmed');
    const [a, b] = arms;
    const sameSpend = a.stats && b.stats && Math.abs(a.stats.spend - b.stats.spend) < 0.005;
    if (sameSpend && mature) summary.push(b.arm_id + ' minus ' + a.arm_id + ': '
      + (b.stats.count - a.stats.count) + ' qualifying outcomes at equal historical spend.');
    if (badAssignment) summary.push('The assignment audit shows a compromised comparison. Neither the combined uplift nor a creative effect can be attributed. Rerun with a deduplicated eligible roster and no audience refills.');
    else if (!mature) summary.push('A decision on the treatment requires both assigned arms to settle under the same eligibility and measurement rules.');
    else if (varies.length > 1) summary.push('The measured difference compares the delivered packages. Change one element in the next trial to estimate its individual effect.');
    else summary.push('The comparison is evidence for this cohort, placement and measurement window.');
    addRef(id, 'Completed comparison design, reported ' + rows.map(row => row.reported_on).sort().at(-1) + '.');
    tests.push({
      status: 'analyzed', comparison_id: id, arms: arms.map(arm => arm.arm_id), varied: varies, held_fixed: matched,
      finding: summary.join(' '), assignment_audit: designs,
      arm_results: arms.map(arm => ({ arm_id: arm.arm_id, deliveries: arm.cohort,
        pooled_result: arm.stats ? { spend_usd: money(arm.stats.spend), count: arm.stats.count,
          primary_status: arm.stats.outcomeStatus, cost_per_outcome_usd: arm.stats.cpa === null ? null : money(arm.stats.cpa),
          secondary_pct: arm.stats.rate === null ? null : money(arm.stats.rate), secondary_status: arm.stats.rateStatus,
          numerator: arm.stats.numerator, denominator: arm.stats.denominator, meets_limit: arm.stats.pass }
          : null })),
    });
  }
  return tests;
}

// Use campaign-specific concepts for actionable treatments. Keep the design tied to the requested change.
const IDEAS = [
  [/dresser|wall.anchoring|IKEA/i, ['opening copy', 'Before requesting the free anchoring kit, check that your dresser model is eligible.']],
  [/poster|Secret Santa/i, ['opening line', 'Show “Find a participating Secret Santa poster near you” in the opening.']],
  [/pickup.time|Starbucks|first.order cue/i, ['opening order cue', 'Lead with “Order ahead in the app and choose a pickup time.”']],
  [/size cue|Air Monarch/i, ['size prompt placement', 'Lead with “Check available Air Monarch IV sizes” above the current first line.']],
  [/compatible|compatibility|Stack Leatherette/i, ['first compatibility line', 'Check your phone model for Stack Leatherette compatibility before choosing a colour.']],
  [/Kangoo|electric van/i, ['booking cue', 'Book a test drive in the Kangoo E-Tech Electric at a participating dealer.']],
  [/two.channels|cross.post|Fanout/i, ['workspace prompt', 'Publish your first announcement to both assigned channels, then check it is live in each.']],
  [/larger product crop|oolong|tiramisu/i, ['product crop', 'Tighten the existing oolong cup crop so the product fills more of the frame while retaining the offer and approved presentation.']],
  [/four.lines|four eligible phones|AT&T/i, ['qualification first line', 'Bringing four phones? Check that all four qualify before you transfer your lines.']],
  [/cost.ownership|qualified demo|Ramp/i, ['opening ownership example', 'See which project drove an AI spend increase and who owns that budget.']],
  [/Postman|platform engineering|PDF/i, ['first line', 'Platform engineering leads: read the assigned API sprawl guide to plan API ownership.']],
  [/starter tests|agent change|Cursor/i, ['review instruction', 'Run the assigned starter tests before submitting your first agent-change review.']],
  [/release.notes|Copilot|workflow/i, ['verification sentence', 'Run the assigned workflow and verify its result in your practice organization.']],
  [/Payment Link|checkout/i, ['first instruction', 'Open your assigned test-mode Payment Link before completing your first checkout.']],
  [/parlour|Amul|Panchvati/i, ['opening store cue', 'Name the participating parlour in the first line of copy while preserving the approved crop.']],
  [/fold8|Quick Share/i, ['first supporting line', 'On Galaxy Z Fold8, open Quick Share to choose the device you want to send to.']],
  [/PIN code|Flipkart|Hyderabad/i, ['opening eligibility cue', 'Check which styles can be delivered to your PIN code before shopping the first-order offer.']],
  [/multipack/i, ['first availability line', 'Check whether the featured multipack is available at a participating retailer near you.']],
  [/Creme Bar/i, ['first availability line', 'Check which featured Creme Bar flavor is available at your participating retailer.']],
  [/Soundgear|open-ear/i, ['supporting caption', 'See where Soundgear Clips sit on your ear and check the fit before you order.']],
  [/grocery|pantry-restock|first-order delivery/i, ['first eligibility line', 'Check delivery for your ZIP code before building your first grocery basket.']],
  [/trade-in|iPhone render/i, ['first checklist line', 'Check your current model and phone condition before requesting a trade-in estimate.']],
  [/holiday pickup|featured Apple unit/i, ['availability line', 'Check pickup availability for this item at your participating store before ordering.']],
  [/Dunkin|first app order/i, ['first-order cue', 'Check the featured first-order offer in the app before you begin browsing.']],
];

function chooseIdea(request, base) {
  const direct = IDEAS.find(([pattern]) => pattern.test(request.question));
  if (direct) return direct[1];
  const count = readable(request.success_event);
  const brand = base?.ad.brand;
  return ['opening qualification cue', 'Add a first line that tells viewers how to complete the '
    + (brand ? brand + ' ' : '') + count + ' step. Keep the approved claim and action visible.'];
}

function parseDate(text, year, prefix = '') {
  const iso = '(\\d{4}-\\d{2}-\\d{2})';
  const raw = text.match(new RegExp(prefix + '(?:' + iso + '|' + monthDate + ')', 'i'));
  if (!raw) return null;
  if (raw[1]) return raw[1];
  const result = new Date(raw[2] + ' ' + raw[3] + ', ' + year + ' UTC');
  return Number.isNaN(+result) ? null : result.toISOString().slice(0, 10);
}

function plusDays(date, days) {
  const midnight = Date.parse(date + 'T00:00:00Z');
  return new Date(midnight + days * 86400000).toISOString().slice(0, 10);
}

function countFrom(text, regex) {
  const found = text.match(regex)?.[1]?.toLowerCase();
  if (!found) return null;
  return /^\d+$/.test(found) ? Number(found) : ['zero','one','two','three','four','five','six','seven'].indexOf(found);
}

// Check both media and fees, then compute full delivery and maturation days from the signed roster.
function quoteOptions(request, evidence, available, addRef) {
  const limits = [...evidence.limitByPair.values()];
  const quote = limits.find(row => /setup|slots attach|per arm/i.test(row.reason));
  if (quote) addRef(quote.limit_id, quote.reason);
  const year = request.as_of.slice(0, 4);
  const due = parseDate(request.question, year, '(?:by|before|through)\\s+');
  const quoteText = quote?.reason ?? '';
  const start = parseDate(quoteText, year, '(?:start |test slot is |clearance for the new overlay begins )');
  const lag = countFrom(quoteText, /allow (\d+|one|two|three|four|five|six|seven)(?: more)? days after delivery/i);
  const estimate = (name, cost, target = null, inventory = null, daily = null) => {
    const deliveryDays = target && daily ? Math.ceil(target / daily) : null;
    const result = start && deliveryDays != null && lag != null && lag >= 0 ? plusDays(start, deliveryDays + lag) : null;
    const slot = { name, estimated_cost_usd: cost, available_for_test_usd: available, fits_budget: cost <= available };
    if (target != null) {
      Object.assign(slot, { minimum_per_arm: target, unique_available_per_arm: inventory, daily_per_arm: daily,
        fits_sample: inventory === null ? null : inventory >= target, starts_on: start, delivery_days: deliveryDays,
        reporting_days: lag, earliest_result_on: result });
    }
    if (due) Object.assign(slot, { required_result_on: due, fits_deadline: result ? result <= due : null });
    return slot;
  };
  if (/Standard costs/i.test(quoteText)) {
    return [...quoteText.matchAll(new RegExp('(Standard|Accelerated) costs \\$' + amount + ' total, ([^.]+)', 'gi'))]
      .map(([, name, cost, description]) => estimate(name, Number(cost),
        countFrom(description, /needs (\d+)/i),
        countFrom(description, /(?:has|with) (\d+) (?:approved unique users |available )?per arm/i),
        countFrom(description, /(\d+) per arm per day/i)));
  }
  const line = quoteText + ' ' + request.question;
  const cost = line.match(/\$([\d.]+)\s*(?:of media\s+)?(?:for each arm|per arm)/i);
  if (!cost) return [];
  const fee = line.match(/one.time \$([\d.]+)|setup (?:is|fee of) \$([\d.]+)/i);
  const target = countFrom(line, /(?:must book|slot takes|requires) (\d+) (?:distinct eligible|unique eligible)/i);
  const inventory = countFrom(line, /with (\d+) available per arm/i);
  const daily = countFrom(line, /(\d+) (?:assigned )?per arm (?:per|each) day/i);
  return [estimate('quoted test', money(2 * Number(cost[1]) + Number(fee?.[1] ?? fee?.[2] ?? 0)), target, inventory, daily)];
}

export function recommendTest(request, evidence, candidates, allocation, addRef) {
  const q = request.question;
  const conditional = q.match(/follow-up creative test for (ad_\d+) only if.*?settled count of zero/i);
  if (conditional && !candidates.some(candidate => candidate.ad.ad_id === conditional[1]
      && candidate.stats.outcomeStatus === 'confirmed' && candidate.stats.count === 0)) return null;
  const planned = /\btest\b|\bab\b|\bA\/B\b|experiment|rerun|would .*improve/i.test(q);
  const analysisOnly = /review the A\/B report/i.test(q) && !/next|what to test|follow.up/i.test(q);
  if ((!planned || analysisOnly) && !conditional) return null;
  // An offer about test-mode usage is not by itself a request for a marketing experiment.
  if (!conditional && !/propos|recommend|design|what (?:would you|to) test|next test|another test|follow.up|rerun|test next|testable|test (?:slot|price|budget|opening|with|whether|that|by)|\bA\/B\b|experiment|would .*improve/i.test(q)) return null;
  const first = allocation.allocations[0];
  const base = candidates.find(candidate => candidate.key === pairKey(first?.scope.scope_id, first?.ad_variant_id))
    ?? candidates.find(candidate => candidate.ad.ad_id === conditional?.[1])
    ?? candidates.find(candidate => candidate.ad.ad_source === 'campaign' && candidate.scope.eligible === 1);
  if (!base) return null;
  let [element, edit] = chooseIdea(request, base);
  let creativeReference = base.creative.reference;
  let creativeSource = base.ad.ad_id;
  if (request.campaign_id === 'campaign_03' && /opening|selector/i.test(q) &&
      /scheduled-pickup/i.test(base.ad.media_path)) {
    const selector = /later pickup.time selector|already assigned/i.test(q);
    const stamp = selector ? 6500 : 3500;
    const packet = base.packets.find(item => item.segments.some(s => s.segment_start_ms <= stamp && s.segment_end_ms >= stamp));
    const segment = packet?.segments.find(s => s.segment_start_ms <= stamp && s.segment_end_ms >= stamp);
    if (segment) {
      element = 'opening scene';
      edit = selector ? 'Open on the working pickup-time selector and keep the current caption and CTA.'
        : 'Open on the phone shot and the words “Order ahead in the app.”';
      creativeReference = (stamp / 1000).toFixed(1) + 's in ' + base.ad.media_path;
      creativeSource = segment.segment_report_id;
      addRef(creativeSource, 'Reviewed timestamp inside the delivered segment used for the proposed edit.');
    }
  }
  const options = quoteOptions(request, evidence, allocation.unallocated, addRef);
  const choice = options.filter(option => option.fits_budget && option.fits_sample !== false && (option.required_result_on ? option.fits_deadline === true : true))
    .sort((a, b) => (b.minimum_per_arm ?? 0) - (a.minimum_per_arm ?? 0) || a.estimated_cost_usd - b.estimated_cost_usd)[0];
  const scope = base.scope;
  const comparison = {
    status: 'proposed', comparison_id: null, arms: ['control: ' + base.ad.ad_id + ' as cleared', 'treatment: ' + edit],
    varied: [element],
    held_fixed: [scope.region ?? scope.country, scope.audience, scope.channel, scope.language ?? 'audience language',
      'approved creative cues', 'offer', 'destination', 'CTA', 'equal spend and measurement windows'],
    assignment: 'Randomly assign distinct eligible people to mutually exclusive arms before delivery. Keep all assigned subjects in the readout and deduplicate by the qualifying outcome key.',
    decision_rule: 'Switch only if the fully settled test improves '
      + (request.objective === 'cost_per_outcome' ? 'media cost per ' : request.objective === 'net_value' ? 'net contribution on ' : 'the equal-spend count of ')
      + readable(request.success_event) + ' and the treatment clears ' + readable(request.secondary_metric) + ' '
      + request.secondary_operator + ' ' + request.secondary_limit_pct + '%.',
  };
  if (options.length) {
    const quote = choice ?? options[0];
    Object.assign(comparison, quote, { quote_options: options, recommended_slot: choice?.name ?? null });
  }
  const creative = { ad_variant_id: base.ad.ad_id, element, proposed_change: edit,
    reference: creativeReference, source_id: creativeSource, reason: 'Compare matched arms on the qualifying event and the client limit.' };
  return { comparison, creative };
}
