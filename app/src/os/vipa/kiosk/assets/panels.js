/* ---------- schedule screen (Switch key) ---------- */
var sched = null;
var schedOn = false;
var schedEl = document.getElementById('sched');
var threadEl = document.getElementById('thread');

function two(n) {
  return (n < 10 ? '0' : '') + n;
}

function minutes(hhmm) {
  var p = String(hhmm).split(':');
  return (parseInt(p[0], 10) || 0) * 60 + (parseInt(p[1], 10) || 0);
}

// Reuse only today's data. Network failures must not erase a usable snapshot.
var panels = { schedule: { ttl: 300000 }, day: { ttl: 120000 } };
function refreshPanels() {
  if (document.hidden) return;
  if (schedOn) loadPanel('schedule');
  if (healthOn) loadPanel('day');
}
function loadPanel(name) {
  var p = panels[name],
    date = isoDay(new Date());
  var isDay = name === 'day';
  function draw(data) {
    if (isDay) {
      healthData = data;
      renderHealth();
    } else {
      sched = data;
      renderSchedule();
    }
  }
  if (p.date !== date) {
    p.date = date;
    p.until = 0;
    p.data = null;
    p.loading = false;
  }
  draw(p.data);
  if (p.loading || Date.now() < p.until) return;
  p.loading = true;
  var x = new Request();
  x.open('GET', '/api/' + name, true);
  x.onerror = function () {
    if (p.date !== date) return;
    p.loading = false;
    p.until = Date.now() + 30000;
    draw(p.data);
  };
  x.onload = function () {
    if (p.date !== date) return;
    try {
      p.data = JSON.parse(x.responseText);
    } catch (e) {
      x.onerror();
      return;
    }
    p.loading = false;
    p.until = Date.now() + p.ttl;
    draw(p.data);
  };
  x.send();
}

function currentIndex(items, now) {
  var idx = -1;
  for (var i = 0; i < items.length; i++) {
    if (minutes(items[i].at) > now) break;
    if (items[i].cal && minutes(items[i].until || '24:00') <= now) continue;
    if (items[i].cal || idx < 0 || !items[idx].cal) idx = i;
  }
  return idx;
}

function renderSchedule() {
  if (!schedOn) return;
  var d = new Date();
  var now = d.getHours() * 60 + d.getMinutes();
  var items = (sched && sched.items) || [];
  var list = document.getElementById('sched-list');
  list.innerHTML = '';

  if (!items.length) {
    var off = document.createElement('div');
    off.className = 'it';
    var ob = document.createElement('div');
    ob.className = 'sb';
    var oti = document.createElement('div');
    oti.className = 'ti';
    oti.style.fontSize = '.944rem';
    oti.style.color = '#8a8a8a';
    oti.textContent = sched ? '—' : '···';
    ob.appendChild(oti);
    off.appendChild(ob);
    list.appendChild(off);
    return;
  }

  var cur = currentIndex(items, now);

  for (var i = 0; i < items.length; i++) {
    var el = document.createElement('div');
    el.className =
      'it' +
      (items[i].cal ? ' cal' : '') +
      (items[i].cal && items[i].accent === 'orange' ? ' orange' : '') +
      (i === cur ? ' cur' : '');
    var t = document.createElement('div');
    t.className = 't';
    t.textContent = items[i].at;
    var b = document.createElement('div');
    b.className = 'sb';
    var ti = document.createElement('div');
    ti.className = 'ti';
    ti.appendChild(document.createTextNode(items[i].title));
    b.appendChild(ti);
    if (items[i].note) {
      var no = document.createElement('div');
      no.className = 'no';
      no.textContent = items[i].note;
      b.appendChild(no);
    }
    el.appendChild(t);
    el.appendChild(b);
    list.appendChild(el);
  }
}

var view = 0; // 0 thread, 1 routine, 2 health

function heading() {
  var d = new Date();
  var tabs = document.getElementById('tabs');
  tabs.className = 'p' + view + (tabs.classList.contains('unread') ? ' unread' : '');
  document.getElementById('clock').textContent =
    (view === 1 ? d.getMonth() + 1 + '/' + d.getDate() + '   ' : '') +
    two(d.getHours()) +
    ':' +
    two(d.getMinutes());
}
heading();
setInterval(heading, 30000);
function applyView() {
  heading();
  schedOn = view === 1;
  healthOn = view === 2;
  threadEl.style.display = view === 0 ? 'flex' : 'none';
  schedEl.className = schedOn ? 'sched on' : 'sched';
  healthEl.className = healthOn ? 'health on' : 'health';
  refreshPanels();
  if (view === 0) {
    document.getElementById('tabs').classList.remove('unread');
    bottom();
    loadPhoto();
  }
}

