// Evaluate the emitted CSV and traces against the source evidence.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { openEvidence, pairKey, parseCSV, readCSV } from '../evidence.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const { values: args } = parseArgs({ options: {
  dataset: { type: 'string', default: 'dataset' },
  requests: { type: 'string' },
  output: { type: 'string', default: 'output.csv' },
  trace: { type: 'string', default: join(here, 'scored-traces.jsonl') },
  report: { type: 'string', default: join(here, 'evaluation.md') },
  usage: { type: 'string', default: join(here, 'usage_report.md') },
  benchmark: { type: 'string' },
} });
const dataset = resolve(args.dataset);
const store = openEvidence(dataset);
const requests = readCSV(args.requests ?? join(dataset, 'marketing_requests.csv'));
const outputBytes = readFileSync(args.output);
const raw = outputBytes.toString('utf8');
const templateHeader = parseCSV(readFileSync(join(dataset, 'output.csv'), 'utf8'))[0];
const actualHeader = parseCSV(raw)[0];
if (JSON.stringify(templateHeader) !== JSON.stringify(actualHeader)) throw new Error('Output header mismatch');
if (raw.includes('\r')) throw new Error('Output needs LF line endings');
const jsonColumns = templateHeader.filter(field => field.endsWith('_json'));

// Detect missing, extra or duplicate case IDs before evaluating any case.
function uniqueCases(rows, label) {
  const result = new Map(rows.map(row => [row.case_id, row]));
  if (result.size !== rows.length) throw new Error('Duplicate case ID in ' + label);
  return result;
}
const byCase = uniqueCases(requests, 'requests');
const results = uniqueCases(readCSV(args.output), 'output');
const traces = uniqueCases(readFileSync(args.trace, 'utf8').trim().split('\n').map(JSON.parse), 'trace');
for (const [label, rows] of [['output', results], ['trace', traces]]) {
  if (rows.size !== byCase.size || [...rows.keys()].some(id => !byCase.has(id))) throw new Error('Wrong case coverage in ' + label);
}

const catalog = new Map([...store.ads, ...store.scopeById, ...store.deliveryById,
  ...[...store.briefs.values()].map(brief => [brief.source, brief])]);
for (const [index, key] of [[store.outcomesByDelivery, 'report_id'], [store.secondaryByDelivery, 'report_id'],
  [store.limitsByScope, 'limit_id'], [store.segmentsByDelivery, 'segment_report_id']]) {
  for (const rows of index.values()) for (const row of rows) catalog.set(row[key], row);
}

// Rebuild settled rollup independently from each published report and delivery.
function verifyObserved(request, metric, deliveries, flag) {
  if (!deliveries.length) return;
  const newest = (rows, key, value) => (rows ?? [])
    .filter(row => row[key] === value && row.reported_on <= request.as_of)
    .sort((a, b) => a.reported_on.localeCompare(b.reported_on)).at(-1);
  let observed = 0;
  let charges = 0;
  let outcomes = 0;
  let measured = 0;
  let events = 0;
  let reviews = 0;
  for (const delivery of deliveries) {
    const goal = newest(store.outcomesByDelivery.get(delivery.delivery_id), 'event', request.success_event);
    if (goal?.stage === 'outcome' && goal.count != null) {
      observed++;
      charges += delivery.spend_usd;
      outcomes += goal.count;
    }
    const rate = newest(store.secondaryByDelivery.get(delivery.delivery_id), 'metric', request.secondary_metric);
    if (rate?.numerator != null && rate.denominator > 0) {
      measured++;
      events += rate.numerator;
      reviews += rate.denominator;
    }
  }
  const named = metric.ad_variant_id + '/' + metric.scope.scope_id;
  if (metric.primary.qualifying_outcomes !== (observed ? outcomes : null)) flag(named + ' incorrect qualifying count');
  if (observed && Math.abs(metric.primary.observed_spend_usd - charges) > 0.005) flag(named + ' incorrect historical spend');
  if (metric.primary.name === 'cost_per_outcome' && outcomes > 0 &&
      Math.abs(metric.primary.value - charges / outcomes) > 0.00501) flag(named + ' incorrect cost per qualifying outcome');
  if (metric.secondary.numerator !== (measured ? events : null) || metric.secondary.denominator !== (measured ? reviews : null)) {
    flag(named + ' incorrect secondary count or denominator');
  }
  if (reviews > 0 && Math.abs(metric.secondary.value - events * 100 / reviews) > 0.00501) flag(named + ' incorrect secondary rate');
  const rawRate = reviews ? events * 100 / reviews : null;
  const limit = Number(request.secondary_limit_pct);
  const clears = measured === deliveries.length && rawRate !== null
    ? request.secondary_operator === '>=' ? rawRate >= limit : rawRate <= limit : null;
  if (metric.secondary.meets_limit !== clears) flag(named + ' incorrect secondary verdict');
}

