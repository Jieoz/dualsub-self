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
  test(`120s cap initialPaused=${initialPaused} autoplay=${autoplay}`, () => {
    const f = fixture(initialPaused); f.context.maybePauseForFirstTranslation(0);
    if (autoplay) { f.video.play(); f.advance(250); }
    f.advance(35000);
    assert.equal(f.video.paused, true, '35s must not release');
    const enteredAt = f.state.waitPausedAt, timer = f.state.waitTimer;
    f.context.maybePauseForFirstTranslation(0);
    assert.equal(f.state.waitPausedAt, enteredAt, 'retry renewed waiting lifetime');
    assert.equal(f.state.waitTimer, timer, 'retry replaced deadline');
    f.advance(89000);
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
console.log(`wait lifecycle unit: ${total - failed}/${total} passed`);
module.exports = {total, failed};
if (require.main === module) process.exitCode = failed ? 1 : 0;