function goThread() {
  if (view !== 0) {
    view = 0;
    applyView();
  }
}

function toggleView() {
  view = (view + 1) % 3;
  applyView();
}

/* ---------- health screen (third view) ---------- */
var healthOn = false;
var healthEl = document.getElementById('health');
var healthData = null;

function isoDay(d) {
  return d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate());
}

var KINDS = {
  weight: 'Weight',
  meal: 'Meal',
  alcohol: 'Alcohol',
  mood: 'Mood',
  sleep: 'Sleep',
  steps: 'Steps',
  health: 'Health',
  meditation: 'Meditation',
  music: 'Music',
  sensitivity: 'Senses',
  activity: 'Activity',
};

function healthTitle(e) {
  if (e.kind === 'weight' && e.kg) return e.kg + ' kg';
  if (e.kind !== 'meal') return KINDS[e.kind] || e.kind;
  var parts = [],
    estimates = e.estimated || [];
  if (e.kcal != null) parts.push((estimates.indexOf('kcal') < 0 ? '' : '~') + e.kcal + ' kcal');
  if (e.p != null) parts.push((estimates.indexOf('p') < 0 ? '' : '~') + e.p + ' g protein');
  return parts.join(' · ') || (e.text ? '' : 'Meal');
}

function renderHealth() {
  if (!healthOn) return;
  var list = document.getElementById('h-list');
  list.innerHTML = '';
  var entries = (healthData && healthData.entries) || [];
  if (!entries.length) {
    var n = document.createElement('div');
    n.className = 'none';
    n.textContent = healthData ? '—' : 'Offline';
    list.appendChild(n);
    return;
  }

  for (var i = 0; i < entries.length; i++) {
    var e = entries[i];
    var row = document.createElement('div');
    row.className = 'it';
    var t = document.createElement('div');
    t.className = 't';
    t.textContent = e.ts || '';
    var sb = document.createElement('div');
    sb.className = 'sb';
    var ti = document.createElement('div');
    ti.className = 'ti';
    ti.textContent = healthTitle(e);
    sb.appendChild(ti);
    if (e.text) {
      var no = document.createElement('div');
      no.className = 'no';
      no.textContent = e.text;
      sb.appendChild(no);
    }
    row.appendChild(t);
    row.appendChild(sb);
    list.appendChild(row);
  }
}

// Direction keys scroll the currently visible panel.
function navLR(dir) {
  scrollByPx(dir * 280);
}

/* ---------- called from Java ---------- */
function sk(dy) {
  scrollByPx(dy);
}

function nextPage() {
  if (healthOn) {
    healthEl.scrollTop =
      healthEl.scrollTop + healthEl.clientHeight >= healthEl.scrollHeight - 3
        ? 0
        : healthEl.scrollTop + healthEl.clientHeight * 0.85;
    return;
  }
  if (schedOn) {
    var sh = schedEl.clientHeight;
    if (schedEl.scrollTop + sh >= schedEl.scrollHeight - 4) schedEl.scrollTop = 0;
    else schedEl.scrollTop = schedEl.scrollTop + sh * 0.9;
    return;
  }
  var h = window.innerHeight;
  if (threadScrolls()) {
    if (thread.scrollTop + thread.clientHeight >= thread.scrollHeight - 4) thread.scrollTop = 0;
    else thread.scrollTop = thread.scrollTop + thread.clientHeight * 0.9;
  } else {
    if (window.pageYOffset + h >= document.body.scrollHeight - 4) window.scrollTo(0, 0);
    else window.scrollTo(0, window.pageYOffset + h * 0.9);
  }
}

window.addEventListener('load', function () {
  poll();
  setInterval(function () {
    var p = schedOn ? panels.schedule : panels.day;
    if (p.date !== isoDay(new Date()) || Date.now() >= p.until) refreshPanels();
  }, 30000);
});
