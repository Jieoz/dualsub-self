"use strict";
const assert = require("node:assert/strict");
const {test} = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const Core = require("../core.js");
const src = fs.readFileSync(path.join(__dirname, "..", "isolated.js"), "utf8");
const PREFIX = "dualsub:cache-entry-v90:";
const flush = () => new Promise(resolve => setImmediate(resolve));
function section(first, next) {
  const start = src.indexOf("  " + first), end = src.indexOf("  " + next, start + 1);
  assert.ok(start >= 0 && end > start, "missing production section: " + first);
  return src.slice(start, end);
}
function fixture() {
  const cues = Array.from({length:9}, (_, index) => ({start:index*4000, end:index*4000+3000,
    content:"Sentence " + String.fromCharCode(65+index) + "."}));
  const clip = {index:0, startMs:0, endMs:35000, cues};
  const state = {clips:[clip], cues, clipState:{}, clipInflight:{}, clipBackoff:{}, clipRevived:{},
    clipUnits:{}, translationInflight:{}, requestGeneration:1, timelineEpoch:1, segmentationMode:"block",
    requestControllers:[], cacheWriteChain:Promise.resolve(), cacheWriteSeq:0,
    apiUsage:{}, timelineSnapshot:{sourceFingerprint:"fixture"}};
  const config = {enabled:true, apiBaseUrl:"fixture", apiModel:"fixture", apiKey:"fixture", maxLineChars:48};
  const data = {}, warnings = [], reads = [], removed = [], timers = new Map();
  let sent=0, result;
  const gate = Core.makeAdaptiveGate({max:1,min:1});
  const ctx = vm.createContext({state, config, Core:{...Core, translateContextBlock:async()=>{sent++; return result;}},
    AbortController, console:{warn:(...args)=>warnings.push(args)}, CACHE_ENTRY_PREFIX:PREFIX, CACHE_MAX_ENTRIES:3,
    chrome:{storage:{local:{get(keys, cb) { reads.push(keys); const out={};
      for(const key of keys || Object.keys(data)) if(data[key]) out[key]=structuredClone(data[key]); cb(out); },
      set(obj, cb) { Object.assign(data, structuredClone(obj)); cb(); },
      remove(keys, cb) { for(const key of keys) {removed.push(key); delete data[key];} cb(); }}}},
    setTimeout(fn) {const key={}; timers.set(key,fn); return key;}, clearTimeout:key=>timers.delete(key),
    translationIdentitySnapshot:()=>config, clipCacheKey:c=>String(c.index), clipCueFingerprint:()=>"fixture", ensureGate:()=>gate,
    fetchTranslation(){throw Error("network forbidden");}, recordClipLatency(){}, commitPendingUsage(){},
    ensureRetryScheduler(){}, maybePauseForFirstTranslation(){}, maybeResumeAfterFirstTranslation(){},
    requestRender(){}, updateNativeCaptionVisibility(){}, usageDelta:()=>({})});
  vm.runInContext([
    section("function beginRuntimeRequest(","// 保底渲染节拍"),
    section("function storageGet(","function clipCueFingerprint("),
    section("function readCacheEntry(","var CHANNEL_OUT"),
    section("function clipIdxAtIn(","function fetchTranslation("),
    section("async function loadOrTranslateClip(","function installCueTimeline("),
    section("function getBackoff(","function usageSnapshot("),
    section("function fullSrtStatus(","function startFullSrtPreparation("),
    section("function rebuildRenderTimeline(","/* =====================================================\n   * 渲染叠加层")
  ].join("\n"),ctx);
  function valid() {
    const timeline=Core.buildCanonicalTokenTimeline(cues);
    const segments=cues.map((cue,index)=>{
      const start=index*2, end=start+2;
      const seg={segmentId:"b"+index,tokenStart:start,tokenEnd:end,
        sourceFingerprint:timeline.sourceFingerprint,
        sourceTextHash:Core.hashCacheIdentity(timeline.tokens.slice(start,end).map(t=>t.text).join(" ")),
        translation:"这是译文"+String.fromCharCode(65+index)};
      seg.integrity=Core.semanticSegmentIntegrity(seg); return seg;
    });
    return {segments, units:Core.materializeReadableSemanticUnits(segments,cues,{requireIntegrity:true,maxVisualWidth:48})};
  }
  result=valid();
  function job() {return {status:"running", generation:state.requestGeneration, completedUnits:0,
    completedBatches:0, totalBatches:0, totalUnits:9, usageStart:{}};}
  async function settlePrune() {
    for(let i=0;i<10;i++) {await flush(); await state.cacheWriteChain;
      if(!timers.size) return;
      const pending=[...timers.values()]; timers.clear(); for(const fn of pending) fn();
    }
    throw Error("prune did not settle");
  }
  return {ctx,state,config,clip,data,reads,removed,warnings,valid,job,settlePrune,
    setResult:r=>{result=r;}, sent:()=>sent};
}