function evaluateCase(request) {
  const id = request.case_id;
  const serialized = results.get(id);
  const trace = traces.get(id);
  const errors = [];
  const review = [];
  const flag = message => errors.push(message);
  const row = { ...serialized, unallocated_budget_usd: Number(serialized.unallocated_budget_usd) };
  for (const field of jsonColumns) {
    try {
      row[field] = JSON.parse(serialized[field]);
      if (!Array.isArray(row[field]) || row[field].some(item => item === null || Array.isArray(item) || typeof item !== 'object')) {
        throw new Error('expected array of objects');
      }
    } catch {
      flag('Invalid JSON in ' + field);
      row[field] = [];
    }
  }
  if (JSON.stringify(row) !== JSON.stringify(trace.result)) flag('Output row differs from its trace');
  const cited = new Set(row.evidence_refs_json.map(ref => ref.source_id));
  if (!cited.has(id) || !trace.retrieval.brief || !cited.has(trace.retrieval.brief)) flag('Request or campaign brief missing from evidence');
  if (!row.rationale.trim()) flag('Rationale missing');
  for (const ref of row.evidence_refs_json) {
    const doc = catalog.get(ref.source_id);
    const test = store.testsById.get(ref.source_id);
    if (!doc && !test && ref.source_id !== id) flag('Unknown source ' + ref.source_id);
    if (!ref.detail?.trim()) flag('Missing source detail for ' + ref.source_id);
    if (doc?.reported_on > request.as_of || doc?.effective_on > request.as_of || doc?.delivery_date > request.as_of) {
      flag('Evidence newer than cutoff: ' + ref.source_id);
    }
    if (test && new Set(test.filter(a => a.reported_on <= request.as_of).map(a => a.arm_id)).size < 2) {
      flag('Comparison was incomplete at cutoff: ' + ref.source_id);
    }
  }
  const metrics = new Map();
  for (const metric of row.decision_metrics_json) {
    const { scope_id } = metric.scope;
    const key = pairKey(scope_id, metric.ad_variant_id);
    if (metrics.has(key)) flag('Duplicate metrics for ' + key);
    metrics.set(key, metric);
    const deliveries = (store.deliveriesByScope.get(scope_id) ?? [])
      .filter(d => d.ad_id === metric.ad_variant_id && d.delivery_date <= request.as_of);
    verifyObserved(request, metric, deliveries, flag);
    if (deliveries.some(delivery => !cited.has(delivery.delivery_id))) flag('Missing delivery citation for ' + key);
  }
  const scopeSpend = new Map();
  const seen = new Set();
  const fixed = /full-budget alternatives|at most one complete block|no partial blocks/i.test(request.question);
  if (fixed && row.allocations_json.length > 1) flag('Multiple mutually exclusive bookings');
  let spent = 0;
  for (const line of row.allocations_json) {
    const {scope_id} = line.scope;
    const ad = store.ads.get(line.ad_variant_id);
    const scope = store.scopeById.get(scope_id);
    const key = pairKey(scope_id, line.ad_variant_id);
    const metric = metrics.get(key);
    const allowed = trace.decision.find(item => item.scope_id === scope_id && item.ad_id === line.ad_variant_id);
    if (seen.has(key)) flag('Duplicate spend for ' + key);
    seen.add(key);
    if (!scope?.eligible || scope.case_id !== id) flag('Allocation scope is outside the approved case');
    if (ad?.ad_source !== 'campaign' || ad.campaign_id !== request.campaign_id) flag('Allocation does not belong to the client');
    if (!allowed || allowed.reasons.length || allowed.approval.approved !== true) flag('Funded candidate failed its decision gates');
    if (!metric || metric.primary.qualifying_outcome_status !== 'confirmed' || metric.secondary.meets_limit !== true) {
      flag('Funded case lacks settled support and a clear guardrail');
    }
    if (!cited.has(scope_id) || !cited.has(line.ad_variant_id)) flag('Funded placement lacks scope or ad citation');
    const amount = line.allocation_usd;
    if (!Number.isFinite(amount) || amount <= 0 || Math.abs(Math.round(amount * 100) - amount * 100) > 1e-7) flag('Invalid allocation amount');
    spent += Math.round(amount * 100);
    scopeSpend.set(scope_id, (scopeSpend.get(scope_id) ?? 0) + Math.round(amount * 100));
    const limit = (store.limitsByScope.get(scope_id) ?? [])
      .filter(l => l.ad_id === line.ad_variant_id && l.effective_on <= request.as_of && l.reported_on <= request.as_of)
      .sort((a, b) => a.effective_on.localeCompare(b.effective_on) || a.reported_on.localeCompare(b.reported_on)).at(-1);
    if (limit && !cited.has(limit.limit_id)) flag('Missing current ad limit citation');
    if (limit?.max_spend_usd != null && amount > limit.max_spend_usd) flag('Ad spending cap exceeded');
    if (limit?.remaining_capacity != null && !fixed && metric?.primary.observed_spend_usd > 0) {
      const projected = amount * metric.primary.qualifying_outcomes / metric.primary.observed_spend_usd;
      if (projected > limit.remaining_capacity + 1e-6) flag('Projected fulfillment exceeds capacity');
    }
    if (fixed && amount !== (limit?.max_spend_usd ?? Number(request.budget_usd))) flag('Indivisible reservation booked partially');
    if (fixed && request.objective === 'net_value' && !(metric?.forecast?.net_value_usd > 0)) flag('Unprofitable full reservation');
  }
  for (const [scopeID, cents] of scopeSpend) {
    const ceiling = store.scopeById.get(scopeID)?.max_spend_usd;
    if (ceiling != null && cents > Math.round(ceiling * 100)) flag('Scope spending cap exceeded: ' + scopeID);
  }
  if (!Number.isFinite(row.unallocated_budget_usd) || row.unallocated_budget_usd < 0 ||
      spent + Math.round(100 * row.unallocated_budget_usd) !== Math.round(Number(request.budget_usd) * 100)) flag('Budget does not reconcile exactly');
  for (const comparison of row.comparisons_json) {
    const {status, comparison_id, arms, varied, held_fixed} = comparison;
    if (![arms, varied, held_fixed].every(value => Array.isArray(value) && value.every(x => typeof x === 'string'))) flag('Comparison arrays malformed');
    if (status === 'analyzed') {
      const actual = (store.testsById.get(comparison_id) ?? []).filter(a => a.reported_on <= request.as_of);
      const expected = new Set(actual.map(a => a.arm_id));
      if (!cited.has(comparison_id) || expected.size < 2 || arms.length !== expected.size ||
          arms.some(arm => !expected.has(arm))) flag('Analyzed comparison has unreconciled arms');
    } else if (status === 'proposed') {
      if (comparison_id !== null || arms.length !== 2 || varied.length !== 1 || !comparison.decision_rule?.trim()) flag('Proposed test is incomplete');
      for (const option of comparison.quote_options ?? []) {
        if (option.available_for_test_usd !== row.unallocated_budget_usd ||
            option.fits_budget !== (option.estimated_cost_usd <= row.unallocated_budget_usd)) flag('Proposed test cost compared against the wrong balance');
      }
    } else flag('Unknown comparison status');
  }
  if (trace.decision.some(item => item.approval.review)) review.push('creative eligibility requires direct review of the served window or cue');
  if (/timestamp|exactly.*visible|new creative/i.test(request.question) && !row.creative_recommendations_json.length && row.allocations_json.length) {
    review.push('creative evidence missing for funded placement');
  }
  const verdict = errors.length ? 'FAIL' : review.length ? 'REVIEW' : 'PASS';
  const reason = [...errors, ...review].join('. ') || 'Published evidence, reconstructed metrics, cited sources, allocations and budget pass local checks.';
  return { id, verdict, reason, scopeCount: trace.retrieval.scopes.length, deliveries: trace.retrieval.deliveries.length,
    spend: spent / 100, remaining: row.unallocated_budget_usd, comparisons: row.comparisons_json.length };
}

