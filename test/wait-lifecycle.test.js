"use strict";
// Fast, deterministic companion to browser-replay's DOM/guard regressions.
const assert = require('assert'), fs = require('fs'), vm = require('vm');
const source = fs.readFileSync(require('path').join(__dirname, '../isolated.js'), 'utf8');
const start = source.indexOf('  function clearWaitTimer()');
const end = source.indexOf('  function prefetchAround(', start);
assert.ok(start > 0 && end > start, 'production wait lifecycle anchors drifted');
function fixture(paused, pauseMode) {
  let now = 1, id = 0;
  const timers = new Map();
  const video = {paused, plays: 0, pauses: 0,
    pause() { this.pauses++; if (pauseMode === 'throw') throw new Error('pause refused'); if (pauseMode !== 'noop') this.paused = true; },
    play() { this.plays++; this.paused = false; return Promise.resolve(); }};
  const state = {waitPausedByUs: false, waitPausedAt: null, waitTimer: null,
    firstClipReady: false, clipState: ['pending'], clipUnits: [], clips: [{}], renderUnits: [], renderer: {dataset: {}}};
  const timer = (fn, ms, interval) => {timers.set(++id, {fn, ms, interval, due: now + ms}); return id;};
  const context = vm.createContext({state, config: {waitForFirstTranslation: true, apiBaseUrl: 'fixture', apiKey: 'x', apiModel: 'x'},
    FIRST_WAIT_HARD_CAP_MS: 30000, Date: {now: () => now}, console: {warn() {}},
    setTimeout: (fn, ms) => timer(fn, ms, false), setInterval: (fn, ms) => timer(fn, ms, true),
    clearTimeout: key => timers.delete(key), clearInterval: key => timers.delete(key),
    videoEl: () => video, getBackoff: () => ({stopped: false}), setRendererText() {},
    requestRender() {}, rebuildRenderTimeline() {}, onRenderTick() {}});
  vm.runInContext(source.slice(start, end), context);
  function advance(ms) {
    const target = now + ms;
    while (true) {
      const next = [...timers].filter(([, t]) => t.due <= target).sort((a, b) => a[1].due - b[1].due)[0];
      if (!next) break;
      const [key, t] = next; now = t.due;
      if (t.interval) t.due += t.ms; else timers.delete(key);
      t.fn();
    }
    now = target;
  }
  return {context, state, video, timers, advance};
}
let failed = 0, total = 0;
function test(name, fn) { total++; try { fn(); console.log('PASS ' + name); } catch (error) { failed++; console.error('FAIL ' + name + ': ' + error.message); } }
for (const initialPaused of [false, true]) for (const autoplay of initialPaused ? [false, true] : [false]) {
  test(`30s hard cap initialPaused=${initialPaused} autoplay=${autoplay}`, () => {
    const f = fixture(initialPaused); f.context.maybePauseForFirstTranslation(0);
    if (autoplay) { f.video.play(); f.advance(250); }
    f.advance(29000);
    assert.equal(f.video.paused, true, '29s must not release');
    const enteredAt = f.state.waitPausedAt, timer = f.state.waitTimer;
    f.context.maybePauseForFirstTranslation(0);
    assert.equal(f.state.waitPausedAt, enteredAt, 'retry renewed waiting lifetime');
    assert.equal(f.state.waitTimer, timer, 'retry replaced deadline');
    f.advance(autoplay ? 749 : 999);
    assert.equal(f.state.firstClipReady, false, 'released before 30s');
    f.advance(1);
    assert.equal(f.state.firstClipReady, true, 'deadline never armed/released');
    assert.equal(f.video.paused, initialPaused && !autoplay, 'wrong pause ownership at cap');
    assert.equal(f.state.renderer.dataset.capRetrying, '1');
    if (initialPaused && !autoplay) { assert.equal(f.video.plays, 0); f.video.play(); f.advance(500); assert.equal(f.video.paused, false, 'expired guard recaptured user play'); }
    assert.equal(f.timers.size, 0, 'wait timers leaked');
  });
}
for (const autoplay of [false, true]) test(`success initialPaused=true autoplay=${autoplay}`, () => {
  const f = fixture(true); f.context.maybePauseForFirstTranslation(0);
  if (autoplay) {f.video.play(); f.advance(250);}
  f.state.clipUnits = [[{translation: '译文'}]]; f.context.maybeResumeAfterFirstTranslation(0);
  assert.equal(f.video.paused, !autoplay, 'success did not respect pause ownership');
  assert.equal(f.video.plays, autoplay ? 2 : 0);
  assert.equal(f.state.waitPausedAt, null, 'finished wait timestamp leaked');
  assert.equal(f.timers.size, 0);
});
for (const mode of ['throw', 'noop']) test(`unsuccessful pause is not owned: ${mode}`, () => {
  const f = fixture(false, mode); f.context.maybePauseForFirstTranslation(0); f.advance(250);
  assert.equal(f.state.waitPausedByUs, false);
  assert.ok(f.state.waitTimer != null, 'pause failure must not prevent deadline');
});

test('user play intent releases wait immediately', () => {
  const f = fixture(false); f.context.maybePauseForFirstTranslation(0);
  assert.equal(f.video.paused, true);
  f.context.markUserPlayIntent(); f.video.play(); f.advance(250);
  assert.equal(f.state.firstClipReady, true, 'user play must release');
  assert.equal(f.video.paused, false, 'guard recaptured user play');
  assert.equal(f.timers.size, 0);
});
test('autoplay without user intent still suppressed', () => {
  const f = fixture(false); f.context.maybePauseForFirstTranslation(0);
  f.video.play(); f.advance(250);
  assert.equal(f.video.paused, true);
  assert.equal(f.state.firstClipReady, false);
});
test('wait gate anchored to landing clip, not clip0', () => {
  const f = fixture(false);
  f.state.clips = [{}, {}, {}, {}];
  f.context.maybePauseForFirstTranslation(2);
  assert.equal(f.state.waitGateClipIdx, 2);
  f.state.clipUnits = [[], [], [{translation:'落点'}], [{translation:'下一'}]];
  f.context.maybeResumeAfterFirstTranslation(3);
  assert.equal(f.state.firstClipReady, true, 'landing gate must release without clip0');
});
test('failed gate clip degrades instead of blocking', () => {
  const f = fixture(false); f.context.maybePauseForFirstTranslation(0);
  f.state.clipState = ['failed']; f.advance(2100);
  assert.equal(f.state.firstClipReady, true, 'failed gate must release to original-only');
});
test('cached seek target releases an existing pause and timers immediately', () => {
  const f = fixture(false);
  f.state.clips = [{}, {}, {}];
  f.context.maybePauseForFirstTranslation(0);
  f.state.clipUnits[2] = [{translation:'已缓存'}];
  f.context.maybePauseForFirstTranslation(2);
  assert.equal(f.video.paused, false, 'cached gate stranded an owned pause');
  assert.equal(f.timers.size, 0);
});
test('old translation cannot release playback while seeking', () => {
  const f = fixture(false); f.context.maybePauseForFirstTranslation(0);
  f.state.seeking = true;
  f.state.clipUnits[0] = [{translation:'先前位置'}];
  f.context.maybeResumeAfterFirstTranslation(0); f.advance(2100);
  assert.equal(f.video.paused, true, 'previous gate resumed during seek');
});
console.log(`wait lifecycle unit: ${total - failed}/${total} passed`);
module.exports = {total, failed};
if (require.main === module) process.exitCode = failed ? 1 : 0;
