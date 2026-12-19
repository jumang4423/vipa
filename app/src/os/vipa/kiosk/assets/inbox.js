var retryMs = 3000;
var POLL_HOLD = 230; // seconds the server may keep the request open
var since = 0,
  busy = false,
  xhr = null,
  gen = 0,
  tick = 0;

// Cold start reads the newest page only. Up at the top loads the previous page.
var oldest = 0,
  more = false,
  loadingOlder = false;
function older() {
  if (loadingOlder || !oldest) return;
  loadingOlder = true;
  var x = new Request();
  x.open('GET', '/api/thread?before=' + oldest);
  x.onerror = function () {
    loadingOlder = false;
  };
  x.onload = function () {
    loadingOlder = false;
    var d = JSON.parse(x.responseText);
    var h = thread.scrollHeight,
      y = thread.scrollTop;
    more = d.more;
    for (var i = d.messages.length - 1; i >= 0; i--) {
      var m = d.messages[i];
      var el = addBubble(m.role, m.text, m.photo);
      thread.insertBefore(el, thread.firstChild);
      oldest = m.seq;
    }
    thread.scrollTop = y + thread.scrollHeight - h;
  };
  x.send();
}

/* ---------- poll ---------- */
function poll(immediate) {
  // Activity resume can precede WebView visibility on Android 5.1.
  if (document.hidden && immediate !== true) return;
  if (busy) return;
  busy = true;
  var mine = ++gen;
  var x = new Request();
  xhr = x;
  // the counter makes every request a fresh URL, so no cache can answer it
  var initial = since === 0 && !oldest;
  x.open(
    'GET',
    initial
      ? '/api/thread'
      : API +
          '/api/wait?since=' +
          since +
          '&timeout=' +
          (immediate === true ? 0 : POLL_HOLD) +
          '&n=' +
          ++tick,
    true
  );
  x.timeout = (POLL_HOLD + 15) * 1000;
  x.onload = function () {
    if (mine !== gen) return;
    if (x.status !== 200) {
      x.onerror();
      return;
    }
    busy = false;
    retryMs = 3000;

    try {
      var d = JSON.parse(x.responseText);
      if (d.revision && panels.schedule.revision !== d.revision) {
        panels.schedule.revision = d.revision;
        panels.schedule.until = 0;
        if (schedOn) refreshPanels();
      }
      var ms = d.messages || [];
      if (initial) {
        oldest = ms.length ? ms[0].seq : -1;
        more = d.more;
      }
      // the box was emptied or the gateway restarted: start over, cleanly, without
      // a page reload (this handset's WebView sometimes keeps the old DOM on reload)
      if (d.last !== undefined && d.last < since) {
        thread.innerHTML = '';
        since = 0;
        oldest = 0;
        more = false;
        loadingOlder = false;
        if (window.vipa && window.vipa.seen) {
          try {
            window.vipa.seen(0);
          } catch (e) {}
        }
        hideTyping();
      }
      var follow = !threadScrolls() || thread.scrollTop + thread.clientHeight >= thread.scrollHeight - 8;
      var fresh = 0,
        unread = false;
      for (var i = 0; i < ms.length; i++) {
        if (ms[i].seq <= since) continue; // already drawn
        addBubble(ms[i].role, ms[i].text, ms[i].photo);
        if (ms[i].role === 'assistant' && !ms[i].quiet) unread = true;
        since = ms[i].seq;
        fresh++;
      }
      // tell the Java side what has actually been drawn: a message seen here must not
      // be announced again when the phone is closed
      if (!document.hidden && window.vipa && window.vipa.seen) {
        try {
          window.vipa.seen(since);
        } catch (e) {}
      }
      var lastRole = fresh ? ms[ms.length - 1].role : null;
      if (d.pending) showTyping('', d.pending);
      else if (d.outgoing && lastRole !== 'assistant') showTyping('Sending');
      else if (offline || lastRole === 'assistant' || d.outgoing === false) hideTyping();
      if (initial) updateFlower();
      if (lastRole === 'assistant') {
        panels.day.until = 0;
        if (healthOn) refreshPanels();
      }
      if (view && unread) document.getElementById('tabs').classList.add('unread');
      if (fresh && !view && (follow || lastRole === 'user')) {
        bottom();
      }
    } catch (e) {}
    setTimeout(poll, 0);
  };
  x.onerror = x.ontimeout = function () {
    if (mine !== gen) return;
    busy = false;
    showTyping('Reconnecting');
    setTimeout(poll, retryMs);
    retryMs = Math.min(60000, retryMs * 2);
  };
  x.send();
}

// Forget the previous thread only after the server acknowledges the reset.
// Old page and image requests may still finish after the new thread loads.
function clearThread() {
  for (var id in pending) {
    if (/^\/api\/(thread|wait|photo)/.test(pending[id].path)) delete pending[id];
  }
  fetchingPhoto = false;
  since = oldest = 0;
  more = loadingOlder = false;
  thread.innerHTML = '';
  hideTyping();
  goThread();
  pollForce();
  return true;
}

function setHold(seconds) {
  if (seconds > 0) POLL_HOLD = seconds;
}

/* Called from Java when the screen comes back: drop whatever was in flight and ask again. */
document.addEventListener('visibilitychange', function () {
  if (!document.hidden && !busy) poll(true);
});
function pollForce() {
  retryMs = 3000;
  refreshPanels();
  gen++;
  busy = false;
  if (xhr) {
    try {
      xhr.abort();
    } catch (e) {}
    xhr = null;
  }
  poll(true);
}
