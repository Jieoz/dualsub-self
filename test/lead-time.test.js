"use strict";
const assert = require("node:assert/strict");
const {test} = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const Core = require("../core.js");
const source = fs.readFileSync(path.join(__dirname, "../isolated.js"), "utf8");
const flush = () => new Promise(resolve => setImmediate(resolve));

// Run the content script without its Chrome startup. Keep the real request gate,
// completion checks, latency sampler, wait timers and render timeline together.
function fixture({position=152, rate=1, paused=false, concurrency=4}={}) {
  let now = 1, seq = 0;
  const timers = new Map(), requests = new Map(), plays = [];
  const video = {paused, currentTime:position/1000, playbackRate:rate,
    pause() { this.paused=true; },
    play() { this.paused=false; plays.push({at:now, text:s.renderUnits[0]?.translation}); return Promise.resolve(); }};
  const timer = (fn, ms, repeat) => { timers.set(++seq, {fn, ms, repeat, due:now+ms}); return seq; };
  function advance(ms) {
    const end=now+ms;
    for (;;) {
      const due=[...timers].filter(([,t])=>t.due<=end).sort((a,b)=>a[1].due-b[1].due)[0];
      if (!due) break;
      const [key,t]=due; now=t.due;
      if (t.repeat) t.due+=t.ms; else timers.delete(key);
      t.fn();
    }
    now=end;
  }
  const c=vm.createContext({console, AbortController, Date:{now:()=>now},
    location:{hostname:"www.youtube.com", origin:"https://www.youtube.com"},
    window:{addEventListener(){}}, CHANNEL:"fixture", SITE:Core.siteAdapterFor("www.youtube.com"),
    Core:{...Core, translateContextBlock:opts=>new Promise(resolve=>{
      requests.set(opts.cues[0].index, {opts, resolve});
    })},
    chrome:{runtime:{onMessage:{addListener(){}}}}, document:{hidden:false, querySelector:()=>video},
    setTimeout:(fn,ms)=>timer(fn,ms,false), setInterval:(fn,ms)=>timer(fn,ms,true),
    clearTimeout:k=>timers.delete(k), clearInterval:k=>timers.delete(k)});
  const start=source.indexOf("  var STORAGE_KEY ="), end=source.indexOf("  loadConfig().then(");
  assert.ok(start>0 && end>start);
  vm.runInContext('"use strict";\n'+source.slice(start,end),c);
  Object.assign(c.config,{enabled:true, waitForFirstTranslation:true, globalConcurrency:concurrency,
    apiBaseUrl:"https://fixture.invalid", apiModel:"fixture", apiKey:"fixture"});
  Object.assign(c,{readVerifiedClipCache:async()=>null, writeEntry:async()=>{},
    fetchTranslation(){throw Error("no network");}, syncLoops(){}, requestRender(){}, updateNativeCaptionVisibility(){}});
  const s=c.state;
  s.videoEl=video; s.timelineSnapshot={sourceFingerprint:"fixture"};
  s.clips=[[4220,16559],[16559,45460],[45460,72875]].map(([startMs,endMs],index)=>({index,startMs,endMs,
    cues:[{index,start:startMs,end:endMs,content:"Clip number " + index + "."}]}));
  async function startWait() {
    c.maybePauseForFirstTranslation(0);
    c.prefetchAround(c.currentTimeMs(),true);
    advance(0); await flush();
    assert.equal(video.paused,true);
  }
  async function finish(idx) {
    const {opts, resolve}=requests.get(idx);
    const timeline=Core.buildCanonicalTokenTimeline(opts.cues);
    const segment={segmentId:"b0", tokenStart:0, tokenEnd:timeline.tokens.length,
      sourceFingerprint:timeline.sourceFingerprint, translation:"译文" + idx};
    segment.integrity=Core.semanticSegmentIntegrity(segment);
    const segments=[segment];
    resolve({segments,units:Core.materializeReadableSemanticUnits(segments,opts.cues,{requireIntegrity:true})});
    await flush();
    assert.equal(s.clipState[idx],"done");
  }
  return {c,s,video,timers,requests,plays,advance,startWait,finish};
}

test("stored legacy shadow and stroke switches survive player startup defaults", async()=>{
  const {c}=fixture();
  const saved={shadow:false,stroke:false,bottomOffset:11};
  c.chrome.storage={local:{get:([key],done)=>done({[key]:saved})}};
  const legacy=await c.loadConfig();
  assert.deepEqual([legacy.shadowStrength,legacy.strokeWidth,legacy.bottomOffset,legacy.waitForFirstTranslation],
    ["none",0,11,Core.DEFAULT_CONFIG.waitForFirstTranslation]);
  Object.assign(saved,{shadowStrength:"strong",strokeWidth:2});
  const modern=await c.loadConfig();
  assert.deepEqual([modern.shadowStrength,modern.strokeWidth],["strong",2]);
});

