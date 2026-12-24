"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const Core = require("../core.js");
const source = name => fs.readFileSync(require.resolve("../" + name), "utf8");
const isolated = source("isolated.js"), main = source("main.js");

// R5 fixture 4: 173 rows, seven sections, manual en. The failed run had no
// timing trace; vary hydration order independently from visible row count.
async function run(options = {}) {
  const track = {languageCode:"en", kind:"", url:"fixture"};
  const f = {page:"same", watchId:"same", playerId:"same", endpoint:"same", visible:!!options.open,
    ticks:0, opened:0, closed:0, detections:0, fetches:0, language:"en", reliable:true,
    selected:{...track}, ready:true, count:173, blank:false, search:"", duration:1395.481,
    installed:0, listeners:new Map(), now:0, fetchTimes:[], ...options};
  const retries = [];
  const rows = Array.from({length:173}, (_, i) => ({querySelector:()=>({
    textContent:f.blank && i === 1 ? "" : `Here is the English subtitle number ${i}.`})}));
  const sections = Array.from({length:7}, (_, i) => ({
    querySelectorAll:()=>rows.slice(0,f.count).slice(i*25,i*25+25),
    get data() { return f.ready && {contents: this.querySelectorAll().map((_, j) => ({
      macroMarkersPanelItemViewModel:{onTap:{innertubeCommand:{watchEndpoint:{
        videoId:f.endpoint, startTimeSeconds:f.duplicate ? 0 : (i*25+j)*8}}}}}))}; }
  }));
  const button = {click(){ f.visible=true; f.opened++; }};
  const panel = {matches:()=>f.visible, getAttribute:()=>f.target || "engagement-panel-searchable-transcript",
    querySelectorAll:q=>q === "yt-item-section-renderer" ? sections : rows.slice(0,f.count),
    querySelector:q=>q.includes("visibility-button") ? {click(){f.closed++;f.visible=false;}} :
      q.includes("input") ? {value:f.search} : f.count ? rows[0] : null};
  const watch = {getAttribute:()=>f.watchId,querySelector:q=>q.includes("description-transcript") ? button : f.visible ? panel : null};
  const player = {closest:()=>watch,getVideoData:()=>({video_id:f.playerId}),getOption:()=>f.selected};
  const document = {querySelector:()=>player, addEventListener:(k,v)=>f.listeners.set(k,v),removeEventListener:k=>f.listeners.delete(k)};
  const state = {videoId:"same",tracks:[track],activeTrack:track};
  const ctx = vm.createContext({Core, document,state, SITE:{id:"youtube"}, config:{},console:{info(){},warn(){}},
    currentPageVideoId:()=>f.page,videoEl:()=>f,beginRuntimeRequest:()=>({}),endRuntimeRequest(){},
    isRuntimeRequestCurrent:()=>!f.stale,TRACK_RETRY_DELAYS_MS:[800,2000,5000],clearTrackRetryTimer(){},
    performance:{now:()=>f.now},
    fetch:async()=>{f.fetches++;f.fetchTimes.push(f.now);return {ok:true,text:async()=>""};},
    reportTrackFailure:reason=>{f.failure=reason;},
    installCueTimeline(cues,mode,{sourceTimeline}){f.installed=cues.length;f.tokens=sourceTimeline.tokens;return !!cues.length;},
    setTimeout(fn,ms){
      if(f.fromStart && !f.listeners.size) return retries.push({fn,ms});
      if(ms!==150) throw Error("unexpected timer");
      f.now+=ms;f.ticks++;f.tick?.(f,panel);fn();
    },
    chrome:{i18n:{async detectLanguage(text){f.detections++;f.detect?.(f,text);return {isReliable:f.reliable,languages:[{language:f.language}]};}}}
  });
  vm.runInContext(main.slice(main.indexOf("  function transcriptTiming("),main.indexOf("  window.addEventListener",main.indexOf("  function transcriptTiming("))),ctx);
  vm.runInContext(isolated.slice(isolated.indexOf("  var EXPANDED_PANEL"),isolated.indexOf("  function reportTrackFailure(")),ctx);
  ctx.readPeer = (_,payload)=>ctx.transcriptTiming(payload.videoId);
  await ctx.loadTrack(track,f.fromStart ? 0 : 3,{});
  while(retries.length){
    assert.equal(retries.length,1);
    assert.ok(f.fetches<4);
    const {fn,ms}=retries.shift();
    f.now+=ms;
    fn();
    await new Promise(setImmediate); // drain the async loadTrack started by retryLater
  }
  assert.equal(f.listeners.size,0);
  return f;
}

for(const [name,options,detections] of [
  ["wrong-language",{selected:{languageCode:"ja"}},0],
  ["stale",{endpoint:"other"},0],
  ["body-mismatch",{language:"fr"},1],
  ["mixed",{detect:(s,text)=>{s.reliable=text.length===512;s.language=text.includes("172.")?"ja":"en";}},3]
]) test(`transcript-${name}: rejected panel shares the empty-track retry window`,async()=>{
  const f=await run({fromStart:true,...options});
  assert.deepEqual([f.installed,f.opened,f.closed,f.detections],[0,1,1,detections]);
  assert.equal(f.failure,"轨道为空");
  assert.deepEqual(f.fetchTimes.slice(0,2),[0,800]);
  const [,second,third,last]=f.fetchTimes;
  assert.ok(third-second>=2000 && third-second<=2000+150,`fetch times: ${f.fetchTimes}`);
  assert.equal(last-third,5000);
});

