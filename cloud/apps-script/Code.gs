// Private owner script. Keep the existing script properties and never publish as a web app.
const VIPA = 'https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev';
const TASKS = 'https://tasks.googleapis.com/tasks/v1/';
const FIELDS = 'id,etag,title,due,deadline/date,status,deleted,hidden,parent,assignmentInfo/surfaceType';

function installTasks() {
  runTasks_(true);
}

function syncTasks() {
  runTasks_(false);
}

function runTasks_(install) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(install ? 10000 : 1)) {
    if (install) throw Error('Sync already running. Try installation again.');
    return;
  }
  try {
    const props = PropertiesService.getScriptProperties();
    let key = props.getProperty('pushKey');
    if (!key) {
      key = Utilities.getUuid() + Utilities.getUuid();
      props.setProperty('pushKey', key);
    }
    function post(path, data) {
      const response = UrlFetchApp.fetch(VIPA + '/tasks/' + path, {
        method: 'post', contentType: 'application/json', payload: JSON.stringify(data),
        headers: { Authorization: 'Bearer ' + key },
        followRedirects: false, muteHttpExceptions: true
      });
      if (response.getResponseCode() !== 200) throw Error('VIPA request failed.');
      return JSON.parse(response.getContentText());
    }
    if (!props.getProperty('paired')) {
      const result = post('register', {});
      if (!result.paired) {
        if (!/^[a-f0-9]{12}$/.test(result.code)) throw Error('Invalid pairing.');
        console.log('Approve in VIPA, then run installTasks again: ' + result.code);
        return;
      }
      props.setProperty('paired', '1');
    }
    const job = post('pull', {}).job;
    if (job) {
      if (typeof job.id !== 'string' || !/^[a-f0-9]{32}$/.test(job.id)) throw Error('Invalid job.');
      const result = applyTask_(props, job, post);
      if (!post('result', {id: job.id, ...result}).ok) throw Error('Result not accepted.');
      if (result.snapshot) props.setProperty('lastPush', String(Date.now()));
      if (result.status !== 'ok' && install) throw Error('Task not confirmed.');
    } else if (install || Date.now() - Number(props.getProperty('lastPush')) >= 270000) {
      if (!post('push', readTasks_(props).snapshot).ok) throw Error('Sync failed.');
      props.setProperty('lastPush', String(Date.now()));
    }
    if (install) {
      const old = ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'syncTasks');
      ScriptApp.newTrigger('syncTasks').timeBased().everyMinutes(1).create();
      old.forEach(t => ScriptApp.deleteTrigger(t));
      console.log('VIPA sync installed.');
    }
  } catch (_) {
    // Never forward raw URL errors, IDs, OAuth headers or Google response bodies.
    throw Error('VIPA sync failed. Check pairing, permissions and service availability.');
  } finally {
    lock.releaseLock();
  }
}

function taskRef_(list, id, etag) {
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,
    JSON.stringify([list, id, etag]), Utilities.Charset.UTF_8);
  return bytes.slice(0, 12).map(b => (b & 255).toString(16).padStart(2, '0')).join('');
}

function google_(path, options) {
  options.headers = {...options.headers, Authorization: 'Bearer ' + ScriptApp.getOAuthToken()};
  return UrlFetchApp.fetch(TASKS + path, {
    ...options, followRedirects: false, muteHttpExceptions: true, escaping: false
  });
}

function taskPath_(list, id) {
  const segment = s => {
    if (typeof s !== 'string' || !s || s === '.' || s === '..') throw Error('Invalid identifier.');
    return encodeURIComponent(s);
  };
  return 'lists/' + segment(list) + '/tasks' + (id === undefined ? '' : '/' + segment(id));
}

