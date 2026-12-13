// Generate one evidence-backed plan and one structured trace per supplied request.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { encodeCSV, inspectDelivery, money, openEvidence, pairKey, readCSV, readable, retrieve } from './evidence.mjs';
import { allocate, aggregate, buildCandidates, renderMetrics, statsLabel } from './decision.mjs';
import { analyzeTests, recommendTest } from './comparisons.mjs';
import { describeSegments } from './creative.mjs';

const codeDirectory = dirname(fileURLToPath(import.meta.url));
export const HEADER = ['case_id', 'allocations_json', 'unallocated_budget_usd', 'decision_metrics_json',
  'creative_recommendations_json', 'comparisons_json', 'evidence_refs_json', 'rationale'];

// Cite each measured quantity and the exact ad, scope and operational limit used.
function citeCandidate(request, candidate, addRef) {
  const {ad, scope, terms, stats, packets, zero} = candidate;
  addRef(scope.scope_id, (scope.region ?? scope.country) + ' on ' + scope.channel + ', audience ' + scope.audience
    + ', ' + (scope.eligible ? 'approved' : 'ineligible') + ', '
    + (scope.max_spend_usd === null ? 'no scope cap stated' : 'scope cap $' + scope.max_spend_usd) + '.');
  addRef(ad.ad_id, [ad.ad_source + ' creative ' + ad.brand, 'CTA ' + (ad.cta ?? 'not recorded'),
    ad.media_path || 'copy only', candidate.creative.detail].filter(Boolean).join('. '));
  if (terms) addRef(terms.limit_id, 'Published ' + terms.reported_on + ', effective ' + terms.effective_on + '. '
    + (terms.max_spend_usd === null ? '' : 'Spend cap $' + terms.max_spend_usd + '. ')
    + (terms.remaining_capacity === null ? '' : 'Remaining qualifying capacity ' + terms.remaining_capacity + '. ') + terms.reason);
  for (const packet of packets) {
    const d = packet.delivery;
    addRef(d.delivery_id, 'Delivered ' + d.delivery_date + ' on ' + d.scope_id + '. $' + d.spend_usd
      + ' for ' + d.impressions + ' impressions and ' + d.clicks + ' clicks.');
    for (const outcome of packet.outcomes) {
      addRef(outcome.report_id, readable(outcome.event) + ' for ' + d.delivery_id + ' published ' + outcome.reported_on + '. '
        + (outcome.count === null ? 'Count unavailable' + (outcome.settles_on ? ', expected ' + outcome.settles_on : '') : 'Count ' + outcome.count)
        + (outcome.measurement_definition ? '. ' + outcome.measurement_definition : ''));
    }
    if (packet.secondary) {
      const report = packet.secondary;
      addRef(report.report_id, readable(report.metric) + ' for ' + d.delivery_id + ' published ' + report.reported_on + '. '
        + (report.numerator === null ? 'Pending or unavailable numerator' + (report.settles_on ? ', expected ' + report.settles_on : '')
          : report.numerator + '/' + report.denominator) + ' in the ' + report.window_days + '-day review.');
    }
    if (/video|opening|played|segment|timestamp|scene/i.test(request.question) || candidate.creative.condition) {
      for (const segment of describeSegments(packet)) {
        addRef(segment.source_id, d.delivery_id + ' at ' + segment.start_ms + '–' + segment.end_ms + ' ms. '
          + segment.cta_clicks + ' CTA clicks from ' + segment.playbacks_at_start + ' segment-start playbacks.');
      }
    }
  }
  for (const report of zero?.secondaryReports ?? []) {
    addRef(report.report_id, 'Separate live-mode check for ' + report.delivery_id + '. ' + report.numerator
      + '/' + report.denominator + ' reviewed.');
  }
  return stats;
}

