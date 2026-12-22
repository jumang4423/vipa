// Run with node app/test_inbox.js. Simulate Android 5.1 resuming before page visibility.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const assets = __dirname + '/src/os/vipa/kiosk/assets/';
const html = fs.readFileSync(assets + 'index.html', 'utf8');
const requests = [], callbacks = [], drawn = [];
let visibility, typing = true;
const element = {
  addEventListener() {}, setAttribute() {}, removeAttribute() {},
  querySelector() { return this; }, cloneNode() { return this; },
  classList: { contains() { return false; } }
};
const ctx = vm.createContext({
  document: {
    hidden: false,
    getElementById() { return element; },
    addEventListener(name, cb) { if (name === 'visibilitychange') visibility = cb; }
  },
  window: {
    addEventListener() {},
    vipa: { request(id, path) { requests.push({id, path}); } }
  },
  setTimeout(cb) { callbacks.push(cb); },
  setInterval() {}
});

// Load actual assets in page order. Mock only the UI operations unrelated to each test.
for (const [, file] of html.matchAll(/<script src="([^"]+)"><\/script>/g)) {
  vm.runInContext(fs.readFileSync(assets + file, 'utf8'), ctx, {filename:file});
}
const { updateFlower, addBubble } = ctx;
Object.assign(ctx,{
  since: 12, oldest: 1,
  updateFlower() {},
  addBubble(role, text) { drawn.push(text); },
  threadScrolls() { return false; }, bottom() {}, refreshPanels() {},
  showTyping() { typing = true; }, hideTyping() { typing = false; }
});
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
assert.equal(ctx.since, 13);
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

// Only visible images are requested, with at most one transfer at a time.
const photos = [0,1,2].map(i => ({
  getBoundingClientRect() {return {top:i*220,bottom:(i+1)*220};},
  getAttribute() {return 'reply:'+i;},
  removeAttribute() {this.done=true;}
}));
ctx.window.innerHeight=400;
ctx.document.hidden=false;
ctx.healthOn=false;
ctx.thread={
  querySelectorAll() {return photos.filter(p=>!p.done);},
  addEventListener() {}
};
const offset=requests.length;
ctx.loadPhoto();
ctx.loadPhoto();
assert.equal(requests.length,offset+1);
assert.equal(requests[offset].path,'/api/photo/reply:1');
ctx.receive(requests[offset].id,'{"jpeg":"YQ=="}');
assert.equal(photos[1].src,'data:image/jpeg;base64,YQ==');
assert.equal(requests[offset+1].path,'/api/photo/reply:0');
ctx.receive(requests[offset+1].id,'{"jpeg":"YQ=="}');
assert.equal(requests.length,offset+2);
console.log('Visible, sequential photo downloads passed.');

ctx.goThread=()=>{};
ctx.thread.innerHTML='old chat';
ctx.pollForce();
const previous=requests.at(-1);
const older=new ctx.Request();
older.open('GET','/api/thread?before=12');
older.onload=()=>assert.fail('old page redrawn');
older.send();
const previousPage=requests.at(-1);
assert.equal(ctx.clearThread(),true);
assert.equal(ctx.thread.innerHTML,'');
assert.equal(ctx.since,0);
assert.equal(requests.at(-1).path,'/api/thread');
ctx.receive(previous.id,reply);
ctx.receive(previousPage.id,reply);
assert.equal(ctx.since,0);
ctx.receive(requests.at(-1).id,JSON.stringify({messages:[],outgoing:false}));
assert.equal(ctx.oldest,-1);
console.log('Clear discards old polls and older pages and reloads the active thread.');


// Exercise the real flower lifecycle on a confirmed empty thread.
ctx.emptyFlower={parentNode:null};
ctx.recordingAt=ctx.waitingAt=0;
ctx.thread.querySelector=()=>null;
ctx.thread.appendChild=el=>{el.parentNode=ctx.thread;};
ctx.thread.removeChild=el=>{el.parentNode=null;};
ctx.document.createElement=()=>({});
Object.assign(ctx, { updateFlower, addBubble });
ctx.updateFlower();
assert.equal(ctx.emptyFlower.parentNode,ctx.thread);
for (const state of ['recordingAt','waitingAt','offline']) {
  ctx[state]=1;
  ctx.updateFlower();
  assert.equal(ctx.emptyFlower.parentNode,null);
  ctx[state]=0;
  ctx.updateFlower();
  assert.equal(ctx.emptyFlower.parentNode,ctx.thread);
}
ctx.addBubble('user','Hello');
assert.equal(ctx.emptyFlower.parentNode,null);
ctx.since=15;
ctx.updateFlower();
assert.equal(ctx.emptyFlower.parentNode,null);
console.log('Empty flower, recording, waiting, offline and first message passed.');

