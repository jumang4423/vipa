// Optional read-only replacement for the Mac's signed-in browser. Only titles
// and dates reach the assistant. Never persist task text or Google access tokens.
import { day, digest, iso, now } from './util.js';

const ROOT = 'https://tasks.googleapis.com/tasks/v1/';
const READ_ONLY = 'https://www.googleapis.com/auth/tasks.readonly';
const cache = new WeakMap();

async function read(env) {
  const { client_id, client_secret, refresh_token } = JSON.parse(env.GOOGLE_TASKS_JSON);
  if (![client_id, client_secret, refresh_token].every((s) => typeof s === 'string' && s.trim())) {
    throw new Error('Missing Google Tasks credentials');
  }
  const signal = AbortSignal.timeout(20_000);
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    signal,
    redirect: 'error',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id,
      client_secret,
      refresh_token,
      grant_type: 'refresh_token',
    }).toString(),
  });
  if (!response.ok) throw new Error('Cannot authorize Google Tasks');
  const { access_token, scope } = await response.json();
  if (
    typeof access_token !== 'string' ||
    !access_token ||
    (scope != null && !scope.split(' ').includes(READ_ONLY))
  ) {
    throw new Error('Missing read-only access');
  }

  // Bound the whole traversal within one Free invocation. Never return a
  // partial list as if it were a reliable count of all incomplete tasks.
  let pagesLeft = 48;
  async function* pages(path, options) {
    const url = new URL(path, ROOT);
    url.search = new URLSearchParams(options);
    const tokens = new Set();
    for (;;) {
      if (!pagesLeft--) throw new Error('Too many task pages');
      const res = await fetch(url.toString(), {
        signal,
        redirect: 'error',
        headers: { Authorization: 'Bearer ' + access_token },
      });
      if (!res.ok) throw new Error('Cannot read Google Tasks');
      const page = await res.json();
      if (
        !page ||
        typeof page !== 'object' ||
        Array.isArray(page) ||
        page.error ||
        (page.items != null && !Array.isArray(page.items))
      )
        throw new Error('Invalid task page');
      yield* page.items ?? [];
      const token = page.nextPageToken;
      if (!token) break;
      if (typeof token !== 'string' || tokens.has(token)) throw new Error('Invalid task cursor');
      tokens.add(token);
      url.searchParams.set('pageToken', token);
    }
  }

  const open = [];
  const listOptions = { maxResults: 1000, fields: 'nextPageToken,items(id)' };
  const options = {
    maxResults: 100,
    showCompleted: false,
    showDeleted: false,
    showHidden: false,
    showAssigned: true,
    fields: 'nextPageToken,items(title,due,deadline,status,deleted,hidden)',
  };
  for await (const list of pages('users/@me/lists', listOptions)) {
    if (typeof list.id !== 'string' || !list.id || /^\.{1,2}$/.test(list.id)) throw new Error('Invalid list');
    for await (const item of pages('lists/' + encodeURIComponent(list.id) + '/tasks', options)) {
      if (item.deleted || item.hidden || item.status === 'completed') continue;
      if (typeof item.title !== 'string') throw new Error('Invalid task title');
      // Google "due" is a calendar day, not an instant and not a deadline.
      const task = {
        title: Array.from(item.title).slice(0, 350).join(''),
        due: item.due?.slice(0, 10) ?? null,
      };
      const date = item.deadline?.date;
      if (date?.year && date.month && date.day) {
        task.deadline = [date.year, date.month, date.day].map((n) => String(n).padStart(2, '0')).join('-');
      }
      open.push(task);
    }
  }
  return { as_of: iso(), open };
}

export async function tasks(env) {
  if (typeof env?.GOOGLE_TASKS_JSON !== 'string' || !env.GOOGLE_TASKS_JSON) return { status: 'unavailable' };
  const key = digest(env.GOOGLE_TASKS_JSON);
  const prior = cache.get(env);
  if (prior?.key === key && day() === prior.date && now() < prior.until) return prior.value;
  const value = await read(env).catch(() => ({ status: 'unavailable' }));
  cache.set(env, { key, date: day(), until: now() + (value.open ? 300_000 : 60_000), value });
  return value;
}