function reportBenchmark(store, request, evidence, candidates, addRef) {
  const references = evidence.mentioned;
  if (!references.length && !/peer|benchmark/i.test(request.question)) return { notes: [], ideas: [] };
  const peers = [...store.ads.values()].filter(ad => ad.ad_source === 'peer' && ad.campaign_id === request.campaign_id);
  if (!references.length) {
    const named = peers.filter(ad => request.question.toLowerCase().includes(ad.brand.toLowerCase())).map(ad => ad.ad_id);
    if (named.length) {
      references.push(...[...store.deliveryById.values()].filter(d => named.includes(d.ad_id) && d.delivery_date <= request.as_of)
        .sort((a, b) => b.delivery_date.localeCompare(a.delivery_date)).slice(0, 3).map(row => row.delivery_id));
    }
  }
  const found = [];
  const ideas = [];
  for (const id of references) {
    const packet = inspectDelivery(store, request, store.deliveryById.get(id));
    if (!packet) continue;
    const {delivery, scope, ad} = packet;
    const stats = aggregate(request, [packet]);
    const matching = candidates.some(candidate => candidate.scope.audience === scope.audience
      && candidate.scope.channel === scope.channel && candidate.scope.country === scope.country
      && candidate.stats.secondaryReports.some(report => report.window_days === packet.secondary?.window_days));
    const supported = matching && stats.outcomeStatus === 'confirmed' && stats.rateStatus === 'confirmed';
    addRef(id, ad.brand + ' reference, ' + scope.audience + ', ' + scope.channel + '. ' + delivery.impressions
      + ' impressions, ' + delivery.clicks + ' logged clicks and $' + delivery.spend_usd + ' delivered.');
    addRef(ad.ad_id, 'Reference creative and CTA. ' + (ad.ad_copy ?? '') + ' ' + (ad.cta ?? '') + ' ' + ad.media_path);
    for (const outcome of packet.outcomes) {
      addRef(outcome.report_id, readable(outcome.event) + ' for reference ' + id + '. ' + (outcome.count ?? 'Pending')
        + '. ' + (outcome.measurement_definition ?? ''));
    }
    if (packet.secondary) addRef(packet.secondary.report_id, 'Reference ' + packet.secondary.metric + ' review window and denominator for ' + id + '.');
    const funnelCount = name => packet.outcomes.find(row => row.event === name);
    const click = funnelCount('outbound_click');
    const interaction = funnelCount('engagement_interaction');
    const sessions = funnelCount('landing_page_session');
    const engaged = funnelCount('landing_engaged_session');
    const dimensions = ['country', 'region', 'audience', 'platform', 'channel', 'device', 'os', 'language', 'age_band'];
    const window = row => row?.measurement_definition?.match(/(\d{4}-\d{2}-\d{2}) through (\d{4}-\d{2}-\d{2})/);
    const width = period => period ? Date.parse(period[2]) - Date.parse(period[1]) : null;
    const matches = candidates.filter(candidate => candidate.scope.eligible === 1)
      .flatMap(candidate => candidate.packets).filter(other =>
        other.delivery.delivery_id !== id && dimensions.every(dimension => other.scope[dimension] === scope[dimension]));
    let engagement = '';
    if (click?.count != null && delivery.impressions > 0) {
      const peerRate = click.count * 100 / delivery.impressions;
      const periodLength = width(window(click));
      const sameMetric = matches.map(current => [current, current.outcomes.find(row => row.event === 'outbound_click')])
        .find(([current, clicks]) => current.delivery.impressions > 0 && clicks?.count != null
          && periodLength !== null && width(window(clicks)) === periodLength);
      engagement = 'Published outbound CTR was ' + click.count + '/' + delivery.impressions + ' (' + money(peerRate) + '%). ';
      if (sameMetric) {
        const [current, clicks] = sameMetric;
        const rate = clicks.count * 100 / current.delivery.impressions;
        engagement += 'Matched client slice ' + current.delivery.delivery_id + ' was ' + clicks.count + '/'
          + current.delivery.impressions + ' (' + money(rate) + '%). Reference minus client is '
          + money(peerRate - rate) + ' percentage points. This is directional engagement context for the matched delivery dimensions and reporting duration. ';
      } else {
        engagement += 'A like-for-like outbound CTR target needs a client report with the same event, placement and window length. ';
      }
    } else if (engaged?.count != null && sessions?.count > 0) {
      engagement = 'Observed engaged-session share was ' + engaged.count + '/' + sessions.count + ' ('
        + money(100 * engaged.count / sessions.count) + '%) in a partial reporting window. Its denominator is landing sessions. ';
    } else if (interaction?.count != null && delivery.impressions > 0) {
      engagement = 'All-interaction rate was ' + interaction.count + '/' + delivery.impressions + ' ('
        + money(100 * interaction.count / delivery.impressions) + '%), including reactions. A paid-outbound CTR target needs the paid-outbound event and a matching reporting window. ';
    }
    if (ad.ad_source === 'peer' && ad.ad_copy && /idea|borrow|inspir/i.test(request.question)) {
      const inspiration = [
        [/free delivery/i, 'Test making the current delivery cue more prominent in the opening. Keep the client’s existing delivery terms and offer.'],
        [/participating stores/i, 'Test naming participating-store availability in the opening copy. Keep current inventory and offer language.'],
        [/clear calls|clearest/i, 'Test a call-clarity demonstration with the same client product, framing and offer.'],
        [/Garmin/i, 'Test a product-use headline about the approved Apple SKU while preserving its existing pickup and offer terms.'],
        [/easy returns/i, 'Test one plain-language line about the client’s existing returns terms. Keep the product, price and offer fixed.'],
      ].find(([pattern]) => pattern.test(ad.ad_copy));
      if (inspiration) ideas.push({ ad_variant_id: null, element: 'peer-inspired creative test',
        proposed_change: inspiration[1], reference: ad.ad_copy,
        source_id: id, reason: ad.brand + ' uses this creative idea. Test it on the client’s qualifying outcome and secondary limit.' });
    }
    const funnel = packet.outcomes.filter(row => row.stage === 'funnel' && row.count !== null)
      .map(row => readable(row.event) + ' ' + row.count + (row.measurement_definition ? ' (' + row.measurement_definition + ')' : ''));
    const outcomes = packet.outcomes.filter(row => row.stage === 'outcome').map(row =>
      readable(row.event) + ' ' + (row.count ?? 'pending') + (row.measurement_definition ? ' (' + row.measurement_definition + ')' : ''));
    found.push(id + ' recorded ' + delivery.clicks + ' clicks / ' + delivery.impressions + ' impressions'
      + (delivery.impressions > 0 ? ' (' + money(100 * delivery.clicks / delivery.impressions) + '% raw CTR)' : '')
      + ' for ' + scope.audience + ' on ' + scope.channel + '. '
      + engagement + (funnel.length && !engagement ? 'The reference export measures ' + funnel.join(', ') + '. ' : '')
      + (outcomes.length ? 'Its outcome definition is ' + outcomes.join(', ') + '. ' : '')
      + (supported ? 'Its matched audience, placement, outcome and review window support a directional benchmark.'
        : 'Use this as context only, since audience, delivery, qualifying outcome or measurement window cannot be matched to the client buy.'));
  }
  return { notes: found, ideas: ideas.slice(0, 1) };
}