const verdicts = requests.map(evaluateCase);
const counts = Object.fromEntries(['PASS', 'REVIEW', 'FAIL'].map(status => [status, verdicts.filter(row => row.verdict === status).length]));
const countExact = rows => {
  let count = 0;
  const normalized = value => JSON.parse(value).map(line => JSON.stringify([
    line.ad_variant_id, line.scope.scope_id, line.allocation_usd,
  ])).sort().join('|');
  for (const sample of rows) {
    const result = results.get(sample.case_id);
    if (result && normalized(result.allocations_json) === normalized(sample.allocations_json) &&
        Number(result.unallocated_budget_usd) === Number(sample.unallocated_budget_usd)) count++;
  }
  return count;
};
const benchmark = args.benchmark ? readCSV(args.benchmark) : null;
const escapeCell = value => String(value).replaceAll('|', '\\|').replaceAll('\n', ' ');
const rows = verdicts.map(row => '| ' + [row.id, row.verdict, row.scopeCount, row.deliveries,
  row.comparisons, row.spend, row.remaining, row.reason].map(escapeCell).join(' | ') + ' |');
const sha = createHash('sha256').update(outputBytes).digest('hex');
const overview = [
  '# Campaign agent evaluation', '',
  'This local evaluator checks the evidence cutoff, regenerated rates and qualifying counts, citations, test contract, booking caps and exact budget reconciliation.',
  'A pass means these deterministic checks succeeded. Qualitative creative claims, comparison interpretation and leaderboard scoring require additional review.',
  '', '- Cases evaluated: ' + verdicts.length,
  '- PASS: ' + counts.PASS, '- REVIEW: ' + counts.REVIEW, '- FAIL: ' + counts.FAIL,
  '- CSV SHA-256: `' + sha + '`',
  ...(benchmark ? ['- Exact worked sample allocation and balance matches: ' + countExact(benchmark) + '/' + benchmark.length] : []),
  '', '| Case | Verdict | Scopes | Deliveries | Comparisons | Booked USD | Left USD | Reason |',
  '|---|---|---:|---:|---:|---:|---:|---|', ...rows, '',
].join('\n');

// Bind usage results to the CSV hash. The deterministic runner makes zero model API calls.
const usage = ['# Model token usage and cost', '', 'CSV SHA-256: `' + sha + '`', '',
  '| Run requests | Providers and models | Calls | Input tokens | Output tokens | Total tokens | Tokens/request | Estimated USD | USD/request |',
  '|---:|---|---:|---:|---:|---:|---:|---:|---:|',
  '| ' + requests.length + ' | None | 0 | 0 | 0 | 0 | 0 | 0 | 0 |',
  '', 'This report covers campaign plan generation. Coding-assistant usage during development is outside the campaign run.', '',
].join('\n');
for (const [file, contents] of [[args.report, overview], [args.usage, usage]]) {
  mkdirSync(dirname(resolve(file)), { recursive: true });
  writeFileSync(file, contents, 'utf8');
}
console.log(JSON.stringify(counts));
if (counts.FAIL) process.exitCode = 1;
