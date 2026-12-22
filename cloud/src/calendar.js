// Per-feed Google Calendar cache. A failed refresh must never borrow another feed's data.
import ICAL from 'ical.js';
import { clock, day, digest, iso, now } from './util.js';

const HOUR = 3_600_000;
const DAY = HOUR * 24;
const JST = HOUR * 9;
const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

// Keep recurring meetings in local wall time until after expansion. An iCal feed
// need not include VTIMEZONE definitions for its IANA timezone identifiers.
function toMillis(value, zone, formats) {
  if (value.endsWith('Z')) return Date.parse(value);
  const wall = Date.parse(value.length === 10 ? value + 'T00:00:00Z' : value + 'Z');
  if (!Number.isFinite(wall)) throw new Error('Invalid calendar date');
  if (!zone || zone === 'Asia/Tokyo' || value.length === 10) return wall - JST;
  if (!formats.has(zone)) {
    formats.set(
      zone,
      new Intl.DateTimeFormat('en-GB', {
        timeZone: zone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hourCycle: 'h23',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      }),
    );
  }
  let guess = wall;
  for (let i = 0; i < 2; i++) {
    const parts = Object.fromEntries(
      formats
        .get(zone)
        .formatToParts(guess)
        .map((p) => [p.type, p.value]),
    );
    const local = Date.UTC(
      +parts.year,
      parts.month - 1,
      +parts.day,
      +parts.hour,
      +parts.minute,
      +parts.second,
    );
    if (local === wall) break;
    guess += wall - local;
  }
  return guess;
}

function occurrences(props, formats, from, until, overrides, result) {
  const prop = (key) => props.find((p) => p[0] === key);
  const start = prop('dtstart');
  if (!start || prop('status')?.[3]?.toUpperCase() === 'CANCELLED') return;
  const end = prop('dtend');
  const zone = start[1].tzid;
  const millis = (value, tz = zone) => toMillis(value, tz, formats);
  const first = millis(start[3]);
  if (first >= until) return;
  const duration = end ? millis(end[3], end[1].tzid) - first : 0;
  const uid = prop('uid')?.[3] ?? null;
  const title = (prop('summary')?.[3] || '').replace(/[\r\n]+/g, ' ').trim() || '(no title)';
  const location = (prop('location')?.[3] || '').replace(/[\r\n]+/g, ' ').trim();
  const add = (at) => {
    if (at < until && at + duration > from) {
      result.push({
        uid,
        start: iso(at),
        end: iso(at + duration),
        all_day: start[2] === 'date',
        summary: title,
        location,
      });
    }
  };
  const rule = prop('rrule')?.[3];
  if (!rule) return add(first);

  const skip = new Set(overrides.get(uid));
  for (const field of props) {
    if (field[0] !== 'exdate') continue;
    for (const value of field.slice(3)) skip.add(millis(value, field[1].tzid));
  }
  // Compare a UTC UNTIL with the actual instant, not with the floating wall time.
  const { until: last, ...parts } = rule;
  const lastMs = last ? millis(last) : Infinity;
  if (lastMs + duration <= from) return;
  const iter = ICAL.Recur.fromData(parts).iterator(ICAL.Time.fromString(start[3]));
  // Bound pathological rules on imported calendars.
  for (let i = 0; i < 50_000; i++) {
    const step = iter.next();
    if (!step) break;
    const at = millis(step.toString());
    if (at >= until || at > lastMs) break;
    if (!skip.has(at)) add(at);
  }
}

// The Google export contains years of history. Avoid constructing a jCal
// object graph for old one-off meetings. Allow a full day for zone offsets,
// and always retain recurrence rules and exceptions, including cancellations.
function candidates(body, from, until) {
  const date = (ms) => new Date(ms).toISOString().slice(0, 10).replaceAll('-', '');
  const earliest = date(from - DAY);
  const latest = date(until + DAY);
  const blocks = body.split(/^BEGIN:VEVENT\r?$/im);
  if (blocks.length === 1) return body;
  const parts = ['BEGIN:VCALENDAR'];
  for (const block of blocks.slice(1)) {
    const stop = block.search(/^END:VEVENT\r?$/im);
    if (stop < 0) throw new Error('Incomplete calendar event');
    const fields = block.slice(0, stop);
    if (!/^(?:RRULE|RECURRENCE-ID|RDATE)[;:]/im.test(fields)) {
      const start = fields.match(/^DTSTART(?:;[^\r\n:]*)?:(\d{8})/im)?.[1];
      const end = fields.match(/^DTEND(?:;[^\r\n:]*)?:(\d{8})/im)?.[1] ?? start;
      if (start > latest || end < earliest) continue;
    }
    parts.push('BEGIN:VEVENT' + fields + 'END:VEVENT');
  }
  parts.push('END:VCALENDAR');
  return parts.join('\r\n');
}

function expand(body, from, until) {
  const parsed = ICAL.parse(candidates(body, from, until));
  if (parsed[0] !== 'vcalendar') throw new Error('Invalid calendar');
  const events = parsed[2].filter((e) => e[0] === 'vevent').map((e) => e[1]);
  const overrides = new Map();
  const formats = new Map();
  const result = [];
  // A moved or cancelled occurrence replaces the original at RECURRENCE-ID.
  for (const fields of events) {
    const rid = fields.find((p) => p[0] === 'recurrence-id');
    const uid = fields.find((p) => p[0] === 'uid')?.[3];
    if (!rid || !uid) continue;
    if (!overrides.has(uid)) overrides.set(uid, new Set());
    overrides.get(uid).add(toMillis(rid[3], rid[1].tzid, formats));
  }
  for (const fields of events) occurrences(fields, formats, from, until, overrides, result);
  return result;
}

