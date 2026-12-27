"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const Core = require("../core.js");
const base = "https://fixture.invalid/v1";
async function verify() {
  const raw = JSON.stringify(require("./fixtures/youtube-axt-sentence-split-raw.json"));
  const source = Core.cleanupCues(Core.parseSubtitleText(raw));
  const timeline = Core.buildCanonicalTokenTimeline(source);
  const tokens = timeline.tokens.slice(49, 76);
  const render = (tokens,zh)=>Core.materializeReadableSemanticUnits([{segmentId:"b0", tokenStart:0,tokenEnd:tokens.length,translation:zh}],source,{tokens});
  const split = render(tokens,"消失了。今天来研究飞溅为何消失。液体有个特点。");
  assert.deepEqual(split.map(u=>u.startMs),[18080,20000,25600]);
  assert.deepEqual(split.map(u=>u.translation),["消失了","今天来研究飞溅为何消失","液体有个特点"]);
  assert.equal(render(tokens.slice(1,5),"先看实验。然后观察。")[0].translation,"先看实验；然后观察");
  const tracks = ["en", "de"].map(lang=>({ languageCode:lang,baseUrl:"https://www.youtube.com/api/timedtext?v=clip&lang="+lang }));
  tracks[0].baseUrl += "&pot=sample";
  let manifest, tick;
  const player = { getVideoData:()=>({video_id:"clip"}), getAudioTrack:()=>({captionTracks:tracks}) };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,"../main.js"),"utf8"),{
    URL, URLSearchParams, location:new URL("https://www.youtube.com/watch?v=clip"),
    document:{querySelector:()=>player}, window:{addEventListener(){},dispatchEvent(e){manifest=e.detail.content;}},
    CustomEvent:class {constructor(name,event){this.detail=event.detail;}}, setInterval(fn){tick=fn;}
  });
  assert.ok(manifest,"ready English blocked by pending German");
  const verifyManifest=()=>Core.validateTrackManifest(manifest,{expectedVideoId:"clip"});
  const first=verifyManifest(); assert.ok(first);
  assert.equal(Core.pickTrack(first.files,"auto").languageCode,"en");
  assert.equal(Core.pickTrack(first.files,"de"),null);
  tracks[1].baseUrl += "&pot=sample";tick();
  const next=verifyManifest(); assert.deepEqual(first.files.map(t=>t.code),next.files.map(t=>t.code));
  assert.equal(Core.pickTrack(next.files,"de").languageCode,"de");
  // Dialogue can start at 120 ms. A ready player must report its own tracks
  // on play, not wait for the next 1500 ms poll. Ignore unrelated videos.
  const listeners={}, sent=[], video={tagName:"VIDEO"};
  let ready=false, ad=false;
  const root={...player, contains:v=>v===video, classList:{contains:()=>ad}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,"../main.js"),"utf8"),{
    URL, URLSearchParams, location:new URL("https://www.youtube.com/watch?v=clip"),
    document:{querySelector:()=>ready?root:null},
    window:{addEventListener(k,fn,capture){if(capture)listeners[k]=fn;},dispatchEvent(e){sent.push(e.detail.content);}},
    CustomEvent:class {constructor(name,event){this.detail=event.detail;}}, setInterval(fn){tick=fn;}
  });
  ready=true;
  listeners.play?.({target:{tagName:"VIDEO"}});
  ad=true;listeners.play?.({target:video});ad=false;
  assert.equal(sent.length,0);
  listeners.play?.({target:video});
  assert.equal(sent.length,1,"no tracks before first frame");
  assert.equal(Core.validateTrackManifest(sent[0],{expectedVideoId:"clip"}).files.length,2);
  listeners.playing?.({target:video});tick();assert.equal(sent.length,1);
  const calls = [];
  const opts = { apiMode: "codex_responses", apiBaseUrl: base, apiModel: "fixture", systemContent: "translate", userContent: "hello", reasoningEffort: "low", fetchImpl: async (url, init) => {
    calls.push({url,body:JSON.parse(init.body)});
    return new Response(JSON.stringify({ status:"completed", output:[{type:"reasoning",summary:[]},{type:"message",content:[{type:"output_text",text:"你"},{type:"output_text",text:"好"}]}] }));
  }};
  const text = await Core.chatCompletion(opts);
  assert.equal(calls[0].url, base + "/responses");
  assert.equal(text, "你好");
  assert.equal(calls[0].body.instructions,"translate");
  assert.equal(calls[0].body.store,false);
  assert.equal(calls[0].body.reasoning.effort,"low");
  assert.equal(calls[0].body.messages,undefined);
  assert.equal(calls[0].body.input[0].content[0].text,"hello");
  const terminal = { type:"response.completed", response:{status:"completed",output:[{type:"message",content:[{type:"output_text",text:"真空"}]}]} };
  const sse = (events)=>new Response(events.map(event=>"data: "+JSON.stringify(event)+"\r\n\r\n").join(""),{headers:{"Content-Type":"text/event-stream"}});
  assert.equal(await Core.chatCompletion({...opts, apiMode:"auto",apiBaseUrl:base+"/responses",fetchImpl:async()=>sse([{type:"response.output_text.delta",delta:"忽略"},terminal])}),"真空");
  await assert.rejects(Core.chatCompletion({...opts, fetchImpl:async()=>sse([{type:"response.output_text.delta",delta:"片段"}])}),/完成事件/);
  await assert.rejects(Core.chatCompletion({...opts,apiBaseUrl:base+"/chat/completions"}),/不一致/);
  for (const status of [401, 403]) {
    for (const text of ["", "<html>redacted-fixture</html>", '{"error":{"message":"redacted-fixture"}}']) {
      let attempts = 0;
      await assert.rejects(Core.translateContextBlock({ ...opts, cues: source.slice(0, 3),
        fetchImpl: async () => { attempts++; return new Response(text, {status}); }
      }), err => err.code === String(status) && /拒绝|认证/.test(err.message) && !/redacted-fixture|JSON/.test(err.message));
      assert.equal(attempts, 1);
    }
  }
  for (const payload of [{status:"incomplete",output_text:"部分"},{output:[]}]) {
    await assert.rejects(Core.chatCompletion({...opts,fetchImpl:async()=>new Response(JSON.stringify(payload))}));
  }
  assert.notEqual(Core.makeCacheKey(opts),Core.makeCacheKey({...opts,apiMode:"chat_completions"}));
}
module.exports = verify;
if (require.main === module) verify().then(()=>console.log("PASS viewing"),e=>{console.error(e);process.exitCode=1;});
