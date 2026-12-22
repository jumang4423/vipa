import { queueTask, chatTask, chatTaskStatus, writable } from './task-actions.js';
import tools from '../generated/tools.json' with { type: 'json' };
import schema from '../generated/validate.cjs';
import { day, shift, dump, HttpError } from './util.js';
import { valid } from './auth.js';
import { timetable } from './rail.js';
import { events, replyGuide } from './events.js';
import { fetchPolicy, photoPrefixes, requirePolicy } from './policy.js';
import { diary, apply } from './diary.js';
import { report } from './reviews.js';
import { notify, schedule as settings, configure } from './checkins.js';
import { save } from './sync.js';
import { schedule } from './calendar.js';
import { readTasks } from './tasks-sync.js';
import { tasks } from './tasks.js';
import { compact } from './media.js';
import { getPhoto, openRequestPhoto, finish } from './messages.js';

const block = (object) => ({ type: 'text', text: dump(object) });
const image = (jpeg) => ({
  type: 'image',
  mimeType: 'image/jpeg',
  data: Buffer.from(jpeg).toString('base64'),
});
function reply(db, key, text, photo = null, source = null, overlay = null) {
  const seq = finish(db, key, text);
  if (photo) {
    db.run('INSERT INTO photos VALUES(?,?)', seq, photo);
    if (source) db.run('INSERT INTO photo_sources VALUES(?,?,?)', seq, source, overlay);
  }
  return 'queued';
}

// Only explicit attachments from public static asset paths. Never follow redirects
// or forward headers from the authenticated MCP request.
async function publicPhoto(url) {
  if (
    !photoPrefixes.some((prefix) => url.startsWith(prefix)) ||
    !/\.(?:png|jpe?g|webp)$/i.test(url) ||
    /[?#\\]|%(?:2f|5c|25)/i.test(url) ||
    new URL(url).href !== url
  )
    throw new Error('Unsupported photo URL');
  try {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(8000) });
    const limit = 2_000_000;
    if (
      response.status !== 200 ||
      !/^image\/(?:jpeg|png|webp)(?:;|$)/i.test(response.headers.get('content-type') || '') ||
      Number(response.headers.get('content-length')) > limit
    ) {
      await response.body?.cancel();
      throw new Error();
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > limit) throw new Error();
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, size);
  } catch {
    throw new Error('Public photo download failed');
  }
}

