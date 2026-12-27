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
    endMs:(index+1)*10000, cues:[{index, start:index*10000, end:(index+1)*10000, content:"clip " + index}]}));
  const state = {clips, cues:clips[0].cues, clipState:{}, clipInflight:{}, clipBackoff:{},
    clipRevived:{}, clipUnits:{}, translationInflight:{}, requestGeneration:1, timelineEpoch:1,
    currentClipIdx:0, lastPrefetchMs:-1e9, segmentationMode:"block", videoEl:{paused:true,currentTime:1}};
  const config = {enabled:true, apiBaseUrl:"fixture", apiModel:"fixture", apiKey:"fixture"};
  const timers = new Set(), later = [], sent = [];
  const ctx = vm.createContext({state, config, console, document:{hidden:false},
    Core:{...Core, translateContextBlock: async ({cues}) => {
      sent.push(cues[0].index);
      const timeline = Core.buildCanonicalTokenTimeline(cues);
      const segment = {segmentId:"b0", tokenStart:0, tokenEnd:timeline.tokens.length,
        sourceFingerprint:timeline.sourceFingerprint, translation:"已翻译"};
      segment.integrity = Core.semanticSegmentIntegrity(segment);
      const segments = [segment];
      return {segments, units:Core.materializeReadableSemanticUnits(segments,cues,{requireIntegrity:true})};
    }},
    PREFETCH_INTERVAL_MS:1500, RETRY_INTERVAL_MS:1000, SEEK_SETTLE_MS:100,
    setTimeout:fn=>{later.push(fn);return fn;}, clearTimeout(){},
    setInterval:fn=>{timers.add(fn);return fn;}, clearInterval:fn=>timers.delete(fn),
    currentClipLatencyMs:()=>60000, ensureGate:()=>gate,
    translationIdentitySnapshot:()=>config, clipCacheKey:c=>String(c.index),
    beginRuntimeRequest:()=>({}), isRuntimeRequestCurrent:()=>true, endRuntimeRequest(){},
    readVerifiedClipCache:async()=>null, writeEntry:async()=>{}, CACHE_ENTRY_PREFIX:"fixture:", CACHE_MAX_ENTRIES:3,
    fetchTranslation(){throw Error("no network");},
    recordClipLatency(){}, commitPendingUsage(){}, rebuildRenderTimeline(){},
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
    section("function currentTimeMs(","/**"),
    section("function startPrefetchLoop(","function bindVideo("),
    section("function onSeeking(","function teardownRuntime(")
  ].join("\n"),ctx);
  function drain() { while (later.length) later.shift()(); }
  function seek(idx) { state.videoEl.currentTime=clips[idx].startMs/1000+1; ctx.onSeeking(); ctx.onSeeked(); drain(); }
  return {ctx, state, gate, sent, timers, drain, seek};
}
function renderFixture() {
  const f=fixture(), {ctx,state}=f;
  const row=()=>({classList:{add(){},remove(){},toggle(){}}});
  const r=state.renderer={isConnected:true, dataset:{}, _orig:row(), _trans:row(), querySelector:()=>null};
  Object.assign(ctx,{currentPageVideoId:()=>state.videoId,updateNativeCaptionVisibility(){},fitSubtitleRows(){}});
  ctx.config.showOriginal=true;
  state.videoId="fixture";
  state.firstClipReady=true;
  for(const c of state.clips) state.clipState[c.index]="done";
  // R5 media timestamps and display windows, with distinct stand-in strings for each pair.
  state.renderUnits=[
    {start:94296,end:97795,clipIdx:9,unitId:"a",originalText:"first",translation:"第一屏"},
    {start:97795,end:100795,clipIdx:9,unitId:"b",originalText:"second",translation:"第二屏"},
    {start:142453,end:146495,clipIdx:14,unitId:"old",originalText:"later",translation:"旧屏"}
  ];
  return {...f,v:state.videoEl,paint:()=>[r._orig.textContent,r._trans.textContent,r.dataset.unitId||""]};
}
const cases = [];
cases.push(["warm backward seek paints both rows on seeked and tracks the clock before debounce",async()=>{
  for(const paused of [false,true]) {
    const {ctx,state,v,paint,sent,drain}=renderFixture();
    v.paused=paused; v.currentTime=144.50991; ctx.onRenderTick();
    assert.deepEqual(paint(),["later","旧屏","old"]);
    ctx.onSeeking(); v.currentTime=94.823894; ctx.onRenderTick();
    assert.deepEqual(paint().slice(0,2),["",""]); // still dragging
    ctx.onSeeked();
    assert.deepEqual(paint(),["first","第一屏","a"],"94.824s: first seeked paint, before any timer or frame");
    assert.equal(state.seeking,true,"wait and prefetch must remain debounced");
    if(!paused) {
      v.currentTime=95.368996; ctx.onRenderTick(); assert.deepEqual(paint(),["first","第一屏","a"]);
      v.currentTime=97.795; ctx.onRenderTick(); assert.deepEqual(paint(),["second","第二屏","b"]);
      v.currentTime=100.795; ctx.onRenderTick(); assert.deepEqual(paint(),["","",""]);
    }
    drain(); await flush();
    assert.equal(v.paused,paused);
    assert.deepEqual(paint(),paused?["first","第一屏","a"]:["","",""]);
    assert.deepEqual(sent,[],"warm window must not be translated again");
  }
}]);
cases.push(["a new drag cancels the warm preview; cold wait and prefetch only start after settle",async()=>{
  const {ctx,state,v,paint,sent,drain}=renderFixture(), waits=[];
  state.firstClipReady=false; state.waitPausedAt=1;
  ctx.maybePauseForFirstTranslation=i=>waits.push(i);
  delete state.clipState[15];
  state.renderUnits.push({start:150000,end:160000,clipIdx:15,unitId:"cold",originalText:"pending",translation:null});
  ctx.onSeeking(); v.currentTime=94.296; ctx.onSeeked();
  assert.deepEqual(paint(),["first","第一屏","a"]);
  ctx.onSeeking(); ctx.requestRender();
  assert.deepEqual(paint(),["","",""]);
  v.currentTime=151; ctx.onSeeked(); ctx.onRenderTick(); await flush();
  assert.deepEqual(paint(),["","",""]);
  assert.deepEqual(waits,[]); assert.deepEqual(sent,[]);
  drain(); await flush();
  assert.deepEqual(waits,[15]); assert.deepEqual(sent,[15]);
  assert.equal(v.paused,true);
}]);
cases.push(["seek into silence, an ad or another video cannot show the old pair",async()=>{
  for(const mode of ["silence","ad-showing","ad-interrupting","spa"]) {
    const {ctx,state,v,paint,drain}=renderFixture();
    v.currentTime=144.50991; ctx.onRenderTick(); ctx.onSeeking();
    v.currentTime=mode==="silence"?100.795:94.824;
    state.renderer.parentElement={classList:{contains:name=>mode===name}};
    if(mode==="spa") {
      ctx.currentPageVideoId=()=>"next";
      ctx.resetForNewVideo=()=>{state.renderUnits=[];};
    }
    ctx.onSeeked(); assert.deepEqual(paint(),["","",""],mode);
    if(mode==="spa") assert.equal(state.videoId,null);
    drain(); assert.deepEqual(paint(),["","",""],mode);
  }
}]);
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
cases.push(["an old in-flight block cannot start another request after seek unless still needed",async()=>{
  for (const mode of ['away','back','export','same-window']) {
    const {ctx,state,seek}=fixture();
    const finish=ctx.Core.translateContextBlock, requests=[],receipts=[];
    let release;
    const held=new Promise(resolve=>{release=resolve;});
    ctx.fetchTranslation=async(_url,phase)=>{requests.push(phase);if(phase==='first')await held;};
    ctx.commitPendingUsage=(_c,pending)=>receipts.push(...pending.splice(0).map(x=>x.phase));
    ctx.Core.translateContextBlock=async opts=>{
      if(opts.cues[0].index===1) {
        await opts.fetchImpl('fixture','first');opts.onUsage({total_tokens:12},'translation');
        await opts.fetchImpl('fixture','repair');opts.onUsage({total_tokens:8},'repair');
      }
      return finish(opts);
    };
    seek(0);await flush();assert.deepEqual(requests,['first']);
    const job=state.srtJob={generation:1,status:'running',completedUnits:0,completedBatches:0};
    const task=mode==='export' && ctx.translateFullSrtBatch([{idx:1,clip:state.clips[1]}],job,{},'block');
    seek(mode==='same-window'?1:15);
    if(mode==='back')seek(0);
    release();await task;await flush();
    if(mode==='away') {
      assert.deepEqual(requests,['first'],'stale follow-up reached the transport');
      assert.deepEqual(receipts,['translation']);assert.equal(ctx.getBackoff(1).fails,0);
      assert.equal(state.clipState[1],undefined);assert.equal(state.clipInflight[1],false);
      seek(1);await flush();assert.deepEqual(requests,['first','first','repair']);
    } else {
      assert.deepEqual(requests,['first','repair']);assert.deepEqual(receipts,['translation','repair']);
      if(task)assert.equal(job.completedBatches,1);
    }
    assert.equal(state.clipState[1],'done');
  }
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
cases.push(["budget by playback time: no distant requests on a short visit, no holes on continuation",async()=>{
  const {ctx,state,drain,sent}=fixture();
  ctx.currentClipLatencyMs=()=>8000;
  const clips=state.clips.map((c,i)=>({...c,startMs:30000*i,endMs:30000*(i+1)}));
  state.clips=clips;
  state.videoEl.playbackRate=1;
  ctx.prefetchAround(0,true); drain(); await flush();
  assert.deepEqual(sent,[0,1],"two minutes of speculative translation for a short visit");
  state.videoEl.playbackRate=2;
  ctx.prefetchAround(1000,false); await flush();
  assert.ok(sent.includes(2),"fast playback must extend lead in media time");
  state.videoEl.playbackRate=1;
  for(let ms=2000;ms<720000;ms+=1000) {
    state.videoEl.currentTime=ms/1000;
    ctx.prefetchAround(ms,false); await flush();
    assert.equal(state.clipState[Math.floor(ms/30000)],'done');
  }
  assert.deepEqual(sent,clips.map(c=>c.index));
  ctx.currentClipLatencyMs=()=>60000;
  assert.deepEqual(Array.from(ctx.playbackPlan(0)),Core.planTranslationWindow({currentIdx:0,clipCount:24,
    remainMsInCurrent:30000,avgClipDurationMs:30000,requestLatencyMs:60000}).plan);
}]);
cases.push(["do not retry a stale distant failure after a seek; resume on return",async()=>{
  const {ctx,state,timers,sent,seek}=fixture();
  seek(15); await flush();
  state.clipState[1]='error'; ctx.ensureRetryScheduler(); ctx.retryTick(); await flush();
  assert.ok(!sent.includes(1),'left-behind clip retried outside current playback window');
  assert.equal(timers.has(state.retryTimer),false);
  seek(1); await flush();assert.equal(sent.filter(i=>i===1).length,1);
}]);
cases.push(["stable timeline does not rescan every clip; same-length replacement refreshes stats",async()=>{
  const {ctx,state}=fixture();let hits=0;
  state.clips=state.clips.map(c=>({...c,get endMs(){hits++;return c.endMs;}}));
  const first=ctx.playbackPlan(0);hits=0;
  for(let i=0;i<30;i++)assert.deepEqual(ctx.playbackPlan(0),first);
  assert.ok(hits<180,'full clip scan on each tick: '+hits);
  state.clips=state.clips.map((c,i)=>({...c,startMs:90000*i,endMs:90000*(i+1)}));
  assert.ok(ctx.playbackPlan(0).length<first.length);
}]);
cases.push(["an unchanged rendered pair skips status recomputation but a real change still paints",async()=>{
  const {v,ctx,state,paint}=renderFixture(); let flags=0;
  ctx.Core.clipDisplayFlags=(...a)=>{flags++;return Core.clipDisplayFlags(...a)};
  v.currentTime=95; for(let i=0;i<30;i++)ctx.onRenderTick();
  assert.ok(flags<=1,'status object per frame: '+flags);
  let fits=0;ctx.fitSubtitleRows=()=>{fits++;};
  state.renderUnits=state.renderUnits.map(u=>({...u}));ctx.onRenderTick();
  assert.equal(fits,0,'rebuilding a distant block must not measure the current pair again');
  Object.assign(state.renderUnits[0],{tokenStart:3,tokenEnd:6,sourceFingerprint:'new'});
  ctx.onRenderTick();
  assert.equal(state.renderer.dataset.sourceFingerprint,'new');
  assert.equal(state.renderer.dataset.tokenStart,'3');
  assert.equal(state.renderer.dataset.tokenEnd,'6');
  assert.deepEqual(paint(),['first','第一屏','a']);
  state.renderUnits[0].translation='已更新'; ctx.onRenderTick();
  assert.deepEqual(paint(),['first','已更新','a']);
  state.renderUnits[0].translation=null;state.clipState[9]='error';ctx.config.showLoading=true;ctx.onRenderTick();
  assert.equal(paint()[1],'重试中…');
}]);
cases.push(["URL identity parsed once per exact route, including empty ids and back navigation",async()=>{
  let reads=0; const env=vm.createContext({state:{}, location:{href:'https://www.youtube.com/watch?v=abc1234XYZ0'},
    Core:{pageVideoId:href=>{reads++;return Core.pageVideoId(href);}}});
  vm.runInContext(src.slice(src.indexOf('  function currentPageVideoId('),src.indexOf('  function manifestIdentity(')),env);
  const start=env.location.href;
  for(const url of [start,start+'1','https://www.youtube.com/',start]) {
    env.location.href=url;for(let i=0;i<50;i++)assert.equal(env.currentPageVideoId(),Core.pageVideoId(url)||'');
  }
  assert.equal(reads,4);
}]);
cases.push(["fit resets both scales before measuring and does not interleave DOM writes with reads",async()=>{
  let dirty=true, layouts=0;
  function measure(w){if(dirty)layouts++;dirty=false;return w;}
  function row(w){return {get scrollWidth(){return measure(w)},style:{setProperty(k,x){dirty=true;this[k]=x}},classList:{toggle(k,b){dirty=true;this[k]=b}}}}
  const r={_orig:row(1000),_trans:row(1200),get clientWidth(){return measure(1000);}};
  const env=vm.createContext({state:{renderer:r}});
  vm.runInContext(src.slice(src.indexOf('  function fitSubtitleRows('),src.indexOf('  function setupFontObserver(')),env);
  env.fitSubtitleRows();assert.equal(r._orig.style['--ds-fit-scale'],'0.96');assert.equal(r._trans.style['--ds-fit-scale'],'0.85');
  assert.equal(r._trans.classList['dualsub-overflow'],true); assert.equal(layouts,1);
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