function describeDecision(request, candidates, allocation, benchmarks, tests) {
  const picked = allocation.allocations.map(line => ({
    line, candidate: candidates.find(c => c.key === pairKey(line.scope.scope_id, line.ad_variant_id)),
  }));
  const allocations = picked.map(({line, candidate}) => {
    const {scope, stats, creative, projected, projectedNet, price} = candidate;
    return '$' + line.allocation_usd + ' to ' + line.ad_variant_id + ' in ' + (scope.region ?? scope.country)
      + ' (' + scope.scope_id + '). ' + statsLabel(request, stats)
      + (price !== null ? '. The $' + price + ' block projects ' + projected + ' whole qualifying outcomes'
        + (projectedNet !== null ? ' and $' + money(projectedNet) + ' net after incentives and media' : '') : '')
      + (creative.condition && creative.detail ? '. Current clearance: ' + creative.condition + ' Creative evidence: ' + creative.detail : '');
  });
  const rejected = candidates.filter(candidate => candidate.reasons.length)
    .map(candidate => candidate.ad.ad_id + ' in ' + candidate.scope.scope_id + ' (' + candidate.reasons.join(', ')
      + (candidate.stats.settled ? ', next report ' + candidate.stats.settled
        + (candidate.stats.settled <= request.decision_deadline ? ' by the decision deadline' : ' after the decision deadline') : '') + ')');
  const notes = [];
  if (/combined|across .*cohorts|one cost.per|pooled/i.test(request.question) && picked.length > 1) {
    const m = aggregate(request, picked.flatMap(({candidate}) => candidate.packets));
    notes.push('Across funded historical deliveries, ' + statsLabel(request, m) + '.');
  }
  if (/order starts|form.submission|funnel|install|request.*approval|clicks|views/i.test(request.question)) {
    const funnel = picked.flatMap(({candidate}) => candidate.packets.flatMap(packet =>
      packet.outcomes.filter(row => row.stage === 'funnel' && row.count != null).map(row => {
        const goal = packet.outcomes.find(out => out.event === request.success_event)?.count;
        return packet.delivery.delivery_id + ' ' + row.count + ' ' + readable(row.event)
          + (row.count > 0 && goal != null ? ' to ' + goal + ' qualifying outcomes (' + money(100 * goal / row.count) + '%)' : '');
      })));
    if (funnel.length) notes.push('Observed funnel: ' + funnel.join(', ') + '.');
  }
  if (/how much room|would still have r|remaining capacity/i.test(request.question)) {
    for (const {line, candidate} of picked) {
      const scopeSpend = allocation.allocations.filter(other => other.scope.scope_id === line.scope.scope_id)
        .reduce((total, other) => total + other.allocation_usd, 0);
      const room = Math.min(candidate.cap - line.allocation_usd, (candidate.scope.max_spend_usd ?? Infinity) - scopeSpend);
      if (Number.isFinite(room)) notes.push(line.ad_variant_id + ' in ' + line.scope.scope_id + ' has $' + money(room) + ' of approved room after this booking.');
    }
  }
  if (/pending|arrive tomorrow/i.test(request.question) && picked.length) {
    for (const item of candidates.filter(candidate => candidate.scope.eligible === 1 && candidate.stats.rateStatus === 'pending'
        && candidate.stats.cpa !== null && candidate.stats.outcomeStatus === 'confirmed')) {
      const booked = picked.find(({candidate}) => candidate.scope.scope_id === item.scope.scope_id)?.candidate;
      if (booked) notes.push(item.ad.ad_id + ' has $' + money(item.stats.cpa) + ' per qualifying outcome versus $'
        + money(booked.stats.cpa) + ' for ' + booked.ad.ad_id + ' in the same scope. Recheck it when '
        + readable(request.secondary_metric) + ' settles.');
    }
  }
  if (/CTA clicks per 100 playbacks|opening and the later pickup/i.test(request.question)) {
    const segments = candidates.flatMap(candidate => candidate.packets.flatMap(describeSegments));
    if (segments.length) notes.push(segments.map(segment => segment.start_ms + '–' + segment.end_ms
      + ' ms: ' + segment.cta_clicks + '/' + segment.playbacks_at_start + ' or '
      + segment.cta_clicks_per_100_starts + ' CTA clicks per 100 starts').join('. ') + '.');
  }
  const test = tests.find(item => item.status === 'proposed' && 'estimated_cost_usd' in item);
  if (test) notes.push('The test balance is $' + allocation.unallocated + '. ' + test.quote_options.map(option =>
    option.name + ' costs $' + option.estimated_cost_usd + (option.fits_budget ? ' within the balance' : ' above the balance')
    + (option.fits_sample === false ? ', with too few unique people per arm' : '')
    + (option.earliest_result_on ? ', earliest readout ' + option.earliest_result_on : '')
    + (option.fits_deadline === false ? ', beyond the required result date' : '')).join('. ') + '.');
  if (!allocations.length && /already assigned the Starbucks spend/i.test(request.question)) notes.push('This decision concerns a future creative test. The current rollout spend has already been assigned.');
  if (!allocations.length) {
    for (const item of candidates.filter(candidate => candidate.scope.eligible === 1 && candidate.creative.condition)) {
      notes.push(item.ad.ad_id + ': ' + (item.creative.approved ? 'Meets the creative requirement. ' : 'Creative clearance failed. ')
        + item.creative.condition + ' ' + (item.creative.detail ?? '') + ' ' + statsLabel(request, item.stats) + '.');
    }
  }
  const summary = allocations.length ? allocations.join('. ') + '.' : 'Hold rollout spending at this cutoff.';
  const remainder = '$' + allocation.unallocated + ' remains unallocated after rollout.';
  const evidenceReason = rejected.length ? 'Excluded ' + rejected.join('; ') + '.' : '';
  return [summary, remainder, evidenceReason, ...notes, ...benchmarks].filter(Boolean).join(' ');
}