async function sendReply(db, p) {
  const id = p.request_id;
  const validate = () => requirePolicy(db, id, false, p.policy_receipt);
  const row = validate();
  let source = p.photo_id,
    text = p.text,
    overlay = null;
  const marker = text.match(/^\[\[(photo|story|story-text|story-top):([a-z0-9-]{16,64})\]\]/);
  const remote = text.match(/^\[\[photo-url:([^\s\]]{1,2048})\]\]/);
  if (remote) {
    if (source || p.photo_base64) throw new Error('Choose one photo');
    text = text.slice(remote[0].length).trim() || 'Photo';
  } else if (marker) {
    source = marker[2];
    if (
      p.photo_id ||
      p.photo_base64 ||
      !db.one(
        "SELECT 1 FROM messages WHERE key=? AND role='user' AND seq<=? AND epoch=?",
        source,
        row.seq,
        row.epoch,
      )
    )
      throw new Error('Use one current or earlier phone upload');
    text = text.slice(marker[0].length).trim();
    if (marker[1].startsWith('story-')) {
      if (!text || [...text].length > 200) throw new Error('Supply 1–200 characters for the Story overlay');
      overlay = text;
      text = 'Story preview';
    }
    text ||= marker[1] === 'photo' ? 'Photo' : 'Story preview';
  } else if (/^\[\[(?:photo(?:-url)?:|story[:\-])/.test(text)) throw new Error('Invalid photo ID');
  if (
    source &&
    !db.one('SELECT 1 FROM messages WHERE key=? AND seq<=? AND epoch=?', source, row.seq, row.epoch)
  )
    throw new Error('Invalid photo ID');
  if (source && p.photo_base64) throw new Error('Choose one photo');
  let photo = null;
  if (remote || source || p.photo_base64) {
    const input = remote
      ? await publicPhoto(remote[1])
      : source
        ? getPhoto(db, source)
        : Buffer.from(p.photo_base64, 'base64');
    if (p.photo_base64 && input.toString('base64') !== p.photo_base64) throw new Error('Invalid photo');
    try {
      photo = await compact(input, 480, 24000, {
        story: marker?.[1].startsWith('story') ?? false,
        text: overlay ?? '',
        top: marker?.[1] === 'story-top',
      });
    } catch {
      throw new Error('Invalid photo');
    }
  }
  return db.transaction(() => {
    validate();
    return reply(db, id, photo ? text : timetable(text), photo, source, overlay);
  });
}

function query(db, name, p) {
  const key = p.request_id;
  switch (name) {
    case 'vipa_day':
      return diary(db, p.date ?? day(), p.include_source);
    case 'vipa_history':
      return Array.from({ length: p.days ?? 7 }, (_, i) => diary(db, shift(p.end ?? day(), -i)));
    case 'vipa_review': {
      const end = p.end ?? day();
      if (end > day()) throw new Error('Review ends in the future');
      const cache = db.one('SELECT body FROM review_cache WHERE period=? AND day=?', p.period, end);
      return cache ? JSON.parse(cache.body) : report(db, p.period, end);
    }
    case 'vipa_schedule':
      return settings(db);
    case 'vipa_set_review':
      requirePolicy(db, key, true);
      return configure(db, p);
    case 'vipa_sync_schedule':
      return save(db, p);
    case 'vipa_notify':
      requirePolicy(db, key, true);
      return notify(db, p);
    case 'vipa_chat_record':
      requirePolicy(db, key, true);
      return apply(db, key, p, p.raw);
    case 'vipa_chat_task_status':
      return chatTaskStatus(db, key);
    case 'vipa_chat_task':
      requirePolicy(db, key, true);
      return chatTask(db, p, readTasks(db));
    case 'vipa_task': {
      const row = requirePolicy(db, key, false, p.policy_receipt);
      return queueTask(db, row, p, readTasks(db));
    }
    case 'vipa_record': {
      requirePolicy(db, key, false, p.policy_receipt);
      const records = apply(db, key, p);
      if (p.reply != null) return { records, reply: reply(db, key, p.reply) };
      return records;
    }
    default:
      throw new Error('Invalid tool');
  }
}

// Report only allowlisted schema paths. Never echo an unknown field name, value or receipt.
function recordInputError(error) {
  const path = error?.instancePath ?? '';
  const field = path.match(/^\/(add|update)\/\d+\/(kcal|ts|date|estimated|fields|kind|text)(?:\/|$)/)?.[2];
  const hints = {
    kcal: 'Use a numeric integer without units',
    ts: 'Omit report time or use HH:MM in Japan',
    date: 'Use YYYY-MM-DD or omit the current date',
    estimated: 'Use an array of supplied field names',
    fields: 'Use an object with allowed attributes only',
    kind: 'Use a supported observation kind',
    text: 'Use a nonempty plain string',
  };
  const hint = field ? field + '. ' + hints[field] :
    path === '/policy_receipt' ? 'receipt. Read vipa_criteria with this request ID and omit the receipt' :
    'arguments. Check the batch schema and use only supported properties';
  return new Error('Rejected before write. Invalid ' + hint);
}

export async function callTool(db, env, name, args = {}) {
  if (!Object.hasOwn(schema, name)) throw new Error('Invalid arguments');
  if (!schema[name](args)) {
    if (name === 'vipa_record') throw recordInputError(schema[name].errors?.[0]);
    throw new Error('Invalid arguments');
  }
  if (args.text != null) {
    args.text = args.text.trim();
    if (!args.text) throw new Error('Missing text');
  }
  if (args.evidence != null && !args.evidence.trim()) throw new Error('Missing evidence');
  if (args.reply != null && !args.reply.trim()) throw new Error('Missing reply');
  const id = args.request_id;
  if (id?.startsWith('sos-') && name !== 'vipa_criteria') {
    if (name !== 'vipa_reply' || args.photo_id || args.photo_base64) throw new Error('SOS accepts text replies only');
    return db.transaction(() => {
      requirePolicy(db, id, false, args.policy_receipt);
      db.run('UPDATE sos_requests SET answer=? WHERE key=?', args.text, id);
      return [block('queued')];
    });
  }
  if (name === 'vipa_photo') return [image(getPhoto(db, id))];
  if (name === 'vipa_criteria')
    return db.transaction(() => {
      const doc = fetchPolicy(db, id);
      const content = [block({ ...doc, photo_replies: replyGuide(db, id) })];
      const photo = openRequestPhoto(db, id);
      if (photo) content.push(image(photo));
      return content;
    });
  if (name === 'vipa_reply') return [block(await sendReply(db, args))];
  if (name === 'vipa_routine') {
    const result = schedule(db, args.date ?? day());
    if (args.include_tasks !== false) {
      result.google_tasks = db.get('tasksKey') ? readTasks(db) : await tasks(env);
      if (db.get('active') && writable(db) && result.google_tasks.open)
        result.google_tasks_chat = {
          tool: 'vipa_chat_task',
          status_tool: 'vipa_chat_task_status',
          actions: ['create', 'edit', 'complete', 'delete'],
          browser_required: false,
          busy: !!db.get('taskJob'),
        };
    }
    return [block(result)];
  }
  return [block(db.transaction(() => query(db, name, args)))];
}

async function rpc(db, env, method, p) {
  if (method === 'initialize')
    return {
      protocolVersion: ['2025-03-26', '2025-06-18', '2025-11-25'].includes(p.protocolVersion)
        ? p.protocolVersion
        : '2025-11-25',
      capabilities: { tools: {}, events: {} },
      serverInfo: { name: 'VIPA', version: '3.0' },
    };
  if (method === 'ping') return {};
  if (method.startsWith('events/')) return events(db, method, p);
  if (method === 'tools/list') return tools;
  if (method === 'tools/call') {
    try {
      if (
        [
          'vipa_reply',
          'vipa_task',
          'vipa_chat_task',
          'vipa_record',
          'vipa_set_review',
          'vipa_chat_record',
          'vipa_notify',
          'vipa_sync_schedule',
        ].includes(p.name) &&
        !db.get('active')
      )
        throw new Error('VIPA is offline');
      return { content: await callTool(db, env, p.name, p.arguments) };
    } catch (error) {
      // Expose only validation hints, never SQL, credentials, stack traces or input.
      const message =
        /^[a-zA-Z][a-zA-Z0-9 .,:_–-]{0,160}$/.test(error.message) &&
        !/sqlite|database|internal|secret|token|SQL/i.test(error.message)
          ? error.message
          : 'Tool request failed';
      return { isError: true, content: [{ type: 'text', text: message }] };
    }
  }
  throw new HttpError(404);
}
export async function mcp(db, env, request) {
  if (!valid(db, request))
    return Response.json(
      { error: 'unauthorized' },
      {
        status: 401,
        headers: {
          'WWW-Authenticate':
            'Bearer resource_metadata="' +
            env.ORIGIN +
            '/.well-known/oauth-protected-resource/mcp", scope="vipa"',
        },
      },
    );
  let data;
  try {
    data = await request.json();
  } catch {
    return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } });
  }
  if (
    !data ||
    data.jsonrpc !== '2.0' ||
    typeof data.method !== 'string' ||
    data.params === null ||
    (data.id != null && !['string', 'number'].includes(typeof data.id)) ||
    (data.params != null && (typeof data.params !== 'object' || Array.isArray(data.params)))
  )
    return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } });
  if (!Object.hasOwn(data, 'id')) return new Response(null, { status: 202 });
  const result = { jsonrpc: '2.0', id: data.id };
  try {
    result.result = await rpc(db, env, data.method, data.params ?? {});
  } catch {
    result.error =
      data.method === 'events/subscribe'
        ? { code: -32015, message: 'callback verification failed', data: { reason: 'challenge_failed' } }
        : { code: -32601, message: 'unsupported method' };
  }
  return Response.json(result);
}
