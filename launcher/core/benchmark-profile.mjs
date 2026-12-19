import data from './benchmark-data.json' with { type: 'json' };
import { family } from './benchmarks.mjs';

const profiles = new Map();

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Compare only within a metric. Missing values are unknown, even when another
// version of the model has results. Ties split the point with each peer.
function relative(scores, index) {
  let wins = 0, peers = 0;
  scores.forEach((v, i) => {
    if (i === index || v == null) return;
    peers++;
    if (scores[index] > v) wins++;
    else if (scores[index] === v) wins += 0.5;
  });
  return peers < 3 ? null : wins * 100 / peers;
}

function aggregate(area, rows) {
  const ranked = rows.filter(r => r.rank != null);
  const families = Object.values(Object.groupBy(ranked, r => r.family));
  // One vote per family. Multiple levels, subscales or copies from one
  // publisher cannot outvote another publisher or an unrelated benchmark.
  const votes = families.map(group => median(
    Object.values(Object.groupBy(group, r => r.publisher)).map(items => median(items.map(r => r.rank)))
  ));
  return {
    area, rows, rank: votes.length ? Math.round(median(votes)) : null,
    families: votes.length, sources: new Set(ranked.map(r => r.publisher)).size,
  };
}

export function buildProfile(panel, model) {
  const index = panel.models.indexOf(model);
  if (index < 0) return null;
  const rows = [];
  for (const metric of panel.metrics) {
    const score = metric.scores[index];
    if (score == null) continue;
    const source = panel.sources[metric.source];
    const column = value => Array.isArray(value) ? value[index] : value;
    rows.push({
      area: metric.area, test: metric.test, family: metric.family, score, unit: metric.unit,
      effort: column(metric.effort), publisher: source.name, url: column(source.url),
      date: source.asOf ?? panel.asOf, file: metric.file, attribution: source.attribution,
      compared: metric.scores.filter(v => v != null).length,
      rank: metric.reference ? null : relative(metric.scores, index),
    });
  }
  const areas = Object.entries(Object.groupBy(rows, r => r.area))
    .map(([area, entries]) => aggregate(area, entries))
    .sort((a, b) => (b.rank ?? -1) - (a.rank ?? -1) || b.families - a.families);
  const supported = areas.filter(a => a.families >= 3 && a.sources >= 2);
  for (const a of supported.filter(a => a.rank >= 70).slice(0, 2)) a.signal = '+';
  const weak = supported.at(-1);
  if (weak && weak.rank <= 30) weak.signal = '-';
  return {
    asOf: panel.asOf, families: new Set(rows.map(r => r.family)).size,
    sources: new Set(rows.map(r => r.publisher)).size, areas, supported,
  };
}

export function benchmarkProfile(model) {
  // Antigravity appends the effort to Neon. Never guess from a model prefix,
  // display name, provider alias or a quantization suffix.
  const id = family(model, 'antigravity');
  if (!data.models.includes(id)) return null;
  if (!profiles.has(id)) profiles.set(id, buildProfile(data, id));
  return profiles.get(id);
}

function supported(model, routes) {
  // A short profile alias may resolve to a different provider or local model.
  const id = family(model, 'antigravity');
  if (routes?.some(r => family(r.model, r.agent) !== id)) return [];
  return benchmarkProfile(id)?.supported ?? [];
}

export function publicHint(model, routes) {
  return supported(model, routes).filter(a => a.signal).map(a => a.signal + a.area).join(' ');
}

export function publicSummary(model, routes) {
  const areas = supported(model, routes);
  if (!areas.length) return undefined;
  return {
    asOf: data.asOf,
    medianPeerWinPct: Object.fromEntries(areas.map(a => [a.area, a.rank])),
    families: Object.fromEntries(areas.map(a => [a.area, a.families])),
  };
}