function recentTasks_(props) {
  const stored = JSON.parse(props.getProperty('recentTasks') || '[]');
  const recent = stored.filter(t => Date.now() - t.at < 86400000).slice(0, 5);
  if (recent.length !== stored.length) {
    if (recent.length) props.setProperty('recentTasks', JSON.stringify(recent));
    else props.deleteProperty('recentTasks');
  }
  return recent;
}

function readTasks_(props, targetRef) {
  const snapshot = {as_of: new Date().toISOString(), open: []};
  const recent = recentTasks_(props);
  const targets = [];
  let budget = 24;
  function get(path, params, optional) {
    if (--budget < 0) throw Error('Page limit.');
    const query = Object.keys(params).map(k => k + '=' + encodeURIComponent(params[k])).join('&');
    const res = google_(path + '?' + query, {method: 'get'});
    if (optional && [404, 410].includes(res.getResponseCode())) return null;
    if (res.getResponseCode() !== 200) throw Error('Read failed.');
    const page = JSON.parse(res.getContentText());
    if (!page || page.error) throw Error('Read failed.');
    return page;
  }
  function pages(path, options) {
    const result = [];
    const params = {maxResults: 100, ...options};
    do {
      const page = get(path, params);
      result.push(...(page.items || []));
      params.pageToken = page.nextPageToken;
    } while (params.pageToken);
    return result;
  }
  function add(list, item, parent, completed) {
    if (item.hidden || item.deleted || item.status !== (completed ? 'completed' : 'needsAction')) return;
    const row = {title: Array.from(item.title || '').slice(0, 350).join(''),
      due: item.due ? item.due.slice(0, 10) : null};
    const date = item.deadline && item.deadline.date;
    if (date && date.year && date.month && date.day) {
      row.deadline = [String(date.year).padStart(4, '0'), String(date.month).padStart(2, '0'),
        String(date.day).padStart(2, '0')].join('-');
    }
    if (item.assignmentInfo || parent || !item.id || !item.etag || item.etag === '*') row.readonly = true;
    else row.ref = taskRef_(list, item.id, item.etag);
    if (completed) {
      if (!row.ref || row.ref !== completed.ref) return;
      if (!snapshot.recent) snapshot.recent = [];
      snapshot.recent.push(row);
    } else snapshot.open.push(row);
    targets.push({list, id: item.id, etag: item.etag, row, completed: !!completed});
  }
  for (const list of pages('users/@me/lists', {fields: 'nextPageToken,items(id)'})) {
    const items = pages(taskPath_(list.id), {
      showCompleted: false, showDeleted: false, showHidden: false, showAssigned: true,
      fields: 'nextPageToken,items(' + FIELDS + ')'
    });
    const parents = new Set(items.map(t => t.parent));
    items.forEach(t => add(list.id, t, parents.has(t.id), null));
  }
  for (const entry of recent) {
    const item = get(taskPath_(entry.list, entry.id), {fields: FIELDS}, true);
    if (item && item.id === entry.id) add(entry.list, item, false, entry);
  }
  // Completed or hidden children are absent from the ordinary open list.
  const matches = targetRef && targets.filter(t => t.row.ref === targetRef);
  let target = matches && matches.length === 1 ? matches[0] : null;
  if (target) {
    const children = pages(taskPath_(target.list), {
      showCompleted: true, showDeleted: false, showHidden: true, showAssigned: true,
      fields: 'nextPageToken,items(parent)'
    });
    if (children.some(t => t.parent === target.id)) {
      delete target.row.ref;
      target.row.readonly = true;
      target = null;
    }
  }
  return {snapshot, targets, target};
}

