"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const Core = require("../core.js");
const source = name => fs.readFileSync(path.join(__dirname, "..", name), "utf8");
const clip = {index:0, startMs:0, endMs:3200,
  cues:[{start:0, end:3200, content:"In a vacuum, the splash disappears."}]};
const chat = {prompt_tokens:10, completion_tokens:4, total_tokens:14,
  prompt_tokens_details:{cached_tokens:0}, completion_tokens_details:{reasoning_tokens:2}};

// Keep the real gate, keyed task, storage path and message handler. Replace only
// page startup with a handle to the runtime; the transport never leaves this VM.
function runtime({fetch = () => assert.fail("unexpected fetch"), translateContextBlock = Core.translateContextBlock}) {
  const store = {};
  const local = {
    get(keys, cb) { cb(structuredClone(store)); },
    set(obj, cb) { Object.assign(store, structuredClone(obj)); cb(); },
    remove(keys, cb) { keys.forEach(key => delete store[key]); cb(); }
  };
  let listener;
  const ctx = {console, AbortController, setTimeout, clearTimeout, fetch, location:new URL("https://www.youtube.com/"),
    window:{DualsubCore:{...Core, translateContextBlock}, addEventListener(){}},
    chrome:{storage:{local}, runtime:{onMessage:{addListener(fn){ listener = fn; }}}}};
  vm.runInNewContext(source("isolated.js").replace("loadConfig().then(function () {", `
    globalThis.rt = {state, config, loadOrTranslateClip, invalidateRuntimeRequests, usageSnapshot, usageDelta};
    return; loadConfig().then(function () {`), ctx);
  Object.assign(ctx.rt.config, {enabled:true, apiBaseUrl:"https://fixture.invalid/v1",
    apiMode:"chat_completions", apiModel:"fixture", apiKey:"fixture"});
  function message(type) {
    let reply;
    listener({type}, {}, value => { reply = value; });
    return reply;
  }
  return {...ctx.rt, message, usage:()=>message("get-state").apiUsage,
    load:priority=>ctx.rt.loadOrTranslateClip(clip, "block", priority)};
}

const cases = [];
cases.push(["two rejected coverage responses count once each, even with a shared waiter", async () => {
  let sent = 0;
  const rt = runtime({fetch:async () => {
    const from = ++sent <= 2 ? "u99" : "u0";
    const content = JSON.stringify({screens:[{from, to:from, text:"真空中不会溅起水花"}]});
    return {ok:true, status:200, json:async()=>({choices:[{message:{content}}], usage:chat})};
  }});
  await Promise.all([100, 1].map(priority => assert.rejects(rt.load(priority), /screen coverage unknown piece/)));
  assert.equal(sent, 2);
  assert.equal(rt.usage().requests, 2, "both rejected attempts returned usage");
  assert.equal(rt.usage().totalTokens, 28);
  assert.equal((await rt.load()).fromCache, false);
  assert.equal((await rt.load()).fromCache, true);
  assert.equal(sent, 3);
  assert.equal(rt.usage().requests, 3);
  assert.equal(rt.usage().totalTokens, 42);
  assert.equal(rt.usage().phases.retry.requests, 1);
  assert.equal(rt.usage().phases.translation.requests, 2);
}]);

cases.push(["receipts are visible per response before a clip settles and retain their phase", async () => {
  let reached, finish;
  const received = new Promise(resolve => { reached = resolve; });
  const blocked = new Promise(resolve => { finish = resolve; });
  const rt = runtime({translateContextBlock:async options => {
    options.onUsage(chat, "plan");
    reached();
    await blocked;
    throw new Error("fixture rejected after receipt");
  }});
  const task = assert.rejects(rt.load(), /fixture rejected after receipt/);
  await received;
  try {
    assert.equal(rt.usage().requests, 1, "response must not wait for clip validation or storage");
    assert.equal(rt.usage().knownRequests, 1);
    assert.equal(rt.usage().unknownRequests, 0);
    assert.equal(rt.usage().phases.plan.requests, 1);
    assert.equal(rt.usage().phases.plan.totalTokens, 14);
    assert.equal(rt.usage().phases.translation.requests, 0);
  } finally { finish(); await task; }
  assert.equal(rt.usage().requests, 1, "finally must not recount an already committed receipt");
}]);

cases.push(["missing and partial usage stay unknown while explicit zero remains known", async () => {
  const rt = runtime({translateContextBlock:async options => {
    options.onUsage(null, "plan");
    options.onUsage({prompt_tokens:0, completion_tokens:0, total_tokens:0}, "translation");
    options.onUsage({}, "repair");
    options.onUsage({input_tokens:5}, "retry");
    options.onUsage({input_tokens:7, output_tokens:2, output_tokens_details:{reasoning_tokens:0}}, "retry");
    throw new Error("fixture complete");
  }});
  await assert.rejects(rt.load(), /fixture complete/);
  const usage = rt.usage();
  assert.equal(usage.requests, 5);
  assert.equal(usage.knownRequests, 2);
  assert.equal(usage.unknownRequests, 3);
  assert.equal(usage.promptTokens, 12);
  assert.equal(usage.completionTokens, 2);
  assert.equal(usage.totalTokens, 9);
  assert.equal(usage.reported?.promptTokens, 3, "partial input receipts must not become reported zero output");
  assert.equal(usage.reported.completionTokens, 2);
  assert.equal(usage.reported.totalTokens, 2);
  assert.equal(usage.reported.reasoningTokens, 1);
  for (const [phase, known, unknown] of [["plan",0,1], ["translation",1,0], ["repair",0,1], ["retry",1,1]]) {
    assert.equal(usage.phases[phase].knownRequests, known, phase);
    assert.equal(usage.phases[phase].unknownRequests, unknown, phase);
  }
}]);

cases.push(["provider cache counters retain exact fields, explicit zero and missing receipts", async () => {
  const rt = runtime({translateContextBlock:async options => {
    options.onUsage(chat, "translation");
    options.onUsage({input_tokens:8, output_tokens:1, input_tokens_details:{cached_tokens:4},
      cache_read_input_tokens:0, cache_creation_input_tokens:2,
      cache_creation:{ephemeral_5m_input_tokens:0, ephemeral_1h_input_tokens:2}}, "repair");
    options.onUsage({prompt_tokens:8, completion_tokens:1, prompt_cache_hit_tokens:3,
      prompt_cache_miss_tokens:5}, "retry");
    options.onUsage(null, "plan");
    throw new Error("fixture complete");
  }});
  const start = rt.usageSnapshot();
  await assert.rejects(rt.load(), /fixture complete/);
  const usage = rt.usage();
  assert.equal(usage.cacheTokens?.["prompt_tokens_details.cached_tokens"]?.tokens, 0,
    "explicit cached zero must survive aggregation");
  for (const [field, tokens] of [["input_tokens_details.cached_tokens",4], ["cache_read_input_tokens",0],
    ["cache_creation_input_tokens",2], ["prompt_cache_hit_tokens",3], ["prompt_cache_miss_tokens",5],
    ["cache_creation.ephemeral_5m_input_tokens",0], ["cache_creation.ephemeral_1h_input_tokens",2]]) {
    assert.equal(usage.cacheTokens[field].tokens, tokens, field);
    assert.equal(usage.cacheTokens[field].requests, 1, field);
  }
  assert.equal(usage.phases.plan.cacheTokens["prompt_tokens_details.cached_tokens"], undefined);
  assert.equal(start.phases.translation.requests, 0, "snapshot cannot alias live counters");
  assert.equal(start.reported.totalTokens, 0);
  const delta = rt.usageDelta(start);
  assert.equal(delta.phases.repair.requests, 1);
  assert.equal(delta.unknownRequests, 1);
  assert.equal(delta.cacheTokens["prompt_tokens_details.cached_tokens"].tokens, 0);
  assert.equal(delta.cacheTokens["prompt_tokens_details.cached_tokens"].requests, 1);
  const clean = rt.usageDelta(rt.usageSnapshot());
  assert.equal(clean.requests, 0);
  assert.equal(clean.phases.plan.unknownRequests, 0);
  assert.equal(clean.cacheTokens["prompt_tokens_details.cached_tokens"], undefined,
    "no newly reported cache field is not a reported zero cache hit");
  usage.phases.translation.requests = 999;
  assert.equal(rt.usage().phases.translation.requests, 1, "message snapshots cannot mutate live usage");
}]);

for (const mode of ["generation", "abort", "disabled"]) {
  cases.push([`late ${mode} receipts are ignored without deleting an earlier valid receipt`, async () => {
    let reached, finish;
    const received = new Promise(resolve => { reached = resolve; });
    const blocked = new Promise(resolve => { finish = resolve; });
    const rt = runtime({translateContextBlock:async options => {
      options.onUsage(chat, "plan");
      reached();
      await blocked;
      options.onUsage(chat, "translation");
      options.onUsage(null, "repair");
      throw new Error("late fixture response");
    }});
    const task = assert.rejects(rt.load(), /late fixture response/);
    await received;
    if (mode === "generation") rt.invalidateRuntimeRequests();
    else if (mode === "abort") rt.state.requestControllers[0].controller.abort();
    else rt.config.enabled = false;
    finish();
    await task;
    assert.equal(rt.usage().requests, 1);
    assert.equal(rt.usage().phases.plan.requests, 1);
    assert.equal(rt.usage().phases.translation.requests, 0);
    assert.equal(rt.usage().phases.repair.unknownRequests, 0);
  }]);
}

cases.push(["non-2xx and transport failures are not successful response receipts", async () => {
  for (const fetch of [async () => ({ok:false, status:500, json:async()=>({usage:chat})}),
    async () => { throw new Error("fixture disconnected"); }]) {
    const rt = runtime({fetch});
    await assert.rejects(rt.load());
    assert.equal(rt.usage().requests, 0);
    assert.equal(rt.usage().unknownRequests, 0);
  }
}]);

async function popup(usage, {respond, confirm = () => true, translateContextBlock = Core.translateContextBlock} = {}) {
  const nodes = Object.fromEntries([...source("popup.html").matchAll(/id="([^"]+)"/g)].map(([,id]) => [id,
    {textContent:"", value:"", options:[], dataset:{}, style:{}, handlers:{},
      addEventListener(type, fn){this.handlers[type] = fn;}, appendChild(item){this.options.push(item);}}]));
  let init;
  const timers = [], events = {};
  const ctx = {console, URL, AbortController,
    setInterval(fn, ms){const timer = {fn, ms, cleared:false}; timers.push(timer); return timer;},
    clearInterval(timer){timer.cleared = true;},
    window:{DualsubCore:{...Core,translateContextBlock}, confirm, addEventListener(type, fn){events[type] = fn;}, removeEventListener(){}},
    document:{getElementById:id=>nodes[id], createElement:()=>({}),
      addEventListener(type, fn){if(type === "DOMContentLoaded") init = fn;}},
    chrome:{runtime:{}, storage:{local:{get(keys, cb){cb({});}}},
      tabs:{query(q, cb){cb([{id:1,url:"https://www.youtube.com/watch?v=fixture"}]);},
        sendMessage(id, msg, cb){cb(msg.type === "get-state" ?
          {tracks:[], apiUsage:usage, playbackStatus:"fixture playback"} : respond(msg));}}}};
  vm.runInNewContext(source("popup.js"), ctx);
  init();
  await new Promise(resolve => setImmediate(resolve));
  return {nodes, ctx, timers, events};
}

cases.push(["popup renders known/unknown receipts by phase and labels page scope, not cost", async () => {
  const rt = runtime({translateContextBlock:async options => {
    options.onUsage(null, "plan");
    options.onUsage(chat, "translation");
    options.onUsage(null, "repair");
    options.onUsage({input_tokens:5, output_tokens:1}, "retry");
    throw new Error("fixture complete");
  }});
  await assert.rejects(rt.load(), /fixture complete/);
  const {nodes} = await popup(rt.usage());
  const text = nodes.usageInfo.textContent;
  for (const label of ["分句", "翻译", "补译", "重试"]) assert.ok(text.includes(label), label);
  assert.match(text, /4 次/);
  assert.match(text, /已知 2/);
  assert.match(text, /未知 2/);
  assert.match(text, /总计 20/);
  assert.match(text, /prompt_tokens_details\.cached_tokens[^\n]*0/);
  assert.match(text, /不是费用/);
  assert.match(text, /非.*导出专属/);
  assert.equal(nodes.playbackStatus.textContent, "fixture playback");
  assert.equal(nodes.status.textContent, "", "usage must not overwrite connection diagnostics");
}]);

cases.push(["popup never turns unreported or partial token fields into a known zero", async () => {
  const rt = runtime({translateContextBlock:async options => {
    options.onUsage(null, "plan");
    options.onUsage({input_tokens:5}, "repair");
    throw new Error("fixture complete");
  }});
  await assert.rejects(rt.load(), /fixture complete/);
  const {nodes} = await popup(rt.usage());
  const text = nodes.usageInfo.textContent;
  assert.match(text, /已知 0 · 未知 2/);
  assert.match(text, /输入 5（1 次有值）/);
  assert.match(text, /输出 未知/);
  assert.match(text, /总计 未知/);
  assert.match(text, /缓存 Token：未报告/);
  const empty = await popup(runtime({}).usage());
  assert.match(empty.nodes.usageInfo.textContent, /尚无 API 响应回执/);
}]);

cases.push(["full-track confirmation describes clip batches, and progress usage is page-wide", async () => {
  let confirmation = "";
  const {nodes} = await popup({}, {confirm:text => {confirmation = text; return true;}, respond:msg => {
    if (msg.type === "export-srt") return {ok:false, missingUnits:15};
    if (msg.type === "prepare-full-srt") return {ok:true};
    if (msg.type === "full-srt-status") return {ok:true, status:"failed", error:"fixture stop",
      completedUnits:2,totalUnits:15,completedBatches:1,totalBatches:3,
      usage:{requests:2, knownRequests:1, unknownRequests:1, totalTokens:14,
        promptTokens:10, completionTokens:4, reasoningTokens:0,
        reported:{promptTokens:1,completionTokens:1,totalTokens:1,reasoningTokens:0}}};
    assert.fail(msg.type);
  }});
  const statuses = [];
  Object.defineProperty(nodes.status, "textContent", {set(value){statuses.push(value);},get(){return statuses.at(-1);}});
  await nodes.exportSrtBtn.handlers.click();
  assert.doesNotMatch(confirmation, /最多\s*8|8\s*个单元/);
  assert.match(confirmation, /字幕块|clip/);
  assert.match(confirmation, /补译|重试/);
  const progress = statuses.find(text => text.includes("全轨翻译："));
  assert.match(progress, /期间本页/);
  assert.match(progress, /已知 1 · 未知 1/);
  assert.match(progress, /总计 14/);
  assert.match(progress, /非.*导出专属/);
  assert.doesNotMatch(progress, /本次 Token/);
  assert.ok(progress.split("\n").length <= 3, "keep the fixed footer compact; phase details belong in the scrolling area");
}]);

cases.push(["an open popup refreshes receipt counters without overwriting diagnostics and stops on close", async () => {
  const usage = {requests:0};
  const {nodes, timers, events} = await popup(usage);
  assert.equal(timers.length, 1, "open popup needs a bounded status refresh timer");
  nodes.status.textContent = "connection diagnostic must survive";
  Object.assign(usage, {requests:1, knownRequests:0, unknownRequests:1,
    phases:{plan:{requests:1,knownRequests:0,unknownRequests:1,reported:{}}}, reported:{}});
  await timers[0].fn();
  assert.match(nodes.usageInfo.textContent, /1 次 · 已知 0 · 未知 1/);
  assert.match(nodes.usageInfo.textContent, /分句/);
  assert.equal(nodes.status.textContent, "connection diagnostic must survive");
  events.pagehide();
  assert.equal(timers[0].cleared, true);
}]);

cases.push(["connection diagnostics retain all attempt receipts including parse failures", async () => {
  for (const failed of [false, true]) {
    const {nodes} = await popup({}, {translateContextBlock:async options => {
      options.onUsage(chat, "translation");
      options.onUsage(null, "retry");
      if (failed) throw new Error("fixture coverage rejected");
      return {units:[{translation:"真空中不会溅起水花"}]};
    }});
    nodes.apiBaseUrl.value = "https://fixture.invalid/v1";
    nodes.apiModel.value = "fixture";
    await nodes.testBtn.handlers.click();
    const text = nodes.status.textContent;
    assert.match(text, failed ? /连接失败/ : /连接成功/);
    assert.match(text, /连接测试.*2 次/);
    assert.match(text, /translation[^\n]*14/);
    assert.match(text, /retry[^\n]*未知/);
    assert.match(text, /不计入本页/);
  }
}]);

cases.push(["invalid provider fields do not manufacture reported zero cache tokens", async () => {
  const rt = runtime({translateContextBlock:async options => {
    options.onUsage({prompt_tokens:10, completion_tokens:4, total_tokens:0, prompt_tokens_details:0}, "translation");
    options.onUsage({input_tokens:-1, output_tokens:NaN, total_tokens:"14", input_tokens_details:{cached_tokens:-1}}, "plan");
    throw new Error("fixture complete");
  }});
  await assert.rejects(rt.load(), /fixture complete/);
  const usage = rt.usage();
  assert.equal(usage.totalTokens, 0, "reported total zero cannot fall back to input+output");
  assert.equal(usage.knownRequests, 1);
  assert.equal(usage.unknownRequests, 1);
  assert.deepEqual(Object.keys(usage.cacheTokens), [], "malformed details are absent, not explicit cache zero");
}]);

cases.push(["a receipt rejected at arrival cannot leak into a later enabled state", async () => {
  const rt = runtime({translateContextBlock:async options => {
    rt.config.enabled = false;
    options.onUsage(chat, "plan");
    rt.config.enabled = true;
    options.onUsage(null, "translation");
    throw new Error("fixture complete");
  }});
  await assert.rejects(rt.load(), /fixture complete/);
  assert.equal(rt.usage().requests, 1);
  assert.equal(rt.usage().unknownRequests, 1);
  assert.equal(rt.usage().phases.plan.requests, 0);
}]);

cases.push(["real core through runtime: plan, missing tail, repair without usage and cache hit", async () => {
  const input = {index:2, startMs:0, endMs:8000, cues:[
    {start:0, end:4000, content:"The sky is blue."},
    {start:4000, end:8000, content:"The grass is green."}
  ]};
  const packets = [];
  const rt = runtime({fetch:async (_,req) => {
    const packet=JSON.parse(JSON.parse(req.body).messages[1].content);
    packets.push(packet);
    const response = packet.tokens ? {semanticCutsAfter:["g3"]} :
      {screens:[{from:"u0",text:packets.length===2?"天空是蓝色的":"草地是绿色的"}]};
    return {ok:true, status:200, json:async()=>({choices:[{message:{content:JSON.stringify(response)}}],
      usage:packets.length===3 ? undefined : chat})};
  }});
  const result=await rt.loadOrTranslateClip(input, "block", 1);
  assert.equal(packets.length,3);
  assert.deepEqual(packets[2].sentences.flat().map(p=>p.text),[input.cues[1].content]);
  assert.deepEqual(result.units.map(u=>u.translation),["天空是蓝色的","草地是绿色的"]);
  assert.equal((await rt.loadOrTranslateClip(input, "block", 1)).fromCache,true);
  const u=rt.usage();
  assert.equal(u.requests,3); assert.equal(u.knownRequests,2); assert.equal(u.totalTokens,28);
  assert.equal(u.phases.plan.requests,1); assert.equal(u.phases.translation.requests,1);
  assert.equal(u.phases.repair.unknownRequests,1); assert.equal(u.phases.retry.requests,0);
}]);

async function verify() {
  for (const [name, run] of cases) {
    await run();
    console.log("PASS usage " + name);
  }
  return cases.length;
}
module.exports = verify;
if (require.main === module) verify().catch(e => { console.error(e); process.exitCode = 1; });
