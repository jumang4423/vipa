// Descriptive JST reviews. Never infer sentiment or fill in a missing day.
import { shift } from './util.js';

const levels = ['very_low', 'low', 'neutral', 'high', 'very_high'];
const sessions = ['morning_minutes', 'evening_minutes', 'other_minutes'];
const pairs = [
  ['sleep.duration_hours', 'music.enjoyment'],
  ['sleep.quality', 'mood.mood'],
  ['meditation.logged_minutes', 'meditation.equanimity'],
  ['meditation.logged_minutes', 'music.creative_motivation'],
  ['activity.exercise', 'mood.mood'],
  ['activity.sns_minutes', 'mood.attention'],
  ['activity.ai_minutes', 'activity.spontaneous_thought'],
  ['activity.ai_minutes', 'music.creative_motivation'],
  ['activity.social', 'mood.mood'],
  ['activity.offline_minutes', 'mood.satisfaction'],
  ['sensitivity.intensity', 'mood.stability'],
];
const method =
  'Descriptive only. Estimates, mixed readings and missing fields are excluded. ' +
  'High means explicit high/very_high or true. Durations use reported values only. ' +
  'Meditation sums reported slots, which may be incomplete. Pair counts are same-day ' +
  'and next-calendar-day respectively. Contrasts require 12 paired days and at least ' +
  '5 per group. Split the first field at its paired median or high vs other explicit answers. ' +
  'Compare the second field in both groups, checking missing outcomes separately. ' +
  'Food counts use same-meal satisfaction on distinct days. Selective reporting, ' +
  'different coverage, overlapping windows and confounders can explain differences. ' +
  'Report contrary and null results. No causal or medical conclusions.';

const normalize = (text) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replaceAll('ß', 'ss')
    .replaceAll('ς', 'σ')
    .trim()
    .replace(/\s+/gu, ' ');
const sum = (values) => values.reduce((total, value) => total + value, 0);
const counts = (values) => ({ days: values.length, high_or_true: sum(values) });
const dayIndex = (date) => Date.parse(date) / 86400000;

function addValue(map, key, value) {
  if (!map.has(key)) map.set(key, new Set());
  map.get(key).add(value);
}

function uniqueValues(map) {
  return Object.fromEntries(
    [...map]
      .filter(([, values]) => values.size === 1)
      .map(([name, values]) => [name, values.values().next().value]),
  );
}

function summarize(rows, daily) {
  const kinds = new Set(),
    fields = new Map(),
    foods = new Map();
  const notes = {},
    seen = new Map(),
    duplicates = [];
  let excluded = 0;
  for (const row of rows) {
    const entry = JSON.parse(row.body);
    const { kind } = entry;
    kinds.add(kind);
    const estimates = new Set(entry.estimated ?? []);
    excluded += estimates.size;
    const values = Object.fromEntries(
      Object.entries(entry.fields ?? {}).filter(([name, value]) => !estimates.has(name) && value != null),
    );
    for (const [name, value] of Object.entries(values)) {
      if (typeof value !== 'object') addValue(fields, kind + '.' + name, value);
    }
    if (kind === 'meal' && !values.skipped && levels.includes(values.satisfaction)) {
      for (const item of values.items ?? []) addValue(foods, normalize(item), values.satisfaction);
    }
    if (!daily) continue;
    const text = entry.text ?? '';
    if (text) {
      (notes[kind] ??= []).push({
        id: row.id,
        rev: row.rev,
        ts: entry.ts ?? null,
        ts_source: entry.ts_source ?? null,
        estimated: [...estimates].sort(),
        excerpt: [...text].slice(0, 160).join(''),
      });
    }
    const observed = normalize(text) || entry.kg;
    if (observed != null) {
      const key = JSON.stringify([kind, observed, values.type, sessions.filter((name) => name in values)]);
      if (seen.has(key)) duplicates.push([seen.get(key), row.id]);
      seen.set(key, row.id);
    }
  }
  const mixed = [...fields.keys()].filter((name) => fields.get(name).size > 1).sort();
  const signals = uniqueValues(fields);
  const slots = sessions.map((name) => 'meditation.' + name);
  const minutes = slots.filter((name) => name in signals).map((name) => signals[name]);
  if (minutes.length && !slots.some((name) => mixed.includes(name)) && sum(minutes) <= 1440)
    signals['meditation.logged_minutes'] = sum(minutes);
  return {
    kinds: [...kinds].sort(),
    signals,
    estimates_excluded: excluded,
    foods: uniqueValues(foods),
    notes,
    possible_duplicates: duplicates,
    multiple_values: mixed,
  };
}

