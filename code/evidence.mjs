// Read the challenge inputs and expose indexed, cutoff-aware evidence retrieval.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const TABLES = [
  'case_scopes', 'delivery_report', 'ads', 'outcome_reports', 'secondary_reports',
  'ad_limits', 'ab_tests', 'video_segment_metrics',
];

export const money = value => Math.round((value + Number.EPSILON) * 100) / 100;
export const sum = (items, field) => items.reduce((total, item) => total + item[field], 0);
export const readable = text => text.replaceAll('_', ' ');
export const pairKey = (scope, ad) => JSON.stringify([scope, ad]);

// Parse CSV records, including escaped quotes and newlines inside quoted fields.
export function parseCSV(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = text.charCodeAt(0) === 0xfeff ? 1 : 0; i < text.length; ++i) {
    const char = text[i];
    if (quoted && char === '"' && text[i + 1] === '"') {
      field += '"';
      ++i;
    } else if (char === '"') {
      quoted = !quoted;
    } else if (!quoted && (char === ',' || char === '\n' || char === '\r')) {
      row.push(field);
      field = '';
      if (char !== ',') {
        if (char === '\r' && text[i + 1] === '\n') ++i;
        if (row.length > 1 || row[0] !== '') rows.push(row);
        row = [];
      }
    } else {
      field += char;
    }
  }
  if (quoted) throw new Error('Unterminated CSV quote');
  if (row.length || field) rows.push([...row, field]);
  return rows;
}

// Keep IDs as supplied and reject malformed rows before running decisions.
export function readCSV(file) {
  const [header, ...rows] = parseCSV(readFileSync(file, 'utf8'));
  if (!header || new Set(header).size !== header.length) throw new Error('Invalid CSV header: ' + file);
  return rows.map(values => {
    if (values.length !== header.length) throw new Error('Invalid CSV row in ' + file);
    return Object.fromEntries(header.map((name, index) => [name, values[index]]));
  });
}

export function encodeCSV(keys, rows) {
  const escape = value => {
    const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
    return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
  };
  return keys.join(',') + '\n' + rows.map(row => keys.map(key => escape(row[key])).join(',')).join('\n') + '\n';
}

export function indexBy(items, key) {
  const indexed = new Map();
  for (const item of items) {
    const group = key(item);
    if (!indexed.has(group)) indexed.set(group, []);
    indexed.get(group).push(item);
  }
  return indexed;
}

// Select the most recent published version of each report or effective limit.
export function latest(items, asOf, group, effectiveField = 'reported_on') {
  const past = items.filter(item => item.reported_on <= asOf && item[effectiveField] <= asOf);
  past.sort((a, b) => a[effectiveField].localeCompare(b[effectiveField]) || a.reported_on.localeCompare(b.reported_on));
  return new Map(past.map(item => [group(item), item]));
}

export function openEvidence(dataPath) {
  const data = {};
  for (const name of TABLES) {
    const db = new DatabaseSync(join(dataPath, name + '.sqlite'), { readOnly: true });
    try {
      data[name] = db.prepare('SELECT * FROM ' + name + ' ORDER BY rowid').all();
    } finally {
      db.close();
    }
  }
  const briefs = new Map();
  for (const filename of readdirSync(join(dataPath, 'campaign_briefs')).sort()) {
    if (!filename.endsWith('.md')) continue;
    const text = readFileSync(join(dataPath, 'campaign_briefs', filename), 'utf8');
    const id = text.match(/\bcampaign_\d+\b/)?.[0];
    if (id) briefs.set(id, { source: 'campaign_briefs/' + filename, text });
  }
  return {
    dataPath, briefs,
    ads: new Map(data.ads.map(row => [row.ad_id, row])),
    scopeById: new Map(data.case_scopes.map(row => [row.scope_id, row])),
    deliveryById: new Map(data.delivery_report.map(row => [row.delivery_id, row])),
    scopesByCase: indexBy(data.case_scopes, row => row.case_id),
    deliveriesByScope: indexBy(data.delivery_report, row => row.scope_id),
    outcomesByDelivery: indexBy(data.outcome_reports, row => row.delivery_id),
    secondaryByDelivery: indexBy(data.secondary_reports, row => row.delivery_id),
    segmentsByDelivery: indexBy(data.video_segment_metrics, row => row.delivery_id),
    limitsByScope: indexBy(data.ad_limits, row => row.scope_id),
    testsByDelivery: indexBy(data.ab_tests, row => row.delivery_id),
    testsById: indexBy(data.ab_tests, row => row.comparison_id),
  };
}

// Build one evidence packet per delivery using only information visible on the decision date.
export function inspectDelivery(store, request, delivery) {
  if (!delivery || delivery.delivery_date > request.as_of) return null;
  const id = delivery.delivery_id;
  return {
    delivery,
    scope: store.scopeById.get(delivery.scope_id),
    ad: store.ads.get(delivery.ad_id),
    outcomes: [...latest(store.outcomesByDelivery.get(id) ?? [], request.as_of, row => row.event).values()],
    secondary: latest(store.secondaryByDelivery.get(id) ?? [], request.as_of, row => row.metric).get(request.secondary_metric),
    segments: [...latest(store.segmentsByDelivery.get(id) ?? [], request.as_of,
      row => pairKey(row.segment_start_ms, row.segment_end_ms)).values()],
  };
}

export function retrieve(store, request) {
  const scopes = store.scopesByCase.get(request.case_id) ?? [];
  const packets = scopes.flatMap(scope => store.deliveriesByScope.get(scope.scope_id) ?? [])
    .map(delivery => inspectDelivery(store, request, delivery)).filter(Boolean);
  const limits = scopes.flatMap(scope => store.limitsByScope.get(scope.scope_id) ?? []);
  const mentioned = [...new Set(request.question.match(/\bdelivery_\d+\b/g) ?? [])];
  const comparisonIds = [...new Set(packets.flatMap(packet =>
    (store.testsByDelivery.get(packet.delivery.delivery_id) ?? [])
      .filter(row => row.reported_on <= request.as_of).map(row => row.comparison_id)))];
  return {
    brief: store.briefs.get(request.campaign_id),
    scopes, packets, limits, mentioned,
    limitByPair: latest(limits, request.as_of, row => pairKey(row.scope_id, row.ad_id), 'effective_on'),
    comparisonIds,
  };
}
