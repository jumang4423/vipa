import { clock, day, digest, dump, iso, now, reportedAt, uid } from './util.js';

const fieldsByKind = {
  sleep: 'bedtime wake_time duration_hours quality waking_mood waking_body awakened',
  meditation: 'morning_minutes evening_minutes other_minutes focus clarity equanimity reaction',
  meal: 'type items skipped taste clarity satisfaction craving caffeine alcohol supplements',
  music: 'enjoyment detail immersion want_listen creative_motivation composed',
  sensitivity: 'sound light smell touch comfort intensity',
  mood: 'mood anxiety irritation boredom loneliness calm attachment reaction recovery_minutes idle_comfort urgency attention satisfaction stability',
  activity:
    'exercise walk outdoors sunlight_minutes social work_minutes creative_minutes sns_minutes ai_minutes offline_minutes spontaneous_thought',
  weight: '',
  steps: '',
  health: '',
};
const flags = new Set([
  'awakened',
  'skipped',
  'want_listen',
  'creative_motivation',
  'composed',
  'exercise',
  'walk',
  'outdoors',
  'social',
  'spontaneous_thought',
]);
const nutrients = ['kcal', 'p', 'f', 'c'];
const values = ['text', 'kg', 'ts', ...nutrients];
const clockPattern = /^([01]\d|2[0-3]):[0-5]\d$/;
const keyPattern = /^[A-Za-z0-9_.:-]{1,100}$/;
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const validText = (value, limit) =>
  typeof value === 'string' && value.trim().length > 0 && [...value].length <= limit;

function validDate(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith('0000')) return false;
  const parsed = Date.parse(date);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().startsWith(date);
}

// Only tool arguments can use the legacy observation envelope. Never decode raw reports.
function unpack(op) {
  const prefix = '[[vipa]]';
  if (typeof op.text !== 'string' || !op.text.trim().startsWith(prefix)) return op;
  const text = op.text.trim();
  if ([...text].length > 2000) throw new Error('observation envelope too long');
  let payload;
  try {
    payload = JSON.parse(text.slice(prefix.length));
  } catch {
    throw new Error('invalid observation JSON');
  }
  if (!object(payload) || 'id' in payload || 'rev' in payload)
    throw new Error('expected observation fields only');
  if (typeof payload.text === 'string' && payload.text.trimStart().startsWith(prefix))
    throw new Error('nested observation');
  const outer = Object.fromEntries(Object.entries(op).filter(([k, v]) => k !== 'text' && v != null));
  if (outer.kind === 'health' && 'kind' in payload) delete outer.kind;
  for (const [name, value] of Object.entries(outer)) {
    if (Object.hasOwn(payload, name) && dump(value) !== dump(payload[name]))
      throw new Error('conflicting observation fields');
  }
  return { ...outer, ...payload };
}

function validateEntry(entry) {
  const { kind, fields = {} } = entry;
  if (typeof kind !== 'string' || !Object.hasOwn(fieldsByKind, kind))
    throw new Error('invalid observation kind');
  if (kind === 'weight') {
    if (entry.kg == null) throw new Error('missing kg');
  } else if (!entry.text || entry.kg != null) {
    throw new Error('missing text or unexpected kg');
  }
  const allowed = fieldsByKind[kind].split(' ');
  let minutes = 0;
  for (const [name, value] of Object.entries(fields)) {
    if (!name || !allowed.includes(name)) throw new Error('unexpected attribute for this kind');
    let valid;
    if (flags.has(name)) valid = typeof value === 'boolean';
    else if (name.endsWith('_minutes') || name.endsWith('_hours')) {
      const max = name === 'duration_hours' ? 24 : name === 'recovery_minutes' ? Infinity : 1440;
      valid = Number.isFinite(value) && value >= 0 && value <= max;
      if (valid && kind === 'meditation') minutes += value;
    } else if (name === 'items') {
      valid =
        Array.isArray(value) &&
        value.length >= 1 &&
        value.length <= 50 &&
        value.every((item) => validText(item, 300));
    } else if (name === 'type') valid = ['breakfast', 'lunch', 'dinner', 'snack'].includes(value);
    else if (name === 'bedtime' || name === 'wake_time')
      valid = typeof value === 'string' && clockPattern.test(value);
    else valid = validText(value, 300);
    if (!valid) throw new Error('invalid value for ' + name);
  }
  if (kind === 'meditation' && minutes > 1440) throw new Error('meditation exceeds one day');
  const nutrition = nutrients.some((name) => entry[name] != null);
  if (kind !== 'meal' && nutrition) throw new Error('nutrition only for meals');
  if (fields.skipped && (nutrition || !fields.type || fields.items))
    throw new Error('skipped meals need a type and no food or nutrition');
}