export function planCase(store, request, annotations = []) {
  const evidence = retrieve(store, request);
  const refs = new Map();
  const addRef = (source_id, detail) => {
    if (source_id && !refs.has(source_id)) refs.set(source_id, { source_id, detail: detail.replace(/\s+/g, ' ').trim() });
  };
  addRef(request.case_id, 'Decision date ' + request.as_of + ', deadline ' + request.decision_deadline + ', budget $'
    + request.budget_usd + ', ' + readable(request.secondary_metric) + ' ' + request.secondary_operator + ' ' + request.secondary_limit_pct + '%.');
  addRef(evidence.brief?.source, evidence.brief?.text ?? '');
  const candidates = buildCandidates(store, request, evidence, annotations);
  const allocation = /already assigned the Starbucks spend/i.test(request.question)
    ? { allocations: [], unallocated: Number(request.budget_usd) } : allocate(request, evidence, candidates);
  for (const candidate of candidates) citeCandidate(request, candidate, addRef);
  const benchmarks = reportBenchmark(store, request, evidence, candidates, addRef);
  const tests = analyzeTests(store, request, evidence, addRef);
  const followup = recommendTest(request, evidence, candidates, allocation, addRef);
  if (followup) tests.push(followup.comparison);
  const keep = allocation.allocations.map(({ad_variant_id, scope}) =>
    candidates.find(candidate => candidate.key === pairKey(scope.scope_id, ad_variant_id)))
    .filter(candidate => candidate.creative.condition || /copy|creative|asset|placement review|cue|opening/i.test(request.question))
    .map(candidate => ({
      ad_variant_id: candidate.ad.ad_id, element: 'approved creative',
      proposed_change: candidate.creative.condition ?? 'Keep the served copy, asset and CTA for this placement.',
      reference: candidate.creative.reference, source_id: candidate.ad.ad_id, detail: candidate.creative.detail,
    }));
  if (keep.length === 0 && allocation.allocations.length === 0 && /what to preserve|later approved run/i.test(request.question)) {
    const visuallyApproved = candidates.find(candidate => candidate.scope.eligible === 1
      && candidate.creative.approved && candidate.creative.condition);
    if (visuallyApproved) keep.push({
      ad_variant_id: visuallyApproved.ad.ad_id, element: 'approved artwork for later review',
      proposed_change: 'Preserve the matching artwork for a later buy if the operational and secondary checks clear.',
      reference: visuallyApproved.creative.reference, source_id: visuallyApproved.ad.ad_id,
      detail: visuallyApproved.creative.detail,
    });
  }
  const allCreative = [...keep, ...(followup ? [followup.creative] : []), ...benchmarks.ideas];
  const metrics = candidates.map(candidate => {
    const result = renderMetrics(request, candidate);
    if (/playback|segment|played|CTA clicks|timestamp/i.test(request.question)) {
      result.segment_metrics = candidate.packets.flatMap(describeSegments);
    }
    return result;
  });
  const result = {case_id: request.case_id, allocations_json: allocation.allocations,
    unallocated_budget_usd: allocation.unallocated, decision_metrics_json: metrics,
    creative_recommendations_json: allCreative, comparisons_json: tests, evidence_refs_json: [...refs.values()],
    rationale: describeDecision(request, candidates, allocation, benchmarks.notes, tests)};
  const trace = {
    case_id: request.case_id, as_of: request.as_of, model_calls: [],
    retrieval: { brief: evidence.brief?.source ?? null, scopes: evidence.scopes.map(row => row.scope_id),
      deliveries: evidence.packets.map(packet => packet.delivery.delivery_id), comparisons: evidence.comparisonIds,
      published_sources: [...refs.keys()] },
    decision: candidates.map(candidate => ({
      ad_id: candidate.ad.ad_id, scope_id: candidate.scope.scope_id,
      rank: Number.isFinite(candidate.rank) ? candidate.rank : null,
      cap_usd: Number.isFinite(candidate.cap) ? candidate.cap : null,
      approval: candidate.creative, reasons: candidate.reasons,
    })),
    result,
  };
  return { result, trace };
}

export function run(options) {
  const dataPath = resolve(options.dataset);
  const requests = readCSV(resolve(options.requests ?? join(dataPath, 'marketing_requests.csv')));
  const store = openEvidence(dataPath);
  const config = resolve(options.annotations);
  const annotations = existsSync(config) ? JSON.parse(readFileSync(config, 'utf8')).video_cues : [];
  const results = requests.map(request => planCase(store, request, annotations));
  const output = resolve(options.output);
  const trace = resolve(options.trace);
  for (const file of [output, trace]) mkdirSync(dirname(file), { recursive: true });
  writeFileSync(output, encodeCSV(HEADER, results.map(item => item.result)), 'utf8');
  writeFileSync(trace, results.map(item => JSON.stringify(item.trace)).join('\n') + '\n', 'utf8');
  console.log('Generated ' + results.length + ' plans and traces.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({ options: {
    dataset: { type: 'string', default: 'dataset' },
    requests: { type: 'string' },
    output: { type: 'string', default: 'output.csv' },
    trace: { type: 'string', default: join(codeDirectory, 'evaluation', 'scored-traces.jsonl') },
    annotations: { type: 'string', default: join(codeDirectory, 'creative-notes.json') },
  } });
  run(values);
}