async function download(url) {
  const target = new URL(url);
  if (
    target.origin !== 'https://calendar.google.com' ||
    target.username ||
    target.password ||
    !target.pathname.startsWith('/calendar/ical/')
  )
    throw new Error('Invalid calendar source');
  const response = await fetch(target, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error('Calendar unavailable');
  const body = (await response.text()).trim();
  if (!body.startsWith('BEGIN:VCALENDAR') || !body.endsWith('END:VCALENDAR')) {
    throw new Error('Incomplete calendar');
  }
  return body;
}

export async function refreshCalendar(db, urls, names = []) {
  if (!urls.length) return;
  const labels = urls.map((_, i) =>
    names[i] ? names[i].toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'me' : i ? 'cal' + (i + 1) : 'me',
  );
  // Never log an upstream exception: URLs contain the owner's private iCal credentials.
  const bodies = await Promise.all(urls.map((url) => download(url).catch(() => null)));
  const prior = db.get('calendar');
  const at = now();
  const from = Date.parse(day(at) + 'T00:00:00+09:00');
  const horizon = at + 7 * DAY;
  const changed = [];
  const feeds = urls.map((url, index) => {
    const source = digest(url);
    let old = prior?.feeds?.[index]?.source === source ? prior.feeds[index] : null;
    if (!old && prior?.sources?.[index] === source) {
      // Legacy now.json only knows when the plan was built. Its raw ICS cache
      // can seed offline alarms, but cannot establish freshness for quick reads.
      const instances = prior.events.filter((e) => (e.feed ?? 0) === index);
      old = { source, instances, at: null, until: 0 };
    }
    const key = 'ical:' + index;
    const body = bodies[index];
    // Ignore Google's volatile export stamps. Keep a spare day of expanded
    // occurrences so identical feeds need no parsing or raw-cache I/O on most runs.
    const hash = body ? digest(body.replace(/^DTSTAMP:[^\r\n]*/gm, '')) : old?.hash;
    if (old && old.hash === hash && old.from <= from && old.until >= horizon)
      return body ? { ...old, at } : old;
    const raw = body ?? (old && db.get(key));
    if (!raw) return old;
    const until = horizon + DAY;
    try {
      const instances = expand(raw, from, until);
      if (body && old?.hash !== hash) changed.push([key, body]);
      return { source, hash, at: body ? at : old.at, from, until, instances };
    } catch {
      return old;
    }
  });
  const seen = new Set();
  const events = [];
  for (const [feed, cache] of feeds.entries()) {
    for (const event of cache?.instances ?? []) {
      if (Date.parse(event.end) <= from || Date.parse(event.start) >= horizon) continue;
      const key = eventKey(event);
      if (seen.has(key)) continue;
      seen.add(key);
      events.push({ ...event, feed, name: labels[feed] });
    }
  }
  events.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  db.transaction(() => {
    for (const [key, body] of changed) db.set(key, body);
    db.set('calendar', { updated: iso(at), events, names: labels, feeds });
  });
}

export function eventKey(event) {
  return 'event:' + (event.uid || event.summary) + '@' + event.start;
}

export function eventText(event) {
  return (
    event.start.slice(11, 16) +
    ' ' +
    (event.summary || 'Event') +
    (event.location ? ' ' + Array.from(event.location).slice(0, 24).join('') : '')
  );
}

export function calendarAlerts(db) {
  const at = now();
  const events = db.get('calendar')?.events;
  if (!Array.isArray(events)) return;
  const ledger = db.get('notified', {});
  let changed = false;
  for (const event of events) {
    const left = Date.parse(event.start) - at;
    if (event.all_day || !(left >= 0 && left <= HOUR / 2)) continue;
    const key = eventKey(event);
    const id = key.slice('event:'.length);
    if (Object.hasOwn(ledger, id)) continue;
    db.post(key, 'assistant', eventText(event));
    ledger[id] = iso(at);
    changed = true;
  }
  if (changed) db.set('notified', ledger);
}

export function schedule(db, date, calendar = db.get('calendar', { events: [] })) {
  let result = db.get('routine');
  if (!Array.isArray(result?.items) || !result.items.every((item) => typeof item?.at === 'string')) {
    result = { items: [], routine_status: 'unavailable' };
  }
  if (
    !Array.isArray(calendar?.events) ||
    calendar.feeds?.some((feed) => !feed?.at || now() - feed.at > 900_000)
  ) {
    result.calendar_status = 'unavailable';
  }
  for (const e of Array.isArray(calendar?.events) ? calendar.events : []) {
    if (e.start.slice(0, 10) !== date || e.all_day) continue;
    const second = e.feed === 1 || (e.feed == null && e.name && e.name === calendar.names?.[1]);
    result.items.push({
      at: e.start.slice(11, 16),
      until: e.end.slice(0, 10) === date ? e.end.slice(11, 16) : '24:00',
      title: e.summary,
      note: e.location ?? '',
      cal: true,
      src: e.name ?? 'me',
      accent: second ? 'orange' : 'blue',
    });
  }
  result.items.sort((a, b) => a.at.localeCompare(b.at));
  return result;
}

export function quiet(ms, routine) {
  if (!Array.isArray(routine?.quiet_hours)) return false;
  const time = clock(ms);
  return routine.quiet_hours.some((pair) => {
    if (
      !Array.isArray(pair) ||
      pair.length !== 2 ||
      !pair.every((x) => typeof x === 'string' && TIME.test(x))
    )
      return false;
    const [start, end] = pair;
    return start <= end ? start <= time && time < end : time >= start || time < end;
  });
}