test("empty middle translation never reaches cache/done/progress; later preparation restores matching SRT",async()=>{
  const f=fixture(), bad=f.valid();
  bad.segments[4].translation=" "; bad.segments[4].integrity=Core.semanticSegmentIntegrity(bad.segments[4]);
  bad.units=Core.materializeReadableSemanticUnits(bad.segments,f.clip.cues,{requireIntegrity:true});
  f.setResult(bad);
  const job=f.job(); await f.ctx.runFullSrtPreparation(job);
  assert.equal(Object.keys(f.data).length,0,"incomplete translation was persisted");
  assert.match(job.error || "", /incomplete|coverage|translation/i, "failure must be completeness rejection, not a fixture error");
  assert.notEqual(f.state.clipState[0],"done");
  assert.equal(job.completedUnits,0); assert.equal(job.completedBatches,0); assert.equal(job.status,"failed");
  f.setResult(f.valid()); const recovered=f.job(); await f.ctx.runFullSrtPreparation(recovered);
  assert.equal(recovered.status,"completed"); assert.equal(recovered.completedUnits,9);
  assert.equal(f.state.clipState[0],"done");
  const srt=Core.buildSrt(f.state.renderUnits.map(u=>({...u,startMs:u.start,endMs:u.end})));
  assert.equal((srt.match(/-->/g)||[]).length,9); assert.ok(srt.includes("这是译文E"));
  const cached=await f.ctx.readVerifiedClipCache(f.clip,"block",{},1);
  assert.deepEqual(JSON.parse(JSON.stringify(cached.units)),f.state.clipUnits[0]);
});

test("the installed cache key skips a valid signed v30 entry and reuses its v31 replacement",async()=>{
  const f=fixture();
  vm.runInContext(section("function clipCueFingerprint(", "function translationIdentitySnapshot(") +
    section("function clipCacheKey(", "function readCacheEntry("),f.ctx);
  const current=f.ctx.Core.BLOCK_CONTRACT_VERSION;
  f.ctx.Core.BLOCK_CONTRACT_VERSION="block-v30";
  const oldKey=PREFIX+f.ctx.clipCacheKey(f.clip,"block",f.config);
  f.data[oldKey]={segments:f.valid().segments};
  assert.ok(await f.ctx.readVerifiedClipCache(f.clip,"block",f.config,1));
  f.ctx.Core.BLOCK_CONTRACT_VERSION=current;
  assert.equal(await f.ctx.readVerifiedClipCache(f.clip,"block",f.config,1),null);
  const result=await f.ctx.loadOrTranslateClip(f.clip,"block",20);
  assert.equal(f.sent(),1);
  const warm=await f.ctx.loadOrTranslateClip(f.clip,"block",20);
  assert.equal(warm.fromCache,true); assert.equal(f.sent(),1);
  assert.deepEqual(warm.units,result.units); assert.ok(f.data[oldKey]);
});

test("signed bad caches reject empty middle, empty tail and missing spans individually, then recover",async()=>{
  for(const fault of ["empty-middle","empty-tail","missing-middle","missing-tail","malformed"]) {
    const f=fixture(), bad=f.valid();
    if(fault.startsWith("empty")) {
      const seg=bad.segments[fault.endsWith("tail")?8:4]; seg.translation=" ";
      seg.integrity=Core.semanticSegmentIntegrity(seg);
    } else if(fault.startsWith("missing")) bad.segments.splice(fault.endsWith("tail")?8:4,1);
    else bad.segments=null;
    f.data[PREFIX+"0"]={segments:bad.segments};
    f.data[PREFIX+"unrelated"]={keep:true};
    assert.equal(await f.ctx.readVerifiedClipCache(f.clip,"block",f.config,1),null,fault);
    assert.ok(!f.data[PREFIX+"0"],fault+" must invalidate only the rejected entry");
    assert.deepEqual(f.removed,[PREFIX+"0"]); assert.deepEqual(f.data[PREFIX+"unrelated"],{keep:true});
    const j=f.job(); await f.ctx.runFullSrtPreparation(j);
    assert.equal(j.status,"completed"); assert.equal(j.completedUnits,9); assert.equal(f.sent(),1);
    const cached=await f.ctx.loadOrTranslateClip(f.clip,"block",20);
    assert.equal(cached.fromCache,true); assert.equal(f.sent(),1);
  }
});

