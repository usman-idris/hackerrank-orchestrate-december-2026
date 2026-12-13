// Compute metrics from current source records and choose feasible placements.
import { indexBy, latest, money, pairKey, readable, sum } from './evidence.mjs';
import { placementCheck } from './creative.mjs';

const numberIn = (text, pattern) => {
  const found = text.match(pattern)?.[1];
  return found === undefined ? null : Number(found);
};

export function reportStatus(report, field) {
  if (!report) return 'unavailable';
  if (/partial|incomplete/i.test(report.measurement_definition ?? '')) return 'partial_window';
  if (report[field] !== null) return 'confirmed';
  return report.settles_on ? 'pending' : 'unavailable';
}

export function groupStatus(statuses) {
  if (statuses.every(status => status === 'confirmed')) return 'confirmed';
  if (statuses.some(status => status === 'confirmed' || status === 'partial_window')) return 'partial_window';
  return statuses.includes('pending') ? 'pending' : 'unavailable';
}

export function meetsLimit(value, operator, limit) {
  if (value === null) return null;
  if (operator === '<=') return value <= limit;
  if (operator === '>=') return value >= limit;
  throw new Error('Unsupported comparison operator: ' + operator);
}

// Weight rates by their underlying denominators. Keep a mixed window visible as partial.
export function aggregate(request, packets) {
  const outcomeReports = packets.map(packet => packet.outcomes.find(row =>
    row.event === request.success_event && row.stage === 'outcome'));
  const secondaryReports = packets.map(packet => packet.secondary);
  const outcomeStatus = groupStatus(outcomeReports.map(row => reportStatus(row, 'count')));
  const rateStatus = groupStatus(secondaryReports.map(row =>
    row?.denominator === 0 ? 'unavailable' : reportStatus(row, 'numerator')));
  const observed = outcomeReports.filter(row => row?.count != null);
  const reviewed = secondaryReports.filter(row => row?.numerator != null && row.denominator > 0);
  const count = observed.length ? sum(observed, 'count') : null;
  const spend = sum(packets.map(packet => packet.delivery), 'spend_usd');
  const matchedSpend = packets.reduce((value, packet, i) =>
    value + (outcomeReports[i]?.count != null ? packet.delivery.spend_usd : 0), 0);
  const numerator = reviewed.length ? sum(reviewed, 'numerator') : null;
  const denominator = reviewed.length ? sum(reviewed, 'denominator') : null;
  const rate = denominator ? numerator * 100 / denominator : null;
  const limit = Number(request.secondary_limit_pct);
  const settled = [...outcomeReports, ...secondaryReports].filter(row => row?.settles_on)
    .map(row => row.settles_on).sort().at(-1) ?? null;
  return {
    outcomeReports: outcomeReports.filter(Boolean), secondaryReports: secondaryReports.filter(Boolean),
    outcomeStatus, rateStatus, count, spend, matchedSpend, numerator, denominator, rate, settled,
    cpa: count > 0 ? matchedSpend / count : null,
    pass: rateStatus === 'confirmed' ? meetsLimit(rate, request.secondary_operator, limit) : null,
  };
}

function unitValue(request, limit, adID, brief) {
  const signed = numberIn(limit?.reason ?? '', /Contribution is \$([\d.]+) per qualifying/i);
  if (signed !== null) return signed;
  // Inline product terms apply only after the named publication/effective date.
  const starts = request.question.match(/published and effective on (\d{4}-\d{2}-\d{2})/i)?.[1];
  if (!starts || starts <= request.as_of) {
    const exact = new RegExp('\\$([\\d.]+) per qualifying (?:unit|order) for ' + adID + '\\b', 'i');
    const inline = numberIn(request.question, exact);
    if (inline !== null) return inline;
  }
  if (request.outcome_value_usd !== '') return Number(request.outcome_value_usd);
  return numberIn(brief?.text ?? '', /(?:net contribution|outcome value)[^\n]*?\$([\d.]+)\s+per/i);
}