// A muted check still belongs to the thread. It must not light the unread icon.
const badges = [];
ctx.view = 2;
ctx.addBubble = (role, text) => drawn.push(text);
ctx.document.getElementById = () => ({classList: {add(name) { badges.push(name); }}});
function deliverToPanel(messages) {
  ctx.pollForce();
  ctx.receive(requests.at(-1).id, JSON.stringify({messages}));
  assert.equal(drawn.at(-1), messages.at(-1).text);
  assert.equal(ctx.since, messages.at(-1).seq);
}
deliverToPanel([{seq:16,role:'assistant',text:'Late check',quiet:true}]);
assert.deepEqual(badges, []);
deliverToPanel([{seq:17,role:'assistant',text:'Direct reply'}, {seq:18,role:'assistant',text:'Quiet',quiet:true}]);
assert.deepEqual(badges, ['unread']);
console.log('Muted and mixed notices passed.');

assert.equal(ctx.healthTitle({kind:'music', fields:{enjoyment:'very_high'}}), 'Music');
assert.equal(ctx.healthTitle({kind:'meditation'}), 'Meditation');
assert.equal(ctx.healthTitle({kind:'sensitivity'}), 'Senses');
assert.equal(ctx.healthTitle({kind:'activity'}), 'Activity');
assert.equal(ctx.healthTitle({kind:'weight',kg:65}), '65 kg');
assert.equal(ctx.healthTitle({kind:'meal',kcal:325,p:11}), '325 kcal · 11 g protein');
assert.equal(ctx.healthTitle({kind:'meal',kcal:null,text:'お茶'}), '');
assert.equal(ctx.healthTitle({kind:'meal',kcal:0,p:0}), '0 kcal · 0 g protein');
assert.equal(ctx.healthTitle({kind:'meal',kcal:420,p:7,estimated:['kcal']}), '~420 kcal · 7 g protein');
assert.equal(ctx.healthTitle({kind:'meal',p:8,estimated:['p']}), '~8 g protein');
console.log('Observation labels, measured, missing, zero and estimated nutrition passed.');

// A finished meeting stays visible but cannot eclipse the current routine.
const rows = [
  {at:'07:00', title:'Work'},
  {at:'10:00', until:'11:00', title:'Meeting', cal:true}
];
assert.equal(ctx.currentIndex(rows, 10 * 60), 1);
assert.equal(ctx.currentIndex(rows, 11 * 60), 0);
assert.equal(ctx.currentIndex(rows, 23 * 60 + 59), 0);
assert.equal(rows.length, 2);
console.log('Finished calendar entries and current routine passed.');

// The WebView renders assistant Markdown but never treats a user message as markup.
assert.equal(ctx.md('記録しました。'), '<p>記録しました。</p>');
assert.equal(ctx.md('## 駅から図書館\r\n**徒歩5分**'), '<h2>駅から図書館</h2><p><strong>徒歩5分</strong></p>');
const steps = ctx.md('1. 東口へ\n1. **右折**\n- 信号が目印\n+ 入口は左\n3) 正面へ');
assert.match(steps, /<ol>.*1\.<\/span>.*2\.<\/span>.*<strong>右折<\/strong>.*<\/ol><ul>.*<\/ul><ol>.*3\./);
assert.equal((steps.match(/<li>/g) || []).length, 5);
assert.equal(ctx.md('> 予定\n---\n`**字**`'), '<blockquote>予定</blockquote><hr><p><code>**字**</code></p>');
assert.equal(ctx.md('```html\n<img>\n**そのまま**\n```'), '<pre>&lt;img&gt;\n**そのまま**</pre>');
assert.match(ctx.md('[例](https://example.org/a?x=1&y=2)'), /href="https:\/\/example.org\/a\?x=1&amp;y=2"/);
assert.doesNotMatch(ctx.md('<img src=x onerror="x">[x](javascript:alert(1)) [x](data:x) [x](file:///x)'), /<img|<a /);
assert.doesNotMatch(ctx.md('[x](https://example.org/" onload="x) **<svg>**'), /<svg|<a /);
assert.equal(ctx.md('あ'.repeat(8000)).length, 8007);
assert.equal(addBubble('user', '**literal**').textContent, '**literal**');
assert.equal(addBubble('assistant','**確認**').innerHTML,'<p><strong>確認</strong></p>');
console.log('Japanese Markdown, lists, literal text, code and inert HTML passed.');