function target(op) {
  if (typeof op.id !== 'string' || !keyPattern.test(op.id) || !Number.isSafeInteger(op.rev) || op.rev < 1)
    throw new Error('invalid record target');
  return { id: op.id, rev: op.rev };
}

// Envelope contents have not passed the outer tool schema. Restrict all edits here.
function observation(input, edit) {
  const op = unpack(input);
  const names = [...values, 'date', 'fields', 'estimated', ...(edit ? ['id', 'rev', 'clear'] : ['kind'])];
  if (Object.keys(op).some((name) => !names.includes(name)))
    throw new Error('unexpected observation property');
  const item = Object.fromEntries(
    names.map((name) => {
      const value = op[name] ?? null;
      return [name, typeof value === 'string' ? value.trim() : value];
    }),
  );
  if (edit) target(item);
  if (item.date != null && !validDate(item.date)) throw new Error('invalid observation date');
  if (item.ts != null && (typeof item.ts !== 'string' || !clockPattern.test(item.ts)))
    throw new Error('invalid time');
  if (item.text != null && !validText(item.text, 2000)) throw new Error('invalid observation text');
  if (item.kg != null && (!Number.isFinite(item.kg) || item.kg <= 0 || item.kg > 700))
    throw new Error('invalid kg');
  for (const name of nutrients) {
    const value = item[name];
    if (value == null) continue;
    if (
      !Number.isFinite(value) ||
      value < 0 ||
      (name === 'kcal' && (!Number.isInteger(value) || value > 50000))
    )
      throw new Error('invalid nutrient');
  }
  for (const list of [item.clear, item.estimated]) {
    if (
      list != null &&
      (!Array.isArray(list) ||
        list.length > 30 ||
        list.some((name) => typeof name !== 'string' || !keyPattern.test(name)))
    )
      throw new Error('invalid attribute list');
  }
  if (item.fields != null) {
    if (!object(item.fields) || Object.keys(item.fields).length > 25)
      throw new Error('invalid observation fields');
    const trim = (value) => (typeof value === 'string' ? value.trim() : value);
    item.fields = Object.fromEntries(
      Object.entries(item.fields)
        .filter(([, value]) => value != null)
        .map(([name, value]) => [name, Array.isArray(value) ? value.map(trim) : trim(value)]),
    );
  }
  for (const name of item.estimated ?? []) {
    if (!(values.includes(name) && item[name] != null) && !Object.hasOwn(item.fields ?? {}, name))
      throw new Error('estimate must refer to a supplied value');
  }
  return item;
}

function combine(op, previous) {
  const supplied = values.filter((name) => op[name] != null);
  const touched = new Set([...supplied, ...Object.keys(op.fields ?? {})]);
  const clear = new Set(op.clear ?? []);
  if (!touched.size && !clear.size && op.date == null) throw new Error('empty patch');
  const entry = { ...previous };
  if (op.kind != null) entry.kind = op.kind;
  for (const name of supplied) entry[name] = op[name];
  const merged = { ...previous.fields, ...op.fields };
  for (const name of clear) {
    if (touched.has(name)) throw new Error('cannot set and clear the same field');
    if (Object.hasOwn(merged, name)) delete merged[name];
    else if (nutrients.includes(name) && Object.hasOwn(entry, name)) delete entry[name];
    else throw new Error('clear only a recorded attribute or nutrient');
  }
  if (Object.keys(merged).length) entry.fields = merged;
  else delete entry.fields;
  const estimates = new Set(
    (previous.estimated ?? []).filter((name) => !touched.has(name) && !clear.has(name)),
  );
  for (const name of op.estimated ?? nutrients.filter((name) => touched.has(name))) estimates.add(name);
  if (estimates.size || op.estimated != null || previous.estimated != null)
    entry.estimated = [...estimates].sort();
  if (op.ts != null) delete entry.ts_source;
  validateEntry(entry);
  return entry;
}