// Read each candidate's cap and economics from the same ad and scope.
export function buildCandidates(store, request, evidence, annotations) {
  const fixed = /full-budget alternatives|at most one complete block|no partial blocks/i.test(request.question);
  const minCount = numberIn(request.question, /(?:at least|minimum of) (\d+) confirmed outcomes/i) ?? 1;
  const entries = indexBy(evidence.packets, packet => pairKey(packet.scope.scope_id, packet.ad.ad_id));
  return [...entries].map(([key, packets]) => {
    const {ad, scope} = packets[0];
    const terms = evidence.limitByPair.get(key);
    const stats = aggregate(request, packets);
    const creative = placementCheck(request, packets, terms, annotations);
    const ceiling = Math.min(scope.max_spend_usd ?? Infinity, terms?.max_spend_usd ?? Infinity);
    const capacityCap = terms?.remaining_capacity == null || stats.cpa === null
      ? Infinity : Math.floor(terms.remaining_capacity * stats.cpa * 100 + 1e-8) / 100;
    const cap = fixed ? ceiling : Math.min(ceiling, capacityCap);
    const price = fixed ? terms?.max_spend_usd ?? Number(request.budget_usd) : null;
    const projected = price !== null && stats.cpa !== null
      ? Math.floor(price * stats.count / stats.matchedSpend + 1e-9) : null;
    const unit = request.objective === 'net_value' ? unitValue(request, terms, ad.ad_id, evidence.brief) : null;
    const margin = unit === null ? null : unit - Number(request.incentive_cost_usd || 0);
    const net = margin === null || stats.count === null ? null : stats.count * margin - stats.matchedSpend;
    const projectedNet = projected === null || margin === null ? null : projected * margin - price;

    // Some accounts require a separate live-mode audit in addition to first-attempt routing.
    const needsZeroMisroutes = /zero live-mode misroutes|clean live-mode audit/i.test(request.question);
    const zeroRequest = { ...request, secondary_metric: 'live_mode_misrouting_rate', secondary_operator: '<=', secondary_limit_pct: 0 };
    const zeroPackets = packets.map(packet => ({
      ...packet,
      secondary: latest(store.secondaryByDelivery.get(packet.delivery.delivery_id) ?? [],
        request.as_of, row => row.metric).get(zeroRequest.secondary_metric),
    }));
    const zero = needsZeroMisroutes ? aggregate(zeroRequest, zeroPackets) : null;

    const reasons = [];
    if (ad.ad_source !== 'campaign' || ad.campaign_id !== request.campaign_id) reasons.push('outside the client campaign');
    if (scope.eligible !== 1) reasons.push('scope is ineligible');
    if (cap <= 0) reasons.push('no current spend room');
    if (stats.outcomeStatus !== 'confirmed') reasons.push('qualifying result is ' + stats.outcomeStatus);
    if (stats.count !== null && stats.count < minCount) reasons.push('requires ' + minCount + ' confirmed outcomes');
    if (stats.pass !== true) reasons.push(stats.pass === false ? 'secondary limit fails' : 'secondary limit is unverified');
    if (zero && zero.pass !== true) reasons.push('zero-misroute audit did not clear');
    if (!creative.approved) reasons.push(creative.reason);
    if (stats.cpa === null || stats.cpa <= 0) reasons.push('no usable positive-spend outcome rate');
    if (fixed && (price > cap || price > Number(request.budget_usd))) reasons.push('full block exceeds booking room');
    if (request.objective === 'net_value' && (net === null || (fixed ? projectedNet : net) <= 0)) {
      reasons.push(net === null ? 'signed per-outcome contribution unavailable' : 'no positive net contribution');
    }

    const rank = fixed
      ? request.objective === 'net_value' ? projectedNet : projected
      : request.objective === 'net_value' ? (net === null ? null : net / stats.matchedSpend) : 1 / stats.cpa;
    return { key, ad, scope, packets, terms, stats, creative, cap, price, projected,
      unit, margin, net, projectedNet, zero, rank, reasons };
  });
}

// Ranked marginal yield is optimal for independent divisible buys with local caps.
// Fixed reservations are mutually exclusive and rank by whole outcomes or whole-block net value.
export function allocate(request, evidence, candidates) {
  let remaining = Math.round(Number(request.budget_usd) * 100);
  const room = new Map(evidence.scopes.map(scope => [
    scope.scope_id, scope.max_spend_usd == null ? Infinity : Math.floor(scope.max_spend_usd * 100 + 1e-8),
  ]));
  const ranked = candidates.filter(item => item.reasons.length === 0).sort((a, b) =>
    b.rank - a.rank || (b.stats.count ?? 0) - (a.stats.count ?? 0) || a.key.localeCompare(b.key));
  const allocations = [];
  for (const item of ranked) {
    const id = item.scope.scope_id;
    const ceiling = Math.min(remaining, room.get(id), Math.floor(item.cap * 100 + 1e-8));
    const spend = item.price === null ? ceiling : Math.round(item.price * 100);
    if (spend <= 0 || spend > ceiling) continue;
    allocations.push({ ad_variant_id: item.ad.ad_id, scope: { scope_id: id }, allocation_usd: spend / 100 });
    room.set(id, room.get(id) - spend);
    remaining -= spend;
    if (!remaining || item.price !== null) break;
  }
  return { allocations, unallocated: remaining / 100 };
}

