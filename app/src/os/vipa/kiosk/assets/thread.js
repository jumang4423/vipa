var thread = document.getElementById('thread');
var typing = document.getElementById('typing');
var typingText = document.getElementById('typing-text');
/* ---------- markdown (just enough) ---------- */
function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function inline(s) {
  s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>');
  return s;
}
function md(src) {
  var lines = esc(src).split('\n'),
    out = [],
    i = 0;
  while (i < lines.length) {
    var l = lines[i];
    if (/^\s*```/.test(l)) {
      var buf = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) {
        buf.push(lines[i]);
        i++;
      }
      i++;
      out.push('<pre><code>' + buf.join('\n') + '</code></pre>');
      continue;
    }
    if (/^\s*[-*+]\s+/.test(l)) {
      var ul = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        ul.push('<li>' + inline(lines[i].replace(/^\s*[-*+]\s+/, '')) + '</li>');
        i++;
      }
      out.push('<ul>' + ul.join('') + '</ul>');
      continue;
    }
    if (/^\s*\d+[.)]\s+/.test(l)) {
      var ol = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        ol.push('<li>' + inline(lines[i].replace(/^\s*\d+[.)]\s+/, '')) + '</li>');
        i++;
      }
      out.push('<ol>' + ol.join('') + '</ol>');
      continue;
    }
    var h = l.match(/^(#{1,4})\s+(.*)$/);
    if (h) {
      out.push('<h3>' + inline(h[2]) + '</h3>');
      i++;
      continue;
    }
    if (/^\s*$/.test(l)) {
      i++;
      continue;
    }
    out.push('<p>' + inline(l) + '</p>');
    i++;
  }
  return out.join('');
}

/* ---------- view ---------- */
/* The scroll container is not always the same one: on some WebViews the flex
   height collapses and the document scrolls instead. Check both. */
function threadScrolls() {
  return thread.scrollHeight > thread.clientHeight + 4;
}

function activeScroller() {
  if (schedOn) return schedEl;
  return threadScrolls() ? thread : null;
}

function bottom() {
  if (healthOn) return;
  if (schedOn) return;
  if (threadScrolls()) thread.scrollTop = thread.scrollHeight;
  else window.scrollTo(0, document.body.scrollHeight);
}

function scrollByPx(dy) {
  if (healthOn) {
    healthEl.scrollTop += dy;
    return;
  }
  if (schedOn) {
    schedEl.scrollTop = schedEl.scrollTop + dy;
    return;
  }
  if (dy < 0 && thread.scrollTop === 0 && more) {
    older();
    return;
  }
  if (threadScrolls()) thread.scrollTop = thread.scrollTop + dy;
  else window.scrollBy(0, dy);
}

function showError(text) {
  hideTyping();
  addBubble('assistant', text);
  bottom();
}

// Keep photo bytes out of long polls. Fetch one visible preview at a time.
var fetchingPhoto = false;
function loadPhoto() {
  if (fetchingPhoto || document.hidden || schedOn || healthOn) return;
  var images = thread.querySelectorAll('img[data-photo]');
  for (var i = images.length - 1; i >= 0; i--) {
    var img = images[i],
      rect = img.getBoundingClientRect();
    if (rect.bottom <= 0 || rect.top >= window.innerHeight) continue;
    fetchingPhoto = true;
    var x = new Request();
    x.open('GET', '/api/photo/' + img.getAttribute('data-photo'));
    x.onload = function () {
      img.src = 'data:image/jpeg;base64,' + JSON.parse(x.responseText).jpeg;
      img.removeAttribute('data-photo');
      fetchingPhoto = false;
      loadPhoto();
    };
    x.onerror = function () {
      fetchingPhoto = false;
      img.alt = 'Photo offline';
      if (document.body.contains(img) && (img.tries = (img.tries || 0) + 1) < 3) setTimeout(loadPhoto, 5000);
      else img.removeAttribute('data-photo');
    };
    x.send();
    return;
  }
}
thread.addEventListener('scroll', loadPhoto);
window.addEventListener('scroll', loadPhoto);
document.addEventListener('visibilitychange', loadPhoto);

// Reuse the waiting flower without its animation while the inbox is idle.
var emptyFlower = typing.querySelector('.flower').cloneNode(true);
emptyFlower.setAttribute('class', 'empty-flower');
emptyFlower.removeAttribute('aria-label');
emptyFlower.setAttribute('aria-hidden', 'true');

function updateFlower() {
  if (oldest === -1 && !since && !recordingAt && !waitingAt && !offline && !thread.querySelector('.b')) {
    if (!emptyFlower.parentNode) thread.appendChild(emptyFlower);
  } else if (emptyFlower.parentNode) {
    thread.removeChild(emptyFlower);
  }
}

function addBubble(role, text, photo) {
  if (emptyFlower.parentNode) thread.removeChild(emptyFlower);
  var el = document.createElement('div');
  el.className = 'b ' + (role === 'user' ? 'me' : 'ai');
  if (role === 'user') el.textContent = text;
  else el.innerHTML = md(text);
  if (photo) {
    var img = document.createElement('img');
    img.className = 'photo';
    img.alt = 'Loading photo…';
    img.setAttribute('data-photo', photo);
    el.insertBefore(img, el.firstChild);
    setTimeout(loadPhoto, 80);
  }
  thread.appendChild(el);

  return el;
}

var rec = document.getElementById('rec'),
  elapsed = document.getElementById('elapsed');
var recordingAt = 0,
  waitingAt = 0,
  timer = 0,
  offline = false;
function duration(start) {
  var seconds = Math.max(0, Math.floor((Date.now() - start) / 1000));
  return Math.floor(seconds / 60) + ':' + two(seconds % 60);
}
function tickClock() {
  if (timer) clearTimeout(timer);
  if (recordingAt) elapsed.textContent = duration(recordingAt);
  if (waitingAt || offline) typingText.textContent = offline ? 'Offline' : duration(waitingAt);
  if (recordingAt || waitingAt) timer = setTimeout(tickClock, 1000);
}
function showTyping(label, start) {
  offline = label === 'Reconnecting';
  if (!offline && !waitingAt) waitingAt = start || Date.now();
  typing.className = offline ? 'typing on offline' : 'typing on';
  updateFlower();
  thread.appendChild(typing);
  if (recordingAt) thread.appendChild(rec);
  tickClock();
  if (!view) bottom();
}
function hideTyping() {
  waitingAt = 0;
  offline = false;
  typing.className = 'typing';
  tickClock();
  updateFlower();
}
function showRecording() {
  recordingAt = Date.now();
  tickClock();
  rec.className = 'rec on';
  updateFlower();
  thread.appendChild(rec);
  bottom();
}
function hideRecording() {
  recordingAt = 0;
  rec.className = 'rec';
  tickClock();
  updateFlower();
}