function sourceFor(db, key, raw) {
  let at = now();
  let origin = 'dot';
  if (raw == null) {
    const message = db.one("SELECT text,ts FROM messages WHERE key=? AND role='user'", key);
    if (!message) return { at, source: null };
    at = reportedAt(key, message.ts);
    raw = message.text;
    origin = 'phone';
  } else if (!validText(raw, 8000)) throw new Error('missing Dot report');
  // Python datetime.isoformat() preserves six digits when the timestamp has a fraction.
  const reported_at = iso(at).replace(/\.\d{3}(?=\+)/, (ms) => ms + '000');
  return { at, source: { origin, raw, reported_at } };
}

function checkReport(source, date, at) {
  if (date > day(at)) throw new Error('future observations are not records');
  if (!source) return;
  const text = source.raw.normalize('NFKC').trim().toLowerCase();
  // A report with multiple sentences may contain both a question and a fact.
  if (/[。!?\n]|\.\s/.test(text.replace(/[。.!?]+$/u, ''))) return;
  // A single instruction about future entries is not itself an observation.
  const recurring = /^(?:毎回|今後|これから|いつも|今度から|(?:食事|睡眠)?の?記録[はをの]|書式|.{0,24}次から.{0,12}記録)/u.test(text);
  const standingNote = text.includes('メモして') && !/^いつも(?:より|と同じ|通り|どおり)/u.test(text);
  const preference =
    (recurring && (standingNote || /書き言葉|文体|書式|要点だけ|記録するよう|まとめて保存するよう|覚えて|忘れて|撤回|記憶して/u.test(text))) ||
    /^(?:メモリ[ーに]|覚えて|忘れて).*(?:記録|書式|好み)/u.test(text);
  if (preference && !/食べた|食べました|飲んだ|飲みました|寝た|寝ました|起きた|起きました/.test(text))
    throw new Error('a preference is not a report');
  const question = /(\?|ですか|ますか|ましたか|でしょうか)[。.!]*$/u.test(text);
  const requested =
    /記録して|残して|訂正して|消して|(?:please|can you|could you) (?:log|record|correct|delete)\b/.test(text);
  if (
    (question && !requested) ||
    /^(?:もし(?:も)?(?:[、, ]|.*(?:なら|たら|れば))|仮に|(?:what )?if\b|suppose\b)/.test(text)
  )
    throw new Error('a question or hypothetical is not a report');
  if (
    date === day(at) &&
    !text.includes('今日') &&
    /^(?:昔は|以前は|子供の頃|子どもの頃|昨日[は、, ]|一昨日|yesterday\b|i used to\b)/.test(text)
  )
    throw new Error('check the date of this past report');
}

function slots(entry) {
  const fields = entry.fields ?? {};
  if (entry.kind === 'meditation')
    return Object.keys(fields)
      .filter((k) => k.endsWith('_minutes'))
      .sort();
  return fields.type ? [fields.type] : [];
}

function checkDuplicate(db, date, entry) {
  const reported = slots(entry);
  const matches = db.all(
    `SELECT body FROM diary
    WHERE day=? AND deleted=0 AND id!=? AND json_extract(body,'$.kind')=?
    AND (json_extract(body,'$.text')=? OR json_extract(body,'$.kg')=?)`,
    date,
    entry.id,
    entry.kind,
    entry.text ?? null,
    entry.kg ?? null,
  );
  for (const row of matches) {
    const previous = slots(JSON.parse(row.body));
    if (!reported.length || !previous.length || reported.some((name) => previous.includes(name)))
      throw new Error('already recorded, update by id');
  }
}

function publicEntry({ source, correction, ...rest }) {
  return rest;
}

export function diary(db, date, includeSource = false) {
  const entries = db
    .all(
      `SELECT body,rev FROM diary WHERE day=? AND deleted=0
    ORDER BY json_extract(body,'$.ts'),rowid`,
      date,
    )
    .map(({ body, rev }) => {
      const entry = { ...JSON.parse(body), rev };
      return includeSource ? entry : publicEntry(entry);
    });
  const meals = entries.filter((e) => e.kind === 'meal' && !e.fields?.skipped);
  const known = meals.filter((e) => e.kcal != null);
  const kcal = known.length ? known.reduce((sum, e) => sum + e.kcal, 0) : null;
  return { date, entries, kcal, kcal_missing: meals.length - known.length };
}