function taskPatch_(job) {
  const create = job.action === 'create';
  if (create ? job.ref !== undefined : !/^[0-9a-f]{24}$/.test(job.ref)) throw Error('Invalid target.');
  const fields = ['title', 'due', 'deadline'].filter(k => job[k] !== undefined);
  if (job.action === 'complete' || job.action === 'delete') {
    if (fields.length) throw Error('Unexpected changes.');
    return job.action === 'complete' ? {status: 'completed'} : null;
  }
  if ((!create && job.action !== 'edit') || !fields.length) throw Error('Invalid action.');
  const body = {};
  if (create || job.title !== undefined) {
    if (typeof job.title !== 'string' || !job.title.trim() || Array.from(job.title).length > 350)
      throw Error('Invalid title.');
    body.title = job.title;
  }
  for (const key of ['due', 'deadline']) {
    const value = job[key];
    if (value === undefined || (create && value === null)) continue;
    if (value === null) body[key] = key === 'deadline' ? {} : null;
    else {
      if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value) ||
          !new Date(value).toISOString().startsWith(value)) throw Error('Invalid date.');
      const [year, month, day] = value.split('-').map(Number);
      body[key] = key === 'deadline' ? {date: {year, month, day}} : value + 'T00:00:00.000Z';
    }
  }
  return body;
}

function applyTask_(props, job, post) {
  let attempted = false;
  try {
    // The worker claims each job once. Also guard against replay after a lost response.
    if (props.getProperty('lastJob') === job.id) return {status: 'unknown'};
    const body = taskPatch_(job);
    const create = job.action === 'create';
    const remove = job.action === 'delete';
    const complete = job.action === 'complete';
    const before = readTasks_(props, job.ref);
    const target = before.target;
    if (!create && (!target || (target.completed && !remove)))
      return {status: 'stale', snapshot: before.snapshot};
    if (create || job.action === 'edit') {
      const original = target && target.row;
      const next = {...original, ...job};
      if (before.snapshot.open.some(row => row !== original && row.title === next.title &&
          row.due === (next.due || null) && (row.deadline || null) === (next.deadline || null)))
        return {status: 'stale', snapshot: before.snapshot};
    }

    const options = {method: create ? 'post' : remove ? 'delete' : 'patch'};
    if (target) {
      const etag = target.etag;
      options.headers = {'If-Match': etag.startsWith('"') ? etag : '"' + etag + '"'};
    }
    if (!remove) {
      options.contentType = 'application/json';
      options.payload = JSON.stringify(body);
    }
    const path = create ? 'lists/@default/tasks' : taskPath_(target.list, target.id);
    props.setProperty('lastJob', job.id);
    if (post('commit', {id: job.id}).ok !== true) return {status: 'failed'};
    attempted = true;
    const response = google_(path + (remove ? '' : '?fields=id,etag,status'), options);
    const code = response.getResponseCode();
    if (!create && [404, 410, 412].includes(code)) return {status: 'stale'};
    if (code < 200 || code >= 300)
      return {status: code >= 400 && code < 500 && code !== 408 ? 'failed' : 'unknown'};

    const saved = remove ? target : JSON.parse(response.getContentText());
    if (!saved.id || (target && target.id !== saved.id)) return {status: 'unknown'};
    if (complete) {
      if (saved.status !== 'completed' || !saved.etag) return {status: 'unknown'};
      const entry = {list: target.list, id: saved.id, at: Date.now(),
        ref: taskRef_(target.list, saved.id, saved.etag)};
      props.setProperty('recentTasks', JSON.stringify([entry, ...recentTasks_(props)].slice(0, 5)));
    }
    const after = readTasks_(props);
    const found = after.targets.filter(t => t.id === saved.id && (!target || t.list === target.list));
    const confirmed = remove ? found.length === 0 :
      found.length === 1 && found[0].completed === complete &&
      ['title', 'due', 'deadline'].every(k => job[k] === undefined || (found[0].row[k] || null) === job[k]);
    if (remove && target.completed && confirmed) {
      props.setProperty('recentTasks', JSON.stringify(recentTasks_(props).filter(t => t.ref !== job.ref)));
    }
    return {status: confirmed ? 'ok' : 'unknown', snapshot: after.snapshot};
  } catch (_) {
    return {status: attempted ? 'unknown' : 'failed'};
  }
}