test("network missing middle/tail units fail before cache and playback done, retaining backoff",async()=>{
  for(const index of [4,8]) {
    const f=fixture(), bad=f.valid(); bad.units.splice(index,1); f.setResult(bad);
    await f.ctx.translateClip(0,100);
    assert.equal(f.state.clipState[0],"error"); assert.equal(f.ctx.getBackoff(0).fails,1);
    assert.equal(Object.keys(f.data).length,0); assert.ok(!f.state.clipUnits[0]);
    const job=f.job(); await f.ctx.runFullSrtPreparation(job);
    assert.equal(job.status,"failed"); assert.equal(job.completedUnits,0); assert.equal(job.completedBatches,0);
    f.setResult(f.valid()); const recovered=f.job(); await f.ctx.runFullSrtPreparation(recovered);
    assert.equal(recovered.completedUnits,9); assert.equal(f.ctx.getBackoff(0).fails,0);
  }
});

test("full-track export refuses stale partial done state and restores full source/SRT agreement",async()=>{
  const f=fixture(), partial=f.valid().units; partial.splice(4,1);
  f.state.clipState[0]="done"; f.state.clipUnits[0]=partial;
  const start=src.indexOf('    if (msg.type === "export-srt")');
  const end=src.indexOf("\n  });",start);
  vm.runInContext("function exportReply() { var msg={type:'export-srt'}; var reply; var sendResponse=x=>{reply=x;}; " +
    src.slice(start,end).replace("return true;","return reply;")+" }",f.ctx);
  assert.equal(f.ctx.exportReply().ok,false,"missing translated source must not export as complete");
  const j=f.job(); await f.ctx.runFullSrtPreparation(j);
  assert.equal(j.completedUnits,9); assert.equal(j.status,"completed");
  const reply=f.ctx.exportReply(); assert.equal(reply.ok,true); assert.equal(reply.units.length,9);
  const srt=Core.buildSrt(reply.units);
  for(const cue of f.clip.cues) assert.ok(srt.includes(cue.content));
});

test("burst cache writes coalesce full scans and keep newest entries within capacity",async()=>{
  const f=fixture();
  f.ctx.Date={now:()=>10000}; // Same-millisecond writes must still evict oldest.
  const writes=Array.from({length:12},(_,i)=>f.ctx.writeEntry(PREFIX,"key"+i,{segments:f.valid().segments},3,1));
  assert.ok((await Promise.all(writes)).every(Boolean)); await f.settlePrune();
  assert.equal(f.reads.filter(keys=>keys===null).length,1,"one full scan per write burst");
  assert.equal(Object.keys(f.data).length,3); assert.equal(f.removed.length,9);
  assert.deepEqual(Object.keys(f.data).sort(),[PREFIX+"key9",PREFIX+"key10",PREFIX+"key11"].sort());
});

test("cancelled export waiter shares playback translation without claiming progress",async()=>{
  const f=fixture(); let release;
  f.ctx.Core.translateContextBlock=()=>new Promise(resolve=>{release=resolve;});
  const playback=f.ctx.translateClip(0,100); await flush();
  const j=f.job(); const exporting=f.ctx.translateFullSrtBatch([{idx:0,clip:f.clip}],j,{},"block");
  j.cancelRequested=true; release(f.valid());
  await assert.rejects(exporting,{name:"AbortError"}); await playback;
  assert.equal(f.state.clipState[0],"done"); assert.equal(j.completedUnits,0); assert.equal(j.completedBatches,0);
  assert.ok(f.data[PREFIX+"0"]);
});

test("old generation completion cannot clear new playback inflight or mutate cache/progress",async()=>{
  const f=fixture(); let release;
  f.ctx.Core.translateContextBlock=()=>new Promise(resolve=>{release=resolve;});
  const old=f.ctx.translateClip(0,100); await flush();
  f.ctx.invalidateRuntimeRequests(); f.state.clipState={}; f.state.clipUnits={};
  f.state.clipInflight[0]=true;
  release(f.valid()); await old;
  assert.equal(f.state.clipInflight[0],true,"old finally cleared a new-generation lock");
  assert.equal(Object.keys(f.data).length,0); assert.ok(!f.state.clipState[0]);
});