export function renderMetrics(request, candidate) {
  const {ad, scope, stats, net, zero, projected, projectedNet, price, unit, margin, terms} = candidate;
  let value = stats.cpa;
  let units = 'USD';
  let status = stats.outcomeStatus;
  if (request.objective === 'net_value') value = net;
  if (request.objective === 'max_confirmed_outcomes') {
    value = stats.count;
    units = 'count';
  }
  if (value === null && status === 'confirmed') status = 'unavailable';
  const result = {
    ad_variant_id: ad.ad_id, scope: { scope_id: scope.scope_id },
    primary: { name: request.objective, value: value === null ? null : money(value), unit: units, status,
      qualifying_outcomes: stats.count, qualifying_outcome_status: stats.outcomeStatus,
      observed_spend_usd: money(stats.matchedSpend) },
    secondary: { name: request.secondary_metric, value: stats.rate === null ? null : money(stats.rate),
      unit: 'percent', status: stats.rateStatus, operator: request.secondary_operator,
      limit: Number(request.secondary_limit_pct), meets_limit: stats.pass,
      numerator: stats.numerator, denominator: stats.denominator },
  };
  if (stats.settled) {
    result.next_report_expected_on = stats.settled;
    result.expected_by_decision_deadline = stats.settled <= request.decision_deadline;
  }
  if (projected !== null) result.forecast = { status: 'projected', reservation_usd: price,
    qualifying_outcomes: projected, net_value_usd: projectedNet === null ? null : money(projectedNet) };
  if (net !== null) Object.assign(result.primary, { contribution_per_outcome_usd: unit,
    contribution_after_incentive_per_outcome_usd: money(margin), net_per_observed_dollar: money(net / stats.matchedSpend) });
  if (terms) result.current_ad_limit = { source_id: terms.limit_id,
    max_spend_usd: terms.max_spend_usd, remaining_capacity: terms.remaining_capacity };
  if (zero) result.additional_audit = { name: 'live_mode_misrouting_rate',
    numerator: zero.numerator, denominator: zero.denominator, status: zero.rateStatus, meets_limit: zero.pass };
  if (/per \$100|per 100 dollars/i.test(request.question) && stats.cpa > 0) {
    result.primary.qualifying_outcomes_per_100_usd = money(100 / stats.cpa);
  }
  if (stats.denominator) {
    if (/largest number|maximum.*tolerate|percentage.point gap|points of room|ceiling/i.test(request.question)) {
      const limit = Number(request.secondary_limit_pct);
      const floor = request.secondary_operator === '>=';
      result.secondary.margin_percentage_points = money(floor ? stats.rate - limit : limit - stats.rate);
      result.secondary[floor ? 'minimum_passing_numerator' : 'maximum_passing_numerator'] =
        floor ? Math.ceil(limit * stats.denominator / 100 - 1e-9) : Math.floor(limit * stats.denominator / 100 + 1e-9);
    }
    if (/additional|one fewer|one of the.*(?:removed|reclassified)|stress.test|one more/i.test(request.question)) {
      const next = stats.numerator + (request.secondary_operator === '>=' ? -1 : 1);
      if (next >= 0 && next <= stats.denominator) {
        result.secondary.stress_test_pct = money(next * 100 / stats.denominator);
        result.secondary.stress_test_meets_limit =
          meetsLimit(next * 100 / stats.denominator, request.secondary_operator, Number(request.secondary_limit_pct));
      }
    }
  }
  return result;
}

export function statsLabel(request, stats) {
  const primary = stats.count === null ? readable(request.success_event) + ' ' + stats.outcomeStatus
    : stats.count + ' qualifying outcomes' + (stats.cpa === null ? '' : ' on $' + money(stats.matchedSpend)
      + ' ($' + money(stats.cpa) + '/outcome)') + (stats.outcomeStatus === 'confirmed' ? '' : ' in the observed portion');
  const secondary = stats.rate === null ? readable(request.secondary_metric) + ' ' + stats.rateStatus
    : stats.numerator + '/' + stats.denominator + ' ' + readable(request.secondary_metric) + ' ('
      + money(stats.rate) + '%, ' + (stats.pass === true ? 'passes' : stats.pass === false ? 'fails' : stats.rateStatus) + ')';
  return primary + ', ' + secondary;
}
