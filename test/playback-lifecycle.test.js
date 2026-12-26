"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const root = process.env.DUALSUB_PLAYBACK_REPO || path.join(__dirname, "..");
const source = fs.readFileSync(path.join(root, "isolated.js"), "utf8");
const Core = require(path.join(root, "core.js"));
function productionFunction(name, next) {
  const start = source.indexOf("  function " + name + "(");
  const end = source.indexOf("  " + next, start + 1);
  assert.ok(start >= 0 && end > start, "production anchors drifted: " + name);
  return source.slice(start, end);
}
function cachedCuts() {
  const scope = vm.createContext({Core});
  vm.runInContext(productionFunction("clipCueFingerprint", "function translationIdentitySnapshot"), scope);
  function key(first) {
    return scope.clipCueFingerprint({cues:[{start:0,end:2000,content:"red green",tokens:[
      {text:"red",start:0,end:900,...first}, {text:"green",start:900,end:2000}]}]});
  }
  assert.notEqual(key({}), key({sourceCueEnd:true}), "optional source cut changed without a cache miss");
  assert.notEqual(key({}), key({sentenceEnd:true}), "sentence boundary changed without a cache miss");
  assert.notEqual(key({}), key({end:150}), "internal pause changed without a cache miss");
  assert.equal(key({}), key({sourceCueEnd:false}));
}
async function precedingSpeech() {
  const scope = vm.createContext({Core, config: Core.DEFAULT_CONFIG});
  vm.runInContext(productionFunction("clipCueFingerprint", "function translationIdentitySnapshot") +
    productionFunction("sliceTimelineClips", "function clipIdxAtIn"), scope);
  const source = ["We boil water", "for many reasons.", "This is common."].map((content,i) => ({content,start:i*6000,end:i*6000+6000}));
  const [first, next] = scope.sliceTimelineClips(source);
  assert.ok(!first.previousSpeech);
  assert.equal(next.previousSpeech, "We boil water for many reasons.", "the next clip needs the actual topic");
  assert.notEqual(scope.clipCueFingerprint(next), scope.clipCueFingerprint({...next,previousSpeech:"Another subject"}));
  let calls = 0, sent;
  const result = await Core.translateContextBlock({ cues:next.cues, previousSpeech:next.previousSpeech, apiBaseUrl:"https://fixture.invalid", apiModel:"fixture",
    fetchImpl:async (_, req) => {
      const body = JSON.parse(req.body), p = JSON.parse(body.messages[1].content); calls++;
      const out = p.tokens ? {semanticCutsAfter:[]} : {screens:[{from:"u0",to:"u0",text:"烧水很常见"}]};
      if (p.tokens) assert.ok(!p.previousSpeech);
      else { sent = p; assert.match(body.messages[0].content, /previousSpeech/); }
      return {ok:true,json:async()=>({choices:[{message:{content:JSON.stringify(out)}}]})};
    }});
  assert.equal(calls,2);
  assert.equal(sent.previousSpeech,next.previousSpeech);
  assert.deepEqual(sent.sentences.flat().map(p=>p.text),["This is common."]);
  assert.equal(result.units.length,1); assert.equal(result.units[0].startMs,12000);
  assert.equal(result.units[0].originalText,"This is common.");
  const afterGap = scope.sliceTimelineClips([...source.slice(0,2),{...source[2],start:12750}]);
  assert.ok(!afterGap[1].previousSpeech);
}
function seekGap() {
  const clips = Array.from({length: 8}, (_, index) => ({index, startMs:index * 20000, endMs:index * 20000 + 5000}));
  const state = {clips, segmentationMode:"block", lastPrefetchMs:-1e9, timelineEpoch:1, requestGeneration:1};
  const calls = [], timers = [];
  const context = vm.createContext({Core, state, config:{enabled:true}, currentClipLatencyMs:()=>20000, ensureGate:()=>Core.makeAdaptiveGate({max:1,min:1}),
    translateClip:(idx, priority)=>calls.push({idx, priority}), setTimeout:fn=>timers.push(fn)});
  vm.runInContext(productionFunction("clipIdxAtIn", "async function readVerifiedClipCache") +
    productionFunction("clipIdxAt", "/**") + productionFunction("prefetchAround", "function getBackoff"), context);
  for (const [ms, expected] of [[0,0], [41000,2], [95000,5], [145000,7], [200000,7]]) {
    calls.length = 0; timers.length = 0;
    context.prefetchAround(ms, true);
    assert.equal(calls[0].idx, expected, "seek at " + ms + "ms must prioritize the current/upcoming clip, not restart from clip zero");
    assert.equal(calls[0].priority, 100);
    timers.forEach(fn=>fn());
    assert.ok(calls.every(c=>c.idx >= expected), "seek wasted prefetch on earlier clips");
  }
}
async function preserveSilence() {
  const cues = [{start:0, end:400, content:"look here"}, {start:2400, end:5400, content:"the light turns blue"}];
  const translations = ["请看这里", "灯光会变成蓝色"];
  const segments = translations.map((translation, i)=>({segmentId:"b" + i, tokenStart:i ? 2 : 0, tokenEnd:i ? 6 : 2, translation}));
  function check(units, label) {
    assert.equal(units.length, 2, label + ": readability merge swallowed a real 2s source pause");
    assert.deepEqual(units.map(u=>u.translation), translations, label + ": changed text or sentence order");
    assert.deepEqual(units.map(u=>[u.startMs,u.endMs]), [[0,400],[2400,5400]], label + ": subtitle displayed in source silence");
  }
  check(Core.materializeReadableSemanticUnits(segments, cues), "semantic playback");
  check(Core.finalizeSentenceScreens(translations.map((text,i)=>({from:i,to:i,text})), cues), "shared direct-screen consumer");
  // Capture the real normalized cache payload through production translation with fake transport only.
  let requests = 0;
  const fresh = await Core.translateContextBlock({cues, bypassBoundary:true,
    apiBaseUrl:"https://fixture.invalid/v1", apiModel:"offline", maxVisualWidth:48,
    fetchImpl:async()=>{ requests++; return {ok:true, json:async()=>({choices:[{message:{content:JSON.stringify({screens:translations.map((text,i)=>({from:"u"+i,to:"u"+i,text}))})}}]})}; }});
  assert.equal(requests, 1, "valid synthetic response should not retry");
  check(fresh.units, "fresh translation");
  check(Core.materializeReadableSemanticUnits(JSON.parse(JSON.stringify(fresh.segments)), cues, {requireIntegrity:true}), "cache replay");
  // If borrowing would jump completely over a pause, clamp at its near side too.
  const long = [{...segments[0],translation:"请仔细观察这道蓝色灯光接下来会发生怎样令人意外的变化过程"}, {...segments[1],translation:"亮了"}];
  const longUnits = Core.materializeReadableSemanticUnits(long, cues, {maxVisualWidth:32});
  assert.equal(longUnits.length, 2, "wide text must not merge across silence");
  assert.equal(longUnits[0].endMs, 400, "readability extension jumped over the full pause");
  // A small acoustic gap can still be borrowed/bridged; do not disable readability repair.
  const near = [cues[0], {...cues[1], start:500, end:3500}];
  const joined = Core.materializeReadableSemanticUnits(segments, near);
  assert.equal(joined.length, 1, "short-gap readability merge must remain available");
  assert.equal(joined[0].translation, "请看这里，灯光会变成蓝色");
  assert.deepEqual([joined[0].tokenStart, joined[0].tokenEnd, joined[0].startMs, joined[0].endMs], [0,6,0,3500]);
  // Backward merge is subject to the same real pause boundary.
  const reverse = [{start:0,end:3000,content:"look here"}, {start:5000,end:6000,content:"the light turns blue"}];
  const reverseSegments = [segments[0], {...segments[1],translation:"灯光现在慢慢变成了蓝色"}];
  const backward = Core.materializeReadableSemanticUnits(reverseSegments, reverse);
  assert.equal(backward.length, 2, "backward readability merge consumed source silence");
  assert.deepEqual(backward.map(u=>[u.tokenStart,u.tokenEnd,u.startMs,u.endMs]), [[0,2,0,3000],[2,6,5000,6000]]);
}
function waitFixture(initialPaused = false) {
  let now = 1, id = 0, current;
  const timers = new Map();
  function video(paused) {
    const target = new EventTarget();
    Object.assign(target, {paused, plays:0, pauses:0,
      play() { this.plays++; this.paused=false; this.dispatchEvent(new Event("play")); this.dispatchEvent(new Event("playing")); return Promise.resolve(); },
      pause() { this.pauses++; this.paused=true; this.dispatchEvent(new Event("pause")); }});
    return target;
  }
  const old = video(initialPaused); current = old;
  const state = {waitPausedByUs:false, waitPausedAt:null, waitTimer:null, firstClipReady:false,
    clipUnits:[], clips:[{}], clipState:["pending"], renderUnits:[], renderer:{dataset:{}}, listeners:[], videoEl:old};
  const config = {enabled:true, waitForFirstTranslation:true, apiBaseUrl:"fixture", apiModel:"fixture", apiKey:"synthetic"};
  let cleared = 0, restored = 0, syncs = 0;
  const context = vm.createContext({state,config,console,Date:{now:()=>now},FIRST_WAIT_HARD_CAP_MS:30000,
    setTimeout:(fn,ms)=>{timers.set(++id,{fn,ms,due:now+ms,interval:false});return id;},
    setInterval:(fn,ms)=>{timers.set(++id,{fn,ms,due:now+ms,interval:true});return id;},
    clearTimeout:k=>timers.delete(k), clearInterval:k=>timers.delete(k),
    videoEl:()=>current, clipIdxAt:()=>0, currentTimeMs:()=>0, getBackoff:()=>({stopped:false}), setRendererText(){}, requestRender(){}, rebuildRenderTimeline(){}, onRenderTick(){},
    stopRenderLoop(){},stopPrefetchLoop(){},stopRetryScheduler(){},clearTrackRetryTimer(){},
    clearRenderer(){cleared++;state.renderer=null;},restoreNativeCaptions(){restored++;},
    document:new EventTarget(),syncLoops(){syncs++;},onSeeking(){},onSeeked(){}});
  vm.runInContext(productionFunction("clearWaitTimer", "function prefetchAround") +
    productionFunction("addListener", "/**") + productionFunction("teardownRuntime", "/* =====================================================") +
    productionFunction("bindVideo", "function onSeeking"), context);
  context.bindVideo();
  function advance(ms) {
    const end = now + ms;
    for (;;) {
      const next = [...timers].filter(([,t])=>t.due <= end).sort((a,b)=>a[1].due-b[1].due)[0];
      if (!next) break;
      const [key,t] = next; now=t.due;
      if (t.interval) t.due+=t.ms; else timers.delete(key);
      t.fn();
    }
    now=end;
  }
  return {state,config,context,old,timers,advance,counts:()=>({cleared,restored,syncs}),
    replace(paused){current=video(paused);return current;}};
}
function disableWaiting() {
  for (const initialPaused of [false,true]) {
    const f = waitFixture(initialPaused); f.context.maybePauseForFirstTranslation(0);
    assert.equal(f.old.paused,true); assert.ok(f.state.waitTimer);
    const queuedGuard = [...f.timers.values()].find(t=>t.interval).fn;
    f.config.enabled=false; f.context.teardownRuntime(true);
    assert.equal(f.old.paused,initialPaused,"disable changed user pause or failed to resume owned video");
    assert.equal(f.old.plays,initialPaused?0:1);
    assert.equal(f.timers.size,0,"disable leaked wait guard/deadline");
    assert.equal(f.state.waitPausedAt,null); assert.equal(f.state.waitPausedByUs,false);
    assert.equal(f.state.waitPausedVideo,null);
    const syncs=f.counts().syncs; f.old.dispatchEvent(new Event("playing"));
    assert.equal(f.counts().syncs,syncs,"teardown retained media event listeners");
    queuedGuard(); f.advance(125000);
    assert.equal(f.old.paused,initialPaused,"stale guard captured disabled playback");
    assert.equal(f.counts().cleared,1); assert.equal(f.counts().restored,1);
  }
}
function replacementWaiting() {
  for (const replacementPaused of [false,true]) for (const outcome of ["success","timeout"]) {
    const f = waitFixture(); f.context.maybePauseForFirstTranslation(0); f.advance(1000);
    const entered=f.state.waitPausedAt, replacement=f.replace(replacementPaused);
    f.context.bindVideo();
    assert.equal(replacement.plays,0,"replacement inherited old video pause ownership");
    assert.equal(replacement.paused,true,"replacement playing video escaped initial wait");
    assert.equal(f.state.waitPausedAt,entered,"element replacement renewed the wait cap");
    assert.ok(f.state.waitTimer && f.state.waitPauseHoldTimer,"replacement lost waiting guard/deadline");
    if (outcome==="success") {
      f.state.clipUnits=[[{translation:"已完成"}]]; f.context.maybeResumeAfterFirstTranslation(0);
    } else f.advance(124000);
    assert.equal(replacement.paused,replacementPaused,"release ignored replacement initial pause intent");
    assert.equal(replacement.plays,replacementPaused?0:1);
    assert.equal(f.state.waitPausedByUs,false); assert.equal(f.state.waitPausedVideo,null);
    assert.equal(f.timers.size,0,"replacement release leaked guard/deadline");
    replacement.play(); f.advance(500);
    assert.equal(replacement.paused,false,"completed replacement wait recaptured user play");
  }
  // A completion arriving before bindVideo must also never play the newly queried element.
  const f=waitFixture(); f.context.maybePauseForFirstTranslation(0);
  const replacement=f.replace(true); f.state.clipUnits=[[{translation:"已完成"}]];
  f.context.maybeResumeAfterFirstTranslation(0);
  assert.equal(replacement.plays,0,"success resumed a different element than the paused owner");
}
function playIntent() {
  for (const [label, fields, expected] of [
    ["typing", {key:" ", target:{isContentEditable:true}}, false],
    ["search", {key:"k", target:{tagName:"INPUT"}}, false],
    ["modifier", {key:"k", ctrlKey:true}, false],
    ["synthetic", {key:" ", isTrusted:false}, false],
    ["space", {key:" "}, true], ["k", {key:"K"}, true],
    ["video", {type:"pointerdown", button:0}, true],
    ["context menu", {type:"pointerdown", button:2}, false],
  ]) {
    const f=waitFixture(); f.context.maybePauseForFirstTranslation(0);
    const e={type:"keydown",target:f.old,isTrusted:true,...fields};
    // Exercise the handlers actually bound to this video. A real DOM dispatch cannot fake isTrusted.
    const binding=f.state.listeners.find(l=>l.type===e.type && l.target===f.context.document);
    assert(binding, label); binding.fn(e); f.old.play();
    if (expected) assert.equal(f.state.firstClipReady,true,label+" was delayed until polling");
    f.advance(300);
    assert.equal(f.old.paused,!expected,label+" granted the wrong playback permission");
    if (expected) assert.equal(f.timers.size,0,label+" leaked the guard");
  }
}
function trackChange() {
  for (const initiallyPaused of [false,true]) {
    const f=waitFixture(initiallyPaused);
    f.context.invalidateRuntimeRequests=()=>{};
    f.context.loadTrack=()=>{};
    vm.runInContext(productionFunction("switchTrack", "function resetForNewVideo")+
      productionFunction("resetForNewVideo", "// 选轨"),f.context);
    f.context.maybePauseForFirstTranslation(0);
    f.context.switchTrack({url:"fixture"});
    assert.equal(f.old.paused,initiallyPaused,"track switch stranded playback");
    assert.equal(f.timers.size,0,"old track still has a guard");
    f.state.clips=[{}]; f.context.maybePauseForFirstTranslation(0);
    f.context.resetForNewVideo();
    assert.equal(f.old.paused,initiallyPaused,"navigation stranded playback");
    assert.equal(f.timers.size,0);
  }
}
function pendingTrackWait() {
  for(const mode of ['late','cap','gesture','chinese','missing','skip','empty','disabled']) {
    const f=waitFixture(),{context:c,state:s,old:v}=f;let loads=0;
    Object.assign(s,{clips:[],cues:[],videoId:'current',skippedChineseTracks:{},timelineEpoch:0});
    Object.assign(c,{Core:{...Core,validateTrackManifest:m=>m},currentPageVideoId:()=>s.videoId,
      SITE:{id:'youtube'},invalidateRuntimeRequests(){},notifyPopupTracks(){},pickTrack:Core.pickTrack,
      playerEl:()=>({classList:{contains:()=>false}}),loadTrack:t=>{assert.ok(t.url);loads++;}});
    c.config.sourceLang=mode==='missing'?'fr':'auto';c.config.enabled=mode!=='disabled';
    vm.runInContext(productionFunction('manifestIdentity','function resetForNewVideo')+
      productionFunction('playerShowingAd','function onSeeked'),c);
    const lang=mode==='chinese'?'zh':'en', track={pending:true,code:lang,languageCode:lang,kind:'',url:null};
    if(mode==='skip')s.skippedChineseTracks[c.trackIdentity(track)]=true;
    const manifest={videoId:s.videoId,files:mode==='empty'?[]:[track]};
    c.onManifest(manifest);assert.equal(loads,0);assert.equal(track.pending,true);
    if(!['late','cap','gesture'].includes(mode)){assert.equal(v.pauses,0,mode);continue;}
    assert.equal(v.paused,true,'metadata arrived while the video was already playing');
    f.advance(9200);c.onManifest(manifest);assert.equal(s.waitPausedAt,1);
    if(mode==='cap')f.advance(20800);
    if(mode==='gesture'){c.markUserPlayIntent();v.play();}
    c.onManifest({...manifest,files:[{...track,pending:false,url:'fixture'}]});assert.equal(loads,1);
    s.clips=[{}];c.maybePauseForFirstTranslation(0);
    if(mode==='late'){assert.equal(s.waitPausedAt,1);assert.equal(v.plays,0);f.advance(20800);}
    assert.equal(v.paused,false);assert.equal(f.timers.size,0);assert.equal(v.plays,1);
  }
}
function initialTrackWait() {
  for (const mode of ['late','expired','manual','no-track','paused','ad','hidden','off','missing','other']) {
    const f=waitFixture(mode==='paused'), {context:c,state:s,old:v}=f;
    s.videoId='current';s.timelineEpoch=0;s.activeTrack=null;
    Object.assign(c,{SITE:{id:mode==='other'?'netflix':'youtube'},invalidateRuntimeRequests(){},loadTrack(){},
      playerEl:()=>({classList:{contains:()=>mode==='ad'}}),chrome:{runtime:{sendMessage(){}}},console:{warn(){}}});
    c.document.hidden=mode==='hidden';c.config.waitForFirstTranslation=mode!=='off';
    if(mode==='missing')c.config.apiKey='';
    vm.runInContext(productionFunction('trackIdentity','function onManifest')+
      productionFunction('switchTrack','function resetForNewVideo')+
      productionFunction('reportTrackFailure','function clearTrackRetryTimer')+
      productionFunction('playerShowingAd','function onSeeked'),c);
    c.switchTrack({url:'fixture',languageCode:'en'});
    if(['ad','hidden','off','missing','other'].includes(mode)){
      assert.equal(v.pauses,0,mode);assert.equal(f.timers.size,0,mode);continue;
    }
    assert.equal(v.paused,true,mode+': the source fetch ran with no playback guard');
    assert.ok(s.waitPausedAt!=null);f.advance(9500);
    if(mode==='manual'){c.markUserPlayIntent();v.play();}
    c.switchTrack({url:'rotated',languageCode:'en'});
    if(mode!=='manual')assert.equal(s.waitPausedAt,1,'URL rotation renewed the guard');
    if(mode==='no-track')c.reportTrackFailure('empty');
    if(mode==='expired'){f.advance(20499);assert.equal(v.paused,true);f.advance(1);}
    if(['manual','expired','no-track'].includes(mode)){
      assert.equal(v.paused,false);assert.equal(f.timers.size,0);assert.ok(s.firstClipReady);continue;
    }
    s.clips=[{},{}];c.maybePauseForFirstTranslation(0);
    assert.equal(s.waitPausedAt,1,'subtitle fetch renewed the cap');
    s.clipUnits[0]=[{}];c.maybeResumeAfterFirstTranslation(0);assert.equal(v.paused,true);
    s.clipUnits[1]=[{}];c.maybeResumeAfterFirstTranslation(1);assert.equal(v.paused,mode==='paused');
    assert.equal(f.timers.size,0);
  }
}
async function transcriptWheel() {
  for (const trusted of [true,false]) {
    let closed=0,opened=0,visible=false;
    const listeners=new Map();
    const button={click(){opened++;visible=true;}};
    const panel={matches:()=>visible,querySelectorAll:()=>[{}],querySelector:q=>
      q.includes("visibility-button") ? {click(){closed++;}} : {}};
    const watch={getAttribute:()=>"same",querySelector:q=>q.includes("button") ? button : visible ? panel : null};
    const document={querySelector:()=>({closest:()=>watch}),
      addEventListener:(key,fn)=>listeners.set(key,fn),
      removeEventListener:(key,fn)=>{if(listeners.get(key)===fn) listeners.delete(key);}};
    const ctx=vm.createContext({document,state:{videoId:"same",tracks:[]},EXPANDED_PANEL:"panel",
      currentPageVideoId:()=>"same", transcriptCues:()=>[{}],checkedTranscript:async v=>v,
      setTimeout(fn){listeners.get("wheel")?.({isTrusted:trusted,target:{closest:()=>panel}});fn();}});
    vm.runInContext(source.slice(source.indexOf("  async function recoverTranscript("),source.indexOf("  async function loadTrack(")),ctx);
    await ctx.recoverTranscript({},()=>true,{});
    assert.equal(opened,1); assert.equal(closed,trusted?0:1,"wheel takeover should keep the panel open");
    assert.equal(listeners.size,0);
  }
}
async function verify(only) {
  const cases = [["cache and inherited translations follow source timing and optional cuts", cachedCuts],
    ["previous speech resolves pronouns without changing output coverage", precedingSpeech],
    ["seek in source silence prioritizes upcoming clip", seekGap], ["readability preserves real source silence on fresh/cache/shared paths", preserveSilence],
    ["disable waiting removes guard and releases only owned playback", disableWaiting],
    ["replacement waiting binds pause ownership to the actual video", replacementWaiting],
    ["YouTube pending metadata can guard playback but cannot authorize a track fetch", pendingTrackWait],
    ["YouTube source loading shares a deadline with first translation", initialTrackWait],
    ["trusted wheel takes ownership of transcript panel", transcriptWheel],
    ["track switch and navigation release old wait ownership", trackChange],
    ["playback intent belongs to trusted player gestures", playIntent]];
  let total = 0;
  for (const [name, run] of cases) {
    if (only && !name.includes(only)) continue;
    await run(); total++; console.log("PASS playback: " + name);
  }
  assert.ok(total > 0, "no playback lifecycle case matched: " + only);
  return total;
}
module.exports = verify;
if (require.main === module) verify(process.argv[2]).then(n=>console.log("playback lifecycle: " + n + " passed"), e=>{console.error(e);process.exitCode=1;});