function measure(value) {
  if (levels.includes(value)) return value === 'high' || value === 'very_high';
  return typeof value === 'boolean' || Number.isFinite(value) ? value : null;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function contrast(points) {
  const xs = points.filter(([, y]) => y != null).map(([x]) => x);
  if (xs.length < 12) return null;
  const result = {};
  let groups = points;
  if (typeof xs[0] !== 'boolean') {
    const middle = median(xs);
    // Keep ties together, even if this leaves too few samples in a group.
    const inclusive = xs.filter((x) => x < middle).length > xs.filter((x) => x > middle).length;
    groups = points.map(([x, y]) => [inclusive ? x >= middle : x > middle, y]);
    result[inclusive ? 'at_least' : 'above'] = middle;
  }
  for (const [name, upper] of [
    ['upper', true],
    ['lower', false],
  ]) {
    const values = groups.filter(([high]) => high === upper).map(([, y]) => y);
    const observed = values.filter((y) => y != null);
    if (observed.length < 5) return null;
    result[name] = counts(observed);
    if (values.length > observed.length) result[name].missing_outcomes = values.length - observed.length;
  }
  return result;
}

function associations(data, end) {
  const result = {};
  for (const [x, y] of pairs) {
    const pair = { paired_days: [] };
    for (const lag of [0, 1]) {
      const points = [];
      for (const [index, signals] of data) {
        if (x in signals && index + lag <= end) points.push([signals[x], data.get(index + lag)?.[y]]);
      }
      pair.paired_days.push(points.filter(([, value]) => value != null).length);
      const split = contrast(points);
      if (split) pair[lag ? 'next_day' : 'same_day'] = split;
    }
    result[x + ' × ' + y] = pair;
  }
  return result;
}

function windowSummary(days, start, end, analyze = false) {
  const byKind = {},
    observations = {},
    foodDays = new Map(),
    data = new Map();
  let excluded = 0;
  for (const [date, record] of days) {
    if (date < start || date > end) continue;
    for (const kind of record.kinds) byKind[kind] = (byKind[kind] ?? 0) + 1;
    excluded += record.estimates_excluded;
    const measured = {};
    for (const [name, raw] of Object.entries(record.signals)) {
      const value = measure(raw);
      if (value == null) continue;
      measured[name] = value;
      (observations[name] ??= []).push(value);
    }
    data.set(dayIndex(date), measured);
    for (const [item, value] of Object.entries(record.foods)) {
      if (!foodDays.has(item)) foodDays.set(item, []);
      foodDays.get(item).push(measure(value));
    }
  }
  const summary = {};
  for (const name of Object.keys(observations).sort()) {
    const values = observations[name];
    summary[name] =
      typeof values[0] === 'boolean' ? counts(values) : { days: values.length, median: median(values) };
  }
  // Select common foods by coverage only. A day can mention more than one food.
  const common = [...foodDays.keys()]
    .filter((k) => foodDays.get(k).length >= 5)
    .sort((a, b) => foodDays.get(b).length - foodDays.get(a).length || (a < b ? -1 : a > b ? 1 : 0));
  const meals = Object.fromEntries(common.slice(0, 6).map((item) => [item, counts(foodDays.get(item))]));
  const result = {
    start,
    end,
    days: dayIndex(end) - dayIndex(start) + 1,
    logged_days: data.size,
    days_by_kind: byKind,
    estimates_excluded: excluded,
    observations: summary,
    meal_satisfaction_by_item: meals,
  };
  if (analyze) result.associations = associations(data, dayIndex(end));
  return result;
}

function weeklyShift(days, end) {
  for (const field of ['music.enjoyment', 'music.creative_motivation']) {
    const weeks = [[], [], []];
    for (const [date, record] of days) {
      const week = Math.floor((dayIndex(end) - dayIndex(date)) / 7);
      const value = measure(record.signals[field]);
      if (week < 3 && value != null) weeks[week].push(value);
    }
    if (weeks.some((week) => week.length < 6)) continue;
    const [recent, prev, earlier] = weeks.map((week) => sum(week) / week.length);
    if (recent - Math.max(prev, earlier) >= 0.6 || Math.min(prev, earlier) - recent >= 0.6)
      return { field, recent: counts(weeks[0]), previous: counts([...weeks[1], ...weeks[2]]) };
  }
  return null;
}

export function highlight(result) {
  if (result.period !== 'weekly' || !result.shift) return null;
  const { field, recent, previous } = result.shift;
  const label = field === 'music.enjoyment' ? '音楽がとても心地よかった' : '自然に作曲したくなった';
  return (
    label +
    'との記録は、この7日間で' +
    recent.days +
    '日中' +
    recent.high_or_true +
    '日、' +
    'その前の14日間で' +
    previous.days +
    '日中' +
    previous.high_or_true +
    '日でした。'
  );
}

export function report(db, period, end) {
  if (!['daily', 'weekly', 'monthly'].includes(period)) throw new Error('Unknown review period');
  const first = '0001-01-01';
  if (
    !/^\d{4}-\d\d-\d\d$/.test(end) ||
    !Number.isFinite(Date.parse(end)) ||
    shift(end, 0) !== end ||
    end < first
  )
    throw new Error('Invalid review date');
  if (period !== 'daily' && dayIndex(end) - dayIndex(first) < (period === 'monthly' ? 89 : 13))
    throw new Error('Review date does not fit the requested period');
  const rows = db.all(
    `SELECT day,id,rev,body FROM diary WHERE deleted=0 AND day BETWEEN ? AND ?
    ORDER BY day,json_extract(body,'$.ts'),rowid`,
    period === 'daily' ? end : first,
    end,
  );
  if (period === 'daily') return { period, end, ...summarize(rows, true) };
  const days = new Map();
  for (let i = 0; i < rows.length;) {
    const start = i,
      date = rows[i].day;
    while (i < rows.length && rows[i].day === date) i++;
    days.set(date, summarize(rows.slice(start, i), false));
  }
  const earliest = rows[0]?.day;
  if (period === 'weekly') {
    const start = shift(end, -6),
      previousEnd = shift(end, -7);
    const windows = {
      recent: windowSummary(days, start, end),
      previous: windowSummary(days, shift(end, -13), previousEnd),
      prior: earliest < start ? windowSummary(days, earliest, previousEnd) : null,
    };
    return { period, end, method, windows, shift: weeklyShift(days, end) };
  }
  const windows = {
    last_30: windowSummary(days, shift(end, -29), end, true),
    last_90: windowSummary(days, shift(end, -89), end, true),
    all: earliest ? windowSummary(days, earliest, end, true) : null,
  };
  return { period, end, method, windows };
}
