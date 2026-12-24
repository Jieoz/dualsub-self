'use strict';
// Offline regression assertions, not live model outputs. Run node test/orphan.test.js.
// Red = observed product behaviour differs from the invariant; ERROR = fixture/setup failure.
const assert = require('node:assert/strict');
globalThis.fetch = () => { throw new Error('offline: network forbidden'); };
const C = require('../core.js');
const { planningCutIds } = require("./planning-wire.js");
const counts = { PASS: 0, FAIL: 0, ERROR: 0 };
const screen = (i, text, j = i) => ({ from: `u${i}`, to: `u${j}`, text });
const cases = [
  { id: 'answer/negative-comma', raw: ['No,', 'let him go.'], zh: ['不', '让他走'], split: true, once: true },
  { id: 'answer/negative-asr', raw: ['No', 'let him go'], zh: ['不', '让他走'], split: true, once: true },
  { id: 'control/native-sentence', raw: ['Can you stay?', 'No.'], zh: ['你能留下来吗？', '不能'], json3: true, groups: 2, split: true, once: true },
  { id: 'control/long-pause', raw: ['Look over here', 'now'], zh: ['请看向这边', '现在'], gap: 750, groups: 2, split: true, once: true },
  { id: 'control/readable-drop', raw: ['a drop', 'falls into the water'], zh: ['这是一滴', '落入水中的水珠'], split: true, once: true },
  { id: 'control/prejoined', raw: ['We made it back', 'home.'], zh: ['我们终于回到家了'], joined: true, merge: '我们终于回到家了', once: true },
  { id: 'pressure/maxTo', raw: ['1 atm', '101 kPa'], zh: ['1 atm', '101 kPa'], lock: true, split: true, once: true },
  { id: 'pressure/retry-follows-hint', raw: ['1 atm', '101 kPa'], zh: ['1 atm', '101 kPa'], lock: true, split: true, once: true, followHint: true },
  { id: 'width/maxTo', raw: ['We double checked all the electrical connections', 'yesterday.'], zh: ['我们复查了所有电气连接', '昨天'], lock: true, split: true, once: true },
  // Width 55: the patch explicitly permits a display-only overrun up to 56. Only the impossible retry is gated here.
  { id: 'width/display-slack', raw: ['We double checked all the electrical connections', 'today.'], zh: ['我们复查了所有电气连接', '今天'], lock: true, once: true },
  { id: 'answer/target-question', raw: ['Can you stay', 'No'], zh: ['你能留下来吗？', '不能'], json3: true, split: true, once: true },
  { id: 'answer/target-period', raw: ['I am done', 'Your turn now'], zh: ['好了。', '该轮到你了'], json3: true, split: true, once: true },
  { id: 'answer/target-quote', raw: ['He asked why', 'I was confused'], zh: ['他问“为什么？”', '我懵了'], json3: true, split: true, once: true },
  { id: 'readable/three-plus-source-words', raw: ['I have no idea', 'Ask someone else'], zh: ['不知道', '去问问别人'], json3: true, split: true, once: true },
  { id: 'hole/left', raw: ['We left the building', 'early.'], zh: [null, '提前'], split: true },
  { id: 'hole/right', raw: ['Never', 'touch that switch.'], zh: ['千万别', null], split: true },
  { id: 'compound/noun', raw: ['We used an electric', 'kettle.'], zh: ['我们用的是电热', '水壶'], merge: '我们用的是电热水壶' },
  { id: 'compound/verb', raw: ['We finally got', 'home.'], zh: ['我们终于到', '家了'], merge: '我们终于到家了' },
  { id: 'punct/list', raw: ['Bring apples', 'pears'], zh: ['带上苹果、', '梨'], merge: '带上苹果、梨' },
];
function makeCues(t) {
  const second = 3000 + (t.gap || 0);
  const raw = t.raw.map((content, i) => ({ content, start: i ? second : 0, end: i ? second + 1600 : 3000 }));
  const source = t.json3 ? C.cleanupCues(C.parseJson3({events: raw.map(c => ({
    tStartMs: c.start, dDurationMs: c.end - c.start, segs: [{utf8: c.content, tOffsetMs: 0}]
  }))})) : raw;
  const timeline = C.buildCanonicalTokenTimeline(source);
  const cut = C.buildCanonicalTokenTimeline(source.slice(0, 1)).tokens.length;
  const units = C.buildTokenSpanUnits(timeline, [cut - 1, timeline.tokens.length - 1]);
  const cues = C.cuesFromTimelineSnapshot(C.createTimelineSnapshot({timeline, units}));
  assert.equal(cues.length, 2);
  return { cues, cut, timeline };
}
async function check(t, bypassBoundary) {
  const {cues, cut, timeline} = makeCues(t);
  const all = [], repairs = [], plans = [], notes = [];
  const fetchImpl = async (_url, opts) => {
    const [sys, user] = JSON.parse(opts.body).messages;
    const payload = JSON.parse(user.content);
    let reply;
    if (payload.tokens) {
      plans.push(payload);
      assert.ok(planningCutIds(payload).includes(`g${cut - 1}`));
      reply = {semanticCutsAfter: [`g${cut - 1}`]};
    } else {
      const row = payload.sentences.flat();
      if (row.length === 1 && t.zh.includes(null)) {
        repairs.push(row[0].text);
        reply = {screens: []}; // bounded hole repair also returns no usable translation
      } else {
        all.push({payload, system:sys.content});
        reply = {screens: t.joined ? [screen(0, t.zh[0], 1)] :
          (t.followHint && all.length === 2) ? [screen(0, t.zh.join('，'), 1)] :
          t.zh.flatMap((text, i) => text === null ? [] : [screen(i, text)])};
      }
    }
    return {ok:true, status:200, json:async () => ({choices:[{message:{content:JSON.stringify(reply)}}]})};
  };
  let result, fault;
  try {
    result = await C.translateContextBlock({cues, bypassBoundary, lenient:true, apiBaseUrl:'https://offline.invalid/v1', apiModel:'offline', fetchImpl});
  } catch (e) { fault = e; }
  if (fault && !(t.followHint && /exceeds maxTo/.test(fault.message))) throw fault;
  assert.equal(plans.length, bypassBoundary ? 0 : 1);
  assert.ok(all.length > 0 && all.length <= 2);
  const first = all[0].payload;
  assert.deepEqual(first.sentences.flat().map(p => p.id), ['u0','u1']);
  assert.deepEqual(first.sentences.flat().map(p => p.text.replace(/[.?!]$/, '')), t.raw.map(x => x.replace(/[.?!]$/, '')));
  assert.equal(first.sentences.length, t.groups || 1);
  if (t.lock) assert.equal(first.maxTo?.u0, 'u0');
  if (all.length === 2) {
    assert.deepEqual(all[1].payload, first);
    assert.match(all[1].system, /只覆盖残片原文/);
  }
  if (t.zh.includes(null)) assert.deepEqual(repairs, [t.raw[t.zh.indexOf(null)]]);
  else assert.deepEqual(repairs, []);
  function expect(label, actual, expected) {
    try { assert.deepEqual(actual, expected); }
    catch (e) { if (!(e instanceof assert.AssertionError)) throw e; notes.push(`${label} expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`); }
  }
  if (t.once) expect('translationCalls', all.length, 1);
  if (fault) expect('valid-first-result-lost', fault.message, null);
  if (result) {
    const {segments, units} = result;
    assert.deepEqual(segments.map(s => s.translation), t.zh.map(x => x || ''));
    const replay = C.materializeReadableSemanticUnits(JSON.parse(JSON.stringify(segments)), cues, {requireIntegrity:true});
    expect('cache-vs-fresh', replay, units);
    const visible = units.map(u => [u.tokenStart, u.tokenEnd, u.translation]);
    if (t.split) expect('screens', visible, [[0, cut, (t.zh[0] || '').replace(/。+$/, '')], [cut, timeline.tokens.length, t.zh[1] || '']]);
    if (t.merge) expect('merged', visible, [[0, timeline.tokens.length, t.merge]]);
    if (t.gap) expect('pause', units.map(u => [u.startMs, u.endMs]), cues.map(c => [c.start, c.end]));
    if (t.lock && units.length === 1) notes.push(`displayWidth=${C.semanticDisplayWidth(units[0].originalText)} (maxTo.u0=u0)`);
  }
  return {issues:notes.filter(n => !n.startsWith('displayWidth=')), log:`calls=${all.length} repair=${repairs.length} ${notes.join(' | ')}`};
}
(async () => {
  for (const t of cases) for (const fast of [true, false]) {
    const id = `${fast ? 'first' : 'regular'}/${t.id}`;
    try {
      const {issues, log} = await check(t, fast);
      const status = issues.length ? 'FAIL' : 'PASS';
      counts[status]++;
      console.log(status, id, log);
    } catch (e) { counts.ERROR++; console.error('ERROR', id, e.stack); }
  }
  assert.equal(counts.PASS + counts.FAIL + counts.ERROR, cases.length * 2);
  console.log('RESULT', counts, 'synthetic fixtures, offline transport; planner calls excluded from calls');
  process.exitCode = counts.ERROR ? 2 : counts.FAIL ? 1 : 0;
})().catch(e => {console.error(e); process.exitCode = 2;});
