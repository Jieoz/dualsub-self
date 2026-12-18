"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const Core = require("../core.js");
const src = fs.readFileSync(path.join(__dirname, "..", "isolated.js"), "utf8");
const flush = () => new Promise(resolve => setImmediate(resolve));

// Run the actual playback scheduler and keyed translation path. Only the clock,
// storage, renderer and network edges are fixtures. Hold the gate to inspect admission.
function fixture() {
  const gate = Core.makeAdaptiveGate({max:1, min:1});
  const clips = Array.from({length:24}, (_, index) => ({index, startMs:index*10000,
    endMs:(index+1)*10000, cues:[{index, content:"clip " + index}]}));
  const state = {clips, cues:clips[0].cues, clipState:{}, clipInflight:{}, clipBackoff:{},
    clipRevived:{}, clipUnits:{}, translationInflight:{}, requestGeneration:1, timelineEpoch:1,
    currentClipIdx:0, lastPrefetchMs:-1e9, segmentationMode:"block", videoEl:{paused:true}};
  const config = {enabled:true, apiBaseUrl:"fixture", apiModel:"fixture", apiKey:"fixture"};
  const timers = new Set(), later = [], sent = [];
  const ctx = vm.createContext({state, config, console, document:{hidden:false},
    Core:{...Core, translateContextBlock: async ({cues}) => {
      sent.push(cues[0].index);
      return {units:[{startMs:0,endMs:1000,translation:"已翻译"}]};
    }},
    PREFETCH_INTERVAL_MS:1500, RETRY_INTERVAL_MS:1000, SEEK_SETTLE_MS:100,
    setTimeout:fn=>{later.push(fn);return fn;}, clearTimeout(){},
    setInterval:fn=>{timers.add(fn);return fn;}, clearInterval:fn=>timers.delete(fn),
    currentTimeMs:()=>1000, currentClipLatencyMs:()=>60000, ensureGate:()=>gate,
    translationIdentitySnapshot:()=>config, clipCacheKey:c=>String(c.index),
    beginRuntimeRequest:()=>({}), isRuntimeRequestCurrent:()=>true, endRuntimeRequest(){},
    readVerifiedClipCache:async()=>null, writeCache:async()=>{}, fetchTranslation(){throw Error("no network");},
    recordClipLatency(){}, commitPendingUsage(){}, requestRender(){}, rebuildRenderTimeline(){},
    startRenderLoop(){}, stopRenderLoop(){}, maybePauseForFirstTranslation(){}, maybeResumeAfterFirstTranslation(){}
  });
  function section(first, next) {
    const start=src.indexOf("  "+first), end=src.indexOf("  "+next, start+1);
    assert.ok(start>=0 && end>start, "missing scheduler source: "+first);
    return src.slice(start,end);
  }
  vm.runInContext([
    section("function clipIdxAtIn(","async function readVerifiedClipCache("),
    section("function clipIdxAt(","/**"),
    section("async function loadOrTranslateClip(","function installCueTimeline("),
    section("function prefetchWindowIncomplete(","function usageSnapshot("),
    section("async function translateFullSrtBatch(","async function runFullSrtPreparation("),
    section("function retryTick(","function rebuildRenderTimeline("),
    section("function startPrefetchLoop(","function bindVideo("),
    section("function onSeeking(","function requestRender(")
  ].join("\n"),ctx);
  function drain() { while (later.length) later.shift()(); }
  function seek(idx) { ctx.currentTimeMs=()=>clips[idx].startMs+1000; ctx.onSeeking(); ctx.onSeeked(); drain(); }
  return {ctx, state, gate, sent, timers, drain, seek};
}
const cases = [];
cases.push(["paused window grows past four clips and stops at completion", async () => {
  const {ctx,state,sent,timers}=fixture();
  for(let i=0;i<4;i++) state.clipState[i]="done";
  state.lastPrefetchMs=1000;
  const plan=Core.planTranslationWindow({currentIdx:0, clipCount:state.clips.length,
    remainMsInCurrent:9000,avgClipDurationMs:10000,requestLatencyMs:60000}).plan;
  assert.ok(plan.length>4);
  ctx.syncLoops();
  assert.ok(timers.has(state.prefetchTimer), "paused at first four done must still schedule the deeper window");
  state.prefetchTimer(); await flush();
  assert.deepEqual(sent, plan.slice(4));
  if(state.prefetchTimer) state.prefetchTimer();
  assert.equal(timers.size,0,"no timer after paused window completes");
  assert.deepEqual(sent, plan.slice(4), "done clips must not be sent twice");
}]);
cases.push(["seek drops old queued work until reentry, without charging a failure",async()=>{
  const {ctx,state,gate,sent,seek}=fixture();
  let release;
  const blocker=gate.run(()=>new Promise(resolve=>{release=resolve;}));
  await flush();
  seek(0);
  assert.ok(gate.queued>4);
  seek(15);
  await flush();
  assert.equal(state.clipInflight[0],false);
  assert.equal(ctx.getBackoff(0).fails,0);
  const kept=gate.queued;
  for(let n=0;n<3;n++) ctx.retryTick();
  assert.equal(gate.queued,kept,"cancelled clips immediately requeued by retryTick");
  release(); await blocker; await flush();
  assert.equal(sent[0],15);
  assert.ok(sent.every(i=>i>=15));
  seek(0); await flush();
  assert.equal(sent.filter(i=>i===0).length,1);
  assert.equal(state.clipState[0],"done");
}]);
cases.push(["export survives seek even when sharing queued playback work",async()=>{
  for(const shared of [true,false]) {
    const {ctx,state,gate,sent,seek}=fixture();
    let release;
    const blocker=gate.run(()=>new Promise(resolve=>{release=resolve;}));
    await flush();
    if(shared) seek(0);
    const job=state.srtJob={generation:1,status:"running",completedUnits:0,completedBatches:0};
    const exportTask=ctx.translateFullSrtBatch([{idx:1,clip:state.clips[1]}],job,{},"block");
    seek(15);
    release(); await blocker; await exportTask; await flush();
    assert.equal(job.completedBatches,1);
    assert.equal(sent.filter(i=>i===1).length,1);
    assert.equal(sent[0],15);
  }
}]);
cases.push(["seek revives only the target and supersedes deferred prefetch",async()=>{
  const {ctx,state,sent,seek}=fixture();
  for (const i of [15,16]) {
    const bo=ctx.getBackoff(i);
    for(let n=0;n<6;n++) bo.fail(Date.now(),"429");
    state.clipState[i]="failed";
  }
  ctx.prefetchAround(1000,true);
  seek(15); await flush();
  assert.ok(!sent.includes(16),"adjacent clip must keep cooldown");
  assert.equal(state.clipState[16],"failed");
  assert.ok(sent.includes(15));
  assert.ok(sent.every(i=>i===0 || i>=15),"old deferred callback submitted after seek");
}]);
cases.push(["new seek invalidates a deferred old window even before its queue admission",async()=>{
  const {ctx,sent,drain}=fixture();
  ctx.prefetchAround(1000,true);
  ctx.prefetchAround(151000,true);
  drain(); await flush();
  assert.ok(sent.includes(15));
  assert.deepEqual(sent.filter(i=>i<15),[0],"old in-flight clip may finish but its neighbors must not start");
}]);
cases.push(["last failed next clip retains a bounded retry after playback pauses",async()=>{
  const {ctx,state,sent,timers}=fixture();
  let now=10000;
  ctx.Date={now:()=>now};
  // The CommonJS copy otherwise reads the real host clock inside tryRevive/shouldTry.
  vm.runInContext(fs.readFileSync(path.join(__dirname,"..","core.js"),"utf8"),ctx);
  ctx.Core.makeBackoff=ctx.DualsubCore.makeBackoff;
  const bo=ctx.getBackoff(1);
  for (let i=0;i<6;i++) bo.fail(now,"429");
  state.clipState[1]="error";
  ctx.ensureRetryScheduler(); ctx.retryTick();
  assert.equal(state.clipState[1],"failed");
  assert.ok(timers.has(state.retryTimer),"last failed candidate lost cooldown timer");
  now+=44999; state.retryTimer(); await flush(); assert.deepEqual(sent,[]);
  now++; state.retryTimer(); await flush(); assert.deepEqual(sent,[1]);
  if (state.retryTimer) state.retryTimer();
  assert.equal(timers.size,0);
}]);
cases.push(["overlapping seek promotes the previously queued target",async()=>{
  const {gate,sent,seek}=fixture();
  let release;
  const blocker=gate.run(()=>new Promise(resolve=>{release=resolve;}));
  await flush(); seek(0); seek(5); release(); await blocker; await flush();
  assert.deepEqual(sent.slice(0,2),[5,6]);
  assert.equal(new Set(sent).size,sent.length);
}]);
cases.push(["backward seek promotes target ahead of old high-priority neighbor",async()=>{
  const {gate,sent,seek}=fixture();
  let release;
  const blocker=gate.run(()=>new Promise(resolve=>{release=resolve;}));
  await flush(); seek(5); seek(3); release(); await blocker; await flush();
  assert.deepEqual(sent.slice(0,2),[3,4]);
  assert.equal(new Set(sent).size,sent.length);
}]);
cases.push(["access denial does not keep a failed clip timer alive",async()=>{
  const {ctx,state,timers,sent}=fixture();
  state.accessError={code:403}; state.clipState[0]="failed";
  ctx.ensureRetryScheduler(); ctx.retryTick(); await flush();
  assert.equal(timers.size,0); assert.deepEqual(sent,[]);
}]);
cases.push(["cold landing uses the first-screen path only for the two waiting clips",async()=>{
  const {ctx,state,seek}=fixture(), modes=[];
  state.waitGateClipIdx=15; state.waitPausedAt=1; state.firstClipReady=false;
  ctx.config.waitForFirstTranslation=true;
  const translate=ctx.Core.translateContextBlock;
  ctx.Core.translateContextBlock=opts=>{
    modes.push([opts.cues[0].index,opts.bypassBoundary]); return translate(opts);
  };
  seek(15); await flush();
  assert.deepEqual(modes.slice(0,3),[[15,true],[16,true],[17,false]]);
  state.firstClipReady=true; state.waitPausedAt=null;
  seek(3); await flush();
  assert.deepEqual(modes.find(([i])=>i===3),[3,false]);
}]);
async function verify(filter) {
  let passed=0;
  for (const [name,run] of cases) {
    if(filter && !name.includes(filter)) continue;
    await run(); passed++; console.log("PASS prefetch "+name);
  }
  assert.ok(passed>0); return passed;
}
module.exports=verify;
if(require.main===module) verify(process.argv[2]).catch(e=>{console.error(e); process.exitCode=1;});