function alarm({ at, text }) {
  const parsed =
    typeof at === 'string' &&
    at.match(
      /^(\d{4}-\d\d-\d\d)[Tt ]([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(?:\.(\d+))?)?([Zz]|[+-](?:[01]\d|2[0-3]):?[0-5]\d)$/,
    );
  if (!parsed || !validDate(parsed[1]) || !validText(text, 2000))
    throw new Error('future timestamp with offset required');
  const [, date, hour, minute, second = '00', fraction = '', offset] = parsed;
  const micros = fraction.slice(0, 6).padEnd(6, '0');
  const zone = /^[Zz]$|^[+-]00:?00$/.test(offset) ? 'Z' : offset.replace(/^([+-]\d\d)(\d\d)$/, '$1:$2');
  const instant =
    date + 'T' + hour + ':' + minute + ':' + second + (Number(micros) ? '.' + micros : '') + zone;
  return { at: instant, text: text.trim() };
}

// The caller wraps this in the same transaction as the policy check and optional reply.
export function apply(db, key, ops, raw = null) {
  const batch = {
    add: (ops.add ?? []).map((item) => observation(item, false)),
    update: (ops.update ?? []).map((item) => observation(item, true)),
    delete: (ops.delete ?? []).map(target),
    remind: (ops.remind ?? []).map(alarm),
  };
  if (batch.add.length > 15 || batch.update.length > 15 || batch.delete.length > 5 || batch.remind.length > 5)
    throw new Error('too many operations');
  if (raw != null && batch.remind.length) throw new Error('chat reports cannot create reminders');
  // Keep existing Python action receipts replayable after migration. Pydantic
  // declares these four properties as floats even when the owner supplied 6.
  const canonical = dump([batch, raw]).replace(/"(kg|p|f|c)":\d+(?=[,}])/g, (value) => value + '.0');
  const hash = digest(canonical);
  const old = db.one('SELECT hash,result FROM operations WHERE key=?', key);
  if (old) {
    if (old.hash !== hash) throw new Error('request already used');
    return JSON.parse(old.result).map(publicEntry);
  }
  const { at, source } = sourceFor(db, key, raw);
  const result = [];
  for (const op of batch.add) {
    const date = op.date ?? day(at);
    checkReport(source, date, at);
    const entry = combine(op, { id: uid() });
    if (!op.ts) {
      entry.ts = clock(at);
      entry.ts_source = 'reported_at';
    }
    if (source) entry.source = source;
    checkDuplicate(db, date, entry);
    db.run('INSERT INTO diary(id,day,body) VALUES(?,?,?)', entry.id, date, dump(entry));
    result.push({ ...publicEntry(entry), rev: 1, date });
  }
  for (const [changes, deleting] of [
    [batch.update, false],
    [batch.delete, true],
  ]) {
    for (const op of changes) {
      const row = db.one('SELECT day,body FROM diary WHERE id=? AND rev=? AND deleted=0', op.id, op.rev);
      if (!row) throw new Error('missing or stale record');
      const date = op.date ?? row.day;
      checkReport(source, date, at);
      const previous = JSON.parse(row.body);
      const entry = deleting ? previous : combine(op, previous);
      if (
        !deleting &&
        (date !== row.day || op.text || op.kg != null || dump(slots(entry)) !== dump(slots(previous)))
      )
        checkDuplicate(db, date, entry);
      if (source) entry.correction = source;
      db.run(
        'UPDATE diary SET rev=rev+1,body=?,deleted=?,day=? WHERE id=?',
        dump(entry),
        Number(deleting),
        date,
        op.id,
      );
      result.push({ ...publicEntry(entry), rev: op.rev + 1, deleted: deleting, date });
    }
  }
  for (const [i, reminder] of batch.remind.entries()) {
    const timestamp = Date.parse(reminder.at);
    if (!(timestamp > now())) throw new Error('future timestamp with offset required');
    db.run('INSERT INTO alarms(key,at,text) VALUES(?,?,?)', key + ':' + i, timestamp / 1000, reminder.text);
    result.push(reminder);
  }
  if (!result.length) throw new Error('empty action');
  db.run('INSERT INTO operations VALUES(?,?,?)', key, hash, dump(result));
  return result;
}