test("hydration during backoff: preserve 173 row boundaries and cancel further fetches",async()=>{
  const f=await run({fromStart:true,ready:false,tick:s=>{s.ready=s.ticks>=12;}});
  assert.deepEqual([f.installed,f.opened,f.closed,f.fetches],[173,1,1,2]);
  assert.deepEqual(f.tokens.filter(t=>t.sourceCueEnd).map(t=>t.endMs),
    Array.from({length:173},(_,i)=>i===172 ? 1395481 : (i+1)*8000));
});

test("late first rows in a user panel still get a second snapshot after the retry deadline",async()=>{
  const f=await run({fromStart:true,open:true,count:0,tick:s=>{if(s.ticks===15)s.count=173;}});
  assert.deepEqual([f.installed,f.opened,f.closed,f.fetches,f.ticks],[173,0,0,2,16]);
});

test("early user takeover leaves the panel open and waits only the remaining backoff",async()=>{
  const f=await run({fromStart:true,ready:false,tick:(s,p)=>{
    if(s.ticks===4)s.listeners.get("keydown")({isTrusted:true,target:{closest:()=>p}});
  }});
  assert.deepEqual([f.installed,f.opened,f.closed,f.ticks],[0,1,0,4]);
  assert.deepEqual(f.fetchTimes,[0,800,2800,7800]);
});

test("last empty fetch has no competing retry: keep all 32 polls for chapter timing",async()=>{
  const f=await run({ready:false,tick:s=>{s.ready=s.ticks>=31;}});
  assert.deepEqual([f.installed,f.opened,f.closed,f.ticks],[173,1,1,32]);
});

test("173 rows before section data: recover all manual chapters on the final empty fetch", async()=>{
  const f=await run({ready:false,tick:s=>{s.ready=s.ticks>=6;}});
  assert.equal(f.failure,undefined);
  assert.equal(f.installed,173);
  assert.deepEqual([f.opened,f.closed,f.fetches,f.detections],[1,1,1,1]);
  assert.ok(f.ticks<12);
});

test("already open transcript still loading: read without toggling", async()=>{
  const f=await run({open:true,count:0,tick:s=>{if(s.ticks===15)s.count=173;}});
  assert.deepEqual([f.installed,f.opened,f.closed],[173,0,0]);
});

test("restore extension-opened transcript even if no rows arrive", async()=>{
  const f=await run({count:0});
  assert.deepEqual([f.installed,f.opened,f.closed],[0,1,1]);
});

test("wrong initial content replaced after selected language settles", async()=>{
  const f=await run({language:"fr",count:25,tick:s=>{if(s.ticks===5){s.language="en";s.count=173;}}});
  assert.deepEqual([f.installed,f.detections],[173,2]);
});

test("do not displace unrelated user panel", async()=>{
  const f=await run({open:true,count:0,target:"chapters"});
  assert.deepEqual([f.installed,f.opened,f.closed,f.ticks],[0,0,0,0]);
});

test("same row count, blank text then pending selected track", async()=>{
  const f=await run({tick:s=>{s.blank=s.ticks<4;s.selected=s.ticks<8 ? null : {languageCode:"en"};}});
  assert.equal(f.installed,173);
});

test("language detection raced a chapter append: validate new snapshot", async()=>{
  const f=await run({count:25,detect:s=>{s.count=173;}});
  assert.deepEqual([f.installed,f.detections],[173,2]);
});

test("page changes during detection: no installation or panel close", async()=>{
  const f=await run({detect:s=>{s.page="new";}});
  assert.deepEqual([f.installed,f.closed],[0,0]);
});

test("user takes over while waiting for endpoints", async()=>{
  const f=await run({ready:false,tick:(s,p)=>{if(s.ticks===4)s.listeners.get("keydown")({isTrusted:true,target:{closest:()=>p}});}});
  assert.deepEqual([f.installed,f.opened,f.closed,f.ticks],[0,1,0,4]);
});

for (const [name, options] of Object.entries({
  empty:{count:0},blank:{blank:true},filtered:{search:"word"},duplicate:{duplicate:true},
  stalePlayer:{playerId:"other"},foreignEndpoint:{endpoint:"other"},missing:{selected:null},
  asr:{selected:{languageCode:"en",kind:"asr"}},translated:{selected:{languageCode:"en",translationLanguage:{}}},
  wrongTrack:{selected:{languageCode:"ja"}},wrongText:{language:"fr"},uncertain:{reliable:false},
  changedTrack:{detect:s=>{s.selected={languageCode:"fr"};}},changedEndpoint:{detect:s=>{s.endpoint="other";}}
})) test(`reject ${name} within original budget`,async()=>{
  const f=await run(options);
  assert.equal(f.installed,0);
  assert.equal(f.failure,"轨道为空");
  assert.ok(f.ticks<=32 && f.detections<=3);
});