test("cold start plays at first verified completion with 16.407s left and a translating neighbour", async()=>{
  const f=fixture(); await f.startWait();
  assert.equal(f.requests.get(1).opts.bypassBoundary,true);
  f.advance(7149); await f.finish(0);
  assert.equal(f.s.clipLatencyEwma,7149);
  assert.equal(f.s.clipState[1],"pending");
  assert.deepEqual(f.plays,[{at:7150,text:"译文0"}],"first completion left playback paused until the neighbour");
  assert.equal(f.timers.size,0);
  f.advance(2862); await f.finish(1); assert.equal(f.plays.length,1);
});

test("settled cold seek can use its own lead; a late old callback cannot release it", async()=>{
  const f=fixture({position:18000});
  f.s.firstClipReady=true;
  f.c.onSeeking(); f.c.onSeeked(); f.advance(350); await flush();
  assert.equal(f.s.waitGateClipIdx,1); assert.equal(f.video.paused,true);
  assert.equal(f.requests.get(2).opts.bypassBoundary,true);
  f.advance(7000); f.c.maybeResumeAfterFirstTranslation(0); assert.equal(f.plays.length,0);
  await f.finish(1);
  assert.equal(f.s.clipState[2],"pending");
  assert.equal(f.video.paused,false,"long cold landing waited for the neighbour");
  assert.equal(f.timers.size,0);
});

for (const [name, opts, change, delay=7149] of [
  ["near the end, not the full duration", {position:16000}],
  ["2x playback", {rate:2}], ["invalid rate", {rate:0}],
  ["short wall-clock lead even with a fast model", {position:8000}, null, 500],
  ["slow observed translation", {}, null, 12000],
  ["slow previous samples", {}, f=>f.c.recordClipLatency(20000)],
  ["already slow neighbour despite fast previous samples", {}, f=>f.c.recordClipLatency(1000), 12000],
  ["no latency history", {}, f=>{f.c.recordClipLatency=()=>{};}],
  ["next cue overlaps the nominal end", {}, f=>{f.s.clips[1].startMs=9000;}],
  ["next is retrying", {}, f=>f.c.getBackoff(1).fail(1,"timeout")],
  ["next is in error", {}, f=>{f.s.clipState[1]="error";}],
  ["next is not in flight", {}, f=>{f.s.clipInflight[1]=false;}],
  ["aborted request", {}, f=>f.s.requestControllers[1].controller.abort()],
  ["manual pause", {paused:true}],
  ["dragging", {}, f=>f.c.onSeeking()]
]) test("keep waiting: "+name, async()=>{
  const f=fixture(opts); await f.startWait();
  f.advance(delay); if (change) change(f);
  await f.finish(0); f.advance(2100);
  assert.equal(f.s.firstClipReady,false); assert.equal(f.video.paused,true); assert.equal(f.plays.length,0);
  if (!change) {
    await f.finish(1); assert.equal(f.s.firstClipReady,true);
    assert.equal(f.video.paused,!!opts.paused); assert.equal(f.timers.size,0);
  }
});

test("pending behind the gate is not an active translation; partial coverage never earns lead", async()=>{
  const f=fixture({concurrency:1});
  let unblock;
  f.c.readVerifiedClipCache=clip=>clip.index===1 ? new Promise(r=>{unblock=r;}) : null;
  await f.startWait(); assert.equal(f.c.ensureGate().queued,2);
  assert.equal(f.s.clipInflight[1],true); assert.equal(f.s.clipState[1],"pending");
  f.advance(7000); await f.finish(0); f.advance(1100);
  assert.equal(f.requests.has(1),false); assert.equal(f.video.paused,true);
  const unit=f.s.clipUnits[0][0], end=unit.tokenEnd;
  unit.tokenEnd--; unblock(null); await flush(); assert.ok(f.requests.has(1));
  f.advance(2000); assert.equal(f.video.paused,true,"accepted partial translation");
  unit.tokenEnd=end; f.advance(2000);
  assert.equal(f.video.paused,false,"periodic check missed a newly active neighbour");
  assert.equal(f.timers.size,0);
});

test("an unready neighbour with short lead keeps the original 30s hard cap", async()=>{
  const f=fixture({position:16000}); await f.startWait();
  f.advance(7000); await f.finish(0);
  f.advance(22999); assert.equal(f.video.paused,true);
  f.advance(1); assert.equal(f.plays.length,1); assert.equal(f.timers.size,0);
});