test("aborted request and old cache-read callbacks never publish cached state or export progress",async()=>{
  for(const change of ["abort","generation","cancel-export"]) {
    const f=fixture(); f.data[PREFIX+"0"]={segments:f.valid().segments};
    const get=f.ctx.chrome.storage.local.get; let release;
    f.ctx.chrome.storage.local.get=(keys,cb)=>{release=()=>get(keys,cb);};
    const j=f.job();
    const task=change==="cancel-export" ? f.ctx.runFullSrtPreparation(j) : f.ctx.translateClip(0,100);
    await flush();
    if(change==="abort") f.state.requestControllers[0].controller.abort();
    else if(change==="generation") {f.ctx.invalidateRuntimeRequests(); f.state.clipState={};}
    else j.cancelRequested=true;
    release(); await task;
    assert.notEqual(f.state.clipState[0],"done",change);
    assert.equal(j.completedUnits,0); assert.equal(j.completedBatches,0);
    assert.ok(f.data[PREFIX+"0"],"valid cache should survive cancellation");
  }
});

test("bad-cache invalidation cannot delete a concurrent complete replacement",async()=>{
  const f=fixture(), bad=f.valid(); bad.segments[4].translation=" ";
  bad.segments[4].integrity=Core.semanticSegmentIntegrity(bad.segments[4]);
  f.data[PREFIX+"0"]={segments:bad.segments};
  const get=f.ctx.chrome.storage.local.get; let first=true;
  f.ctx.chrome.storage.local.get=(keys,cb)=>get(keys,values=>{
    if(first) {first=false; f.data[PREFIX+"0"]={segments:f.valid().segments,_writeMarker:"new"};}
    cb(values);
  });
  assert.equal(await f.ctx.readVerifiedClipCache(f.clip,"block",f.config,1),null);
  assert.ok(f.data[PREFIX+"0"],"new good entry deleted by stale rejection");
  assert.equal((await f.ctx.readVerifiedClipCache(f.clip,"block",f.config,1)).units.length,9);
});

test("stale bad-cache cleanup cannot dispatch a translation in the next generation",async()=>{
  const f=fixture(), bad=f.valid(); bad.segments[4].translation=" ";
  bad.segments[4].integrity=Core.semanticSegmentIntegrity(bad.segments[4]);
  f.data[PREFIX+"0"]={segments:bad.segments};
  let release; f.state.cacheWriteChain=new Promise(resolve=>{release=resolve;});
  const task=f.ctx.translateClip(0,100); await flush();
  f.ctx.invalidateRuntimeRequests(); f.state.clipState={};
  release(); await task;
  assert.equal(f.sent(),0,"stale cleanup dispatched network translation");
  assert.ok(!f.state.clipState[0]);
});

test("timeline replacement only inherits complete done clips",()=>{
  for(const complete of [false,true]) {
    const f=fixture(), units=f.valid().units;
    if(!complete) units.pop();
    f.state.clipState[0]="done"; f.state.clipUnits[0]=units;
    const inherit=section("var prevClipUnits = state.clipUnits", "invalidateRuntimeRequests();");
    f.ctx.nextClips=[f.clip];
    vm.runInContext(inherit,f.ctx);
    assert.equal(f.ctx.nextClipState[0],complete?"done":undefined);
    assert.equal(f.ctx.inheritedCount,complete?1:0);
  }
});

test("generation/abort during storage write removes only its own write and permits later recovery",async()=>{
  for(const change of ["generation","abort"]) {
    const f=fixture(); const set=f.ctx.chrome.storage.local.set; let release;
    f.ctx.chrome.storage.local.set=(obj,cb)=>set(obj,()=>{release=cb;});
    const task=f.ctx.translateClip(0,100); await flush();
    assert.ok(release); assert.ok(f.data[PREFIX+"0"]);
    if(change==="generation") {f.ctx.invalidateRuntimeRequests(); f.state.clipState={};}
    else f.state.requestControllers[0].controller.abort();
    release(); await task;
    assert.ok(!f.data[PREFIX+"0"]); assert.notEqual(f.state.clipState[0],"done");
    f.ctx.chrome.storage.local.set=set;
    const j=f.job(); await f.ctx.runFullSrtPreparation(j);
    assert.equal(j.status,"completed"); assert.equal(j.completedUnits,9);
  }
});
