"use strict";
const assert = require("node:assert/strict");
const Core = require("../core.js");

const options = { apiBaseUrl: "https://fixture.invalid/v1", apiModel: "fixture", attempts: 1 };
const timed = words => words.map((text, i) => ({ id: `track:${101 + i}`, text, startMs: i * 250, endMs: (i + 1) * 250 }));
const reply = output => ({ ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(output) } }] }) });

// Capture the actual wire outside the retry/catch path so assertion failures stay visible.
async function restore(tokens, cuts = [], opts = {}) {
  const requests = [];
  const result = await Core.restoreTokenBoundaries({ ...options, tokens, ...opts, fetchImpl: async (_, req) => {
    const [system, user] = JSON.parse(req.body).messages;
    requests.push({ prompt: system.content, payload: JSON.parse(user.content) });
    return reply({ semanticCutsAfter: typeof cuts === "function" ? cuts(requests.length - 1) : cuts });
  } });
  return { ...result, requests };
}

async function verify() {
  const cases = [
    ["screen-path refinement shortens IDs, validates group ends and keeps custom prompts intact", async () => {
      const tokens=timed("Every available sensor shows 12 watts until the device is ready to record another complete series of readings today".split(" ")).map(t=>({...t, tokenId:t.id}));
      const marks=tokens.map(()=>"");
      const groups=Core.semanticPlanningGroups(tokens).groups;
      const run=async (id,opts={})=>{
        let sent,err;
        const result=await Core.refineOversizedSemanticUnits(tokens,marks,{...options,semanticOnly:true,...opts,
          onRefineFailure:e=>err=e,fetchImpl:async (_,req)=>{
            sent=JSON.parse(req.body).messages;return reply({semanticCutsAfter:[id]});
          }});
        return {result,err,body:JSON.parse(sent[1].content),sys:sent[0].content};
      };
      const a=await run('g5');assert.equal(a.err,undefined);
      assert.deepEqual(a.body.groups,groups.map(g=>({toId:'g'+(g.tokenEnd-1),text:g.text})));
      assert.deepEqual(a.result,marks.map((_,i)=>i===5?'.':''));
      const bad=await run('g4');assert.match(bad.err,/unknown/);assert.deepEqual(bad.result,marks);
      const b=await run(tokens[5].id,{refineSystemPrompt:'use canonical IDs'});
      assert.equal(b.sys,'use canonical IDs');assert.deepEqual(b.result,a.result);
      assert.deepEqual(b.body.groups,groups.map(({fromId,toId,text})=>({fromId,toId,text})));
    }],
    ["a standalone digit may finish a clause without swallowing the next predicate",async()=>{
      const words = ["this","3","are","different","between","0","and","1","It's","not","this","3","But","28","pixels","and","3","seconds"];
      const tokens = timed(words); tokens[7].sourceCueEnd = tokens[11].sourceCueEnd = true;
      const {requests,marks} = await restore(tokens,["g1","g7","g11","g14","g17"]);
      assert.equal(requests.length,1);assert.deepEqual(marks.flatMap((m,i)=>m?[i]:[]),[1,7,11,14,17]);
      for (const i of [13,16]) assert.equal(requests[0].payload.tokens[i][2],null);
      await assert.rejects(restore(tokens,["g16"]),/invalid boundary plan/);
    }],
    ["retry supplies legal cut IDs instead of repeating the identical request",async()=>{
      const tokens=timed(["offset","0.1","mm","today"]);
      const {requests,marks}=await restore(tokens,n=>n?["g2"]:["g1"],{attempts:2});
      assert.equal(requests.length,2);assert.deepEqual(requests[0].payload,requests[1].payload);
      assert.match(requests[1].prompt,/g0,g2,g3/);assert.match(requests[1].prompt,/unknown semanticCutsAfter token ID: g1/, "重试须指出哪个编号不可切");assert.deepEqual(marks,["","",".",""]);
      await assert.rejects(restore(tokens,["g1"],{attempts:2}),/invalid boundary plan/);
    }],
    ["a standalone number before a content verb stays cuttable", async () => {
      // 真机 "between 0 and 1 represents how much the system thinks"：旧分组把「1 represents」
      // 锁成不可切，模型坚持切 g36，规划连续 5 轮被判无效。量值+名词（10 neurons、3 seconds）仍须锁住。
      const verbs = Core.semanticPlanningGroups(timed(["number", "that’s", "between", "0", "and", "1", "represents", "how", "much", "the", "system", "thinks"])).groups;
      assert.ok(verbs.some(g => g.tokenEnd - 1 === 5), "1 之后必须可切");
      const units = Core.semanticPlanningGroups(timed(["this", "has", "10", "neurons"])).groups;
      assert.deepEqual(units.map(g => g.tokenEnd - 1), [0, 1, 3]);
      const { marks } = await restore(timed(["between", "0", "and", "1", "represents"]), ["g3"]);
      assert.deepEqual(marks, ["", "", "", ".", ""]);
    }],
    ["default sends one tuple per canonical token and a width only at a legal cut", async () => {
      const tokens = timed(["offset", "0.1", "mm", "today"]);
      const { requests, marks } = await restore(tokens, ["g2"], {
        preferredMaxWords: 7, maxWords: 9, preferredVisualWidth: 31, maxVisualWidth: 47,
      });
      assert.equal(requests.length, 1);
      assert.deepEqual(requests[0].payload, {
        sourceText: "offset 0.1 mm today",
        tokens: [["g0", "offset", 6], ["g1", "0.1", null], ["g2", "mm", 6], ["g3", "today", 5]],
        preferredTokens: 7, maxTokens: 9, preferredVisualWidth: 31, maxVisualWidth: 47,
      });
      assert.deepEqual(marks, ["", "", ".", ""]);
      assert.equal(requests[0].prompt, Core.DEFAULT_RESTORATION_PROMPT);
      assert.match(requests[0].prompt, /null.*禁止切/);
      assert.match(requests[0].prompt, /组宽.*数字/);
      assert.doesNotMatch(requests[0].prompt, /groups|groupWidths/);
    }],
    ["custom planning prompts retain the previous wire schema", async () => {
      const { requests, marks } = await restore(timed(["offset", "0.1", "mm", "today"]), ["g2"], { systemPrompt: "custom groups protocol" });
      assert.equal(requests[0].prompt, "custom groups protocol");
      assert.deepEqual(requests[0].payload.tokens, ["offset", "0.1", "mm", "today"].map((text, i) => ({ id: "g" + i, text })));
      assert.deepEqual(requests[0].payload.groups, ["g0", "g2", "g3"]);
      assert.deepEqual(requests[0].payload.groupWidths, [6, 6, 5]);
      assert.deepEqual(marks, ["", "", ".", ""]);
    }],
    ["Japanese aliases use tokenEnd minus one, not lexical group order", async () => {
      const tokens = timed(Array.from("今日は電気ケトルを試します"));
      const groups = Core.semanticPlanningGroups(tokens).groups;
      assert.ok(groups.length < tokens.length);
      const end = groups.find(g => g.tokenEnd - 1 !== groups.indexOf(g));
      assert.ok(end);
      const { requests, marks } = await restore(tokens, ["g" + (end.tokenEnd - 1)]);
      assert.deepEqual(requests[0].payload.tokens.filter(t => typeof t[2] === "number").map(t => t[0]), groups.map(g => "g" + (g.tokenEnd - 1)));
      assert.equal(marks[end.tokenEnd - 1], ".");
      assert.equal(marks.filter(Boolean).length, 1);
      await assert.rejects(restore(tokens, [requests[0].payload.tokens.find(t => t[2] === null)[0]]), /invalid boundary plan/);
    }],
    ["a numeric zero width is a legal boundary, null is not", async () => {
      const { requests, marks } = await restore(timed(["\u0301"]), ["g0"]);
      assert.deepEqual(requests[0].payload.tokens, [["g0", "\u0301", 0]]);
      assert.deepEqual(marks, ["."]);
    }],
    ["fallback tokens in a mixed chunk keep numeric widths at all accepted aliases", async () => {
      const { requests, marks } = await restore(timed(["word", "\u0301", "next"]), ["g1"]);
      assert.deepEqual(requests[0].payload.tokens[1], ["g1", "\u0301", 0]);
      assert.deepEqual(marks, ["", ".", ""]);
    }],
    ["optional display and refinement each report plan usage before parsing", async () => {
      const tokens = timed("the complete subtitle here is much longer than a single segment of speech so it needs another cut now".split(" "))
        .map(t => ({...t, tokenId: t.id}));
      const receipts = [];
      const opts = {...options, onUsage: (raw, phase) => receipts.push([raw, phase]),
        fetchImpl: async () => reply({ unexpected: [] })};
      const marks = tokens.map(() => "");
      assert.deepEqual(await Core.suggestDisplayTokenBoundaries(tokens, marks, opts), []);
      assert.deepEqual(await Core.refineOversizedSemanticUnits(tokens, marks, opts), marks);
      assert.deepEqual(receipts, [[null, "plan"], [null, "plan"]]);
    }],
  ];
  for (const [name, test] of cases) {
    await test();
    console.log("PASS compact planning: " + name);
  }
  return cases.length;
}
module.exports = { verify };
if (require.main === module) verify().catch(error => { console.error(error); process.exitCode = 1; });