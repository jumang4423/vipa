// Run with node app/test_inbox.js. Simulate Android 5.1 resuming before page visibility.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const html = fs.readFileSync(__dirname + '/src/os/vipa/kiosk/assets/index.html', 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
new vm.Script(script);
const requests = [], callbacks = [], drawn = [], seen = [];
let visibility, typing = true;
const ctx = vm.createContext({
  document: {
    hidden: false,
    addEventListener(name, cb) { if (name === 'visibilitychange') visibility = cb; }
  },
  window: { vipa: { request(id, path) { requests.push({id, path}); }, seen(seq) { seen.push(seq); } } },
  since: 12, oldest: 1, busy: false, gen: 0, tick: 0, view: 0, offline: false,
  panels: { schedule: {}, day: {} }, schedOn: false, healthOn: false,
  setTimeout(cb) { callbacks.push(cb); },
  addBubble(role, text) { drawn.push(text); },
  threadScrolls() { return false; }, bottom() {}, refreshPanels() {},
  showTyping() { typing = true; }, hideTyping() { typing = false; }
});
function section(start, end) {
  const from = script.indexOf(start), to = script.indexOf(end, from);
  assert.ok(from >= 0 && to > from);
  vm.runInContext(script.slice(from, to), ctx);
}
section("var API=", "var thread =");
section("function poll(immediate)", "/* ---------- schedule screen");
ctx.poll();
assert.match(requests[0].path, /since=12&timeout=230/);
ctx.document.hidden = true;
ctx.pollForce();
assert.match(requests[1].path, /since=12&timeout=0/);
ctx.document.hidden = false;
visibility();
assert.equal(requests.length, 2);
const reply = JSON.stringify({messages:[{role:'assistant',text:'VIPA pong',seq:13}],last:13,pending:null});
ctx.receive(requests[0].id, reply);
assert.equal(drawn.length, 0);
ctx.receive(requests[1].id, reply);
assert.deepEqual(drawn, ['VIPA pong']);
assert.deepEqual(seen, [13]);
assert.equal(typing, false);
callbacks.shift()();
assert.match(requests[2].path, /since=13&timeout=230/);
ctx.document.hidden = true;
ctx.receive(requests[2].id, reply);
callbacks.shift()();
assert.equal(requests.length, 3);
assert.equal(drawn.length, 1);
console.log('Resume, stale responses, cursor, indicator and background polling passed.');

// A backup restore rewinds the server cursor. Load a fresh thread instead of
// replaying the entire archive as new bubbles.
ctx.document.hidden = false;
ctx.thread = {innerHTML: 'old'};
ctx.pollForce();
ctx.receive(requests[3].id, JSON.stringify({last:2,rewind:true,messages:[],outgoing:false}));
callbacks.shift()();
assert.equal(ctx.thread.innerHTML, '');
assert.equal(requests[4].path, '/api/thread');
ctx.receive(requests[4].id, JSON.stringify({messages:[],outgoing:true}));
assert.equal(typing,true);
callbacks.shift()();
ctx.receive(requests[5].id, JSON.stringify({messages:[],outgoing:false}));
assert.equal(typing,false);
console.log('Backup restore and outgoing indicator passed.');
