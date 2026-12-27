"use strict";
const assert = require("node:assert/strict");
const Core = require(process.env.DUALSUB_TEST_CORE || "../core.js");
const rows = units => units.map(u => [u.startMs, u.endMs, u.originalText, u.translation]);

// Retained first block. These are the track's interpolated word boundaries, not ASR times.
async function retained() {
  const input = [
    [4220, 5400, "This is a 3", "这是个3"],
    [6060, 8565, "It's sloppily written and rendered at an", "它写得很潦草，显示时的"],
    [8565, 10713, "extremely low resolution of 28x28 pixels", "分辨率极低，只有28×28像素"],
    [10713, 13720, "but your brain has no trouble recognizing it as a 3", "但你的大脑毫不费力就能把它识别为3"],
    [14340, 16559, "And I want you to take a moment to appreciate how", "我想请你花点时间体会一下"],
  ];
  const cues = input.map(([start, end, content], i) => {
    const words = Core.buildCanonicalTokenTimeline([{ start, end, content }]).tokens;
    const clock = i === 1 ? [6060, 6418, 6776, 7134, 7492, 7850, 8208, 8565] : null;
    const tokens = words.map((w, j) => ({ text: w.text, start: clock ? clock[j] : w.startMs,
      end: clock ? clock[j+1] : w.endMs, nativeTiming: false,
      sentenceEnd: (i === 0 || i === 3) && j === words.length - 1 }));
    return { start, end, content, tokens };
  });
  let calls = 0;
  const result = await Core.translateContextBlock({ cues, bypassBoundary: true, maxVisualWidth: 48,
    apiBaseUrl: "https://fixture.invalid/v1", apiModel: "fixture",
    fetchImpl: async (_, req) => {
      assert.equal(++calls, 1);
      const payload = JSON.parse(JSON.parse(req.body).messages[1].content);
      assert.deepEqual(payload.sentences.flat().map(p => [p.id, p.text]),
        input.map((r, i) => ["u"+i, r[2] + (i === 0 || i === 3 ? "." : "")]));
      assert.deepEqual(payload.maxTo, {u1:"u1", u2:"u2"});
      const content = JSON.stringify({ screens: input.map((r, i) => ({ from: "u"+i, text: r[3] })) });
      return { ok: true, json: async () => ({ choices: [{ message: { content } }] }) };
    } });
  assert.equal(calls, 1);
  const saved = JSON.parse(JSON.stringify(result.segments));
  assert.deepEqual(saved.map(s => s.translation), input.map(r => r[3]));
  const cached = Core.materializeReadableSemanticUnits(saved, cues, { requireIntegrity: true, maxVisualWidth: 48 });
  assert.deepEqual(cached, result.units);
  assert.deepEqual(saved, result.segments);
  assert.deepEqual(rows(cached), [input[0],
    [6060, 7134, "It's sloppily written", "它写得很潦草，"],
    [7134, 9639, "and rendered at an extremely low resolution", "显示时的分辨率极低，"],
    [9639, 10713, "of 28x28 pixels", "只有28×28像素"], input[3], input[4]]);
  const tokens = Core.buildCanonicalTokenTimeline(cues).tokens;
  let cursor = 0;
  for (const u of cached) {
    assert.equal(u.tokenStart, cursor);
    assert.deepEqual([u.srcStart, u.srcEnd], [cursor+1, u.tokenEnd]);
    assert.equal(u.startMs, tokens[cursor].startMs);
    assert.equal(u.endMs, tokens[u.tokenEnd-1].endMs);
    assert.equal(u.originalText, Core.joinRestoredWords(tokens.slice(cursor,u.tokenEnd).map(t => t.text)));
    assert.ok(u.translation && Core.semanticDisplayWidth(u.originalText) <= Core.SOURCE_DISPLAY_MAX_WIDTH);
    const w = Core.semanticDisplayWidth(u.translation);
    assert.ok(w <= 48 && u.endMs-u.startMs >= Math.ceil(w/2)*Core.READING_MS_PER_CHAR);
    cursor = u.tokenEnd;
  }
  assert.equal(cursor, tokens.length);
  saved[2].translation = "分辨率极低，只有28×29像素";
  assert.throws(() => Core.materializeReadableSemanticUnits(saved, cues, {requireIntegrity:true}), /integrity/);
  saved[2].integrity = Core.semanticSegmentIntegrity(saved[2]);
  assert.throws(() => Core.materializeReadableSemanticUnits(saved, cues, {requireIntegrity:true}), /quantity/);
}

// Independent synthetic pairs. The original signed segments must survive every refusal unchanged.
function pair({ a="It was tested and stored at a", b="low temperature", x="它经过了测试，存放时的", y="温度很低",
  gap=0, left=2800, right=1400, width=48, sentence=false, native=false, pauseMs, expected } = {}) {
  const cues = [{start:0, end:left, content:a}, {start:left+gap, end:left+gap+right, content:b}];
  const words = Core.buildCanonicalTokenTimeline([cues[0]]).tokens;
  if (sentence || native) cues[0].tokens = words.map((t,i) => ({text:t.text, start:t.startMs, end:t.endMs,
    sentenceEnd:sentence && i===words.length-1, nativeTiming:native}));
  const ts = Core.buildCanonicalTokenTimeline(cues);
  const segments = [x,y].map((translation,i) => {
    const s = {segmentId:"b"+i, tokenStart:i ? words.length : 0, tokenEnd:i ? ts.tokens.length : words.length,
      translation, sourceFingerprint:ts.sourceFingerprint, sourceTextHash:Core.hashCacheIdentity(cues[i].content)};
    return {...s,integrity:Core.semanticSegmentIntegrity(s)};
  });
  const units = Core.materializeReadableSemanticUnits(segments,cues,{requireIntegrity:true,maxVisualWidth:width,maxInternalGapMs:pauseMs});
  assert.deepEqual(rows(units), expected || [[0,left,a,x],[left+gap,left+gap+right,b,y]]);
  assert.equal(units.map(u=>u.translation).join(""),x+y);
}

// Exercise the actual outbound pieces, including the landing path with no planner.
async function boundaries(a,b,expected,options={}) {
  const cues=[a,b].map((content,i)=>({content,start:i*(2600+(options.gap||0)),end:2600+i*(2600+(options.gap||0))}));
  if(options.native) for(const c of cues) c.tokens=Core.buildCanonicalTokenTimeline([c]).tokens.map(t=>({
    text:t.text,start:t.startMs,end:t.endMs,nativeTiming:true}));
  let sent;
  const controller=new AbortController();
  await assert.rejects(Core.translateContextBlock({cues,bypassBoundary:true,apiBaseUrl:'https://fixture.invalid/v1',
    apiModel:'fixture',signal:controller.signal,fetchImpl:async (_,req)=>{
      sent=JSON.parse(JSON.parse(req.body).messages[1].content).sentences.flat().map(p=>p.text);
      controller.abort(); throw controller.signal.reason;
    }}));
  assert.deepEqual(sent,expected || [a,b]);
  assert.equal(sent.join(' '),a+' '+b);
}

async function verify() {
  const cases = [
    ["keep the count with the plural noun, not the previous verb",()=>boundaries("a diagram breaks down into three", "specific lines and other shapes.",
      ["a diagram breaks down into", "three specific lines and other shapes."])],
    ["keep a numbered group intact after a preposition",()=>boundaries("the data is usually divided into 12", "separate groups for review.",
      ["the data is usually divided into", "12 separate groups for review."])],
    ["never move a count across a pause",()=>boundaries("a diagram breaks down into three", "specific lines and other shapes.",null,{gap:1500})],
    ["never move a count with native timing",()=>boundaries("a diagram breaks down into three", "specific lines and other shapes.",null,{native:true})],
    ["keep ordinal counted from the end with its noun",()=>boundaries("we have to check the label on the third", "to last box before shipping",
      ["we have to check the label on", "the third to last box before shipping"])],
    ["break before a full predicate, not within its subject",()=>boundaries("check if the version in the fourth", "to last file is still supported",
      ["check if the version in the fourth to last file", "is still supported"])],
    ["don't strand the head of a compound object",()=>boundaries("What we need to do is put together a portable", "generator",
      ["What we need to do is", "put together a portable generator"])],
    ["quoted action keeps the whole subject",()=>boundaries("when people hear about a digital", "camera quote-unquote thinking.",
      ["when people hear about","a digital camera quote-unquote thinking."])],
    ["start a time clause before its article",()=>boundaries("how fast the rotor needs to turn before the", "motor starts producing enough current",["how fast the rotor needs to turn","before the motor starts producing enough current"])],
    ["time marker stays on the left when the full clause would exceed the width limit",()=>boundaries("how fast the rotor needs to turn before the", "motor starts supplying meaningful current.",["how fast the rotor needs to turn before","the motor starts supplying meaningful current."])],
    ["reference group split after an article",()=>boundaries("are very different from the", "ones arriving when the gate opens",["are very different","from the ones arriving when the gate opens"])],
    ["carry a measured container past the cut",()=>boundaries("and draw a diagram that takes in a grid of", "12x24 pixels like this",["and draw a diagram that takes in","a grid of 12x24 pixels like this"])],
    ["finish the comparison before its reference group",()=>boundaries("are very different from the ones", "arriving when the gate opens",["are very different","from the ones arriving when the gate opens"])],
    ["don't touch an actual ordinal list",()=>boundaries("we have to check the label on the third", "to make sure it is fine")],
    ["preserve native phrase timing",()=>boundaries("What we need to do is put together a portable", "generator",null,{native:true})],
    ["don't move an object across a pause",()=>boundaries("What we need to do is put together a portable", "generator",null,{gap:800})],
    ["retained first block + cache, aligned quantity overflow", retained],
    ["a single long source cue gives the model whole actions and a separate measurement", async () => {
      const content = "It was tested and stored at a particularly low temperature of 10 degrees Celsius";
      const {tokens,sourceFingerprint} = Core.buildCanonicalTokenTimeline([{content,start:0,end:6300}]);
      const cues = [tokens.slice(0,7),tokens.slice(7)].map(group => ({sourceFingerprint,
        start:group[0].startMs, end:group.at(-1).endMs, content:group.map(t=>t.text).join(" "),
        tokens:group.map(t=>({text:t.text,start:t.startMs,end:t.endMs,nativeTiming:false,sourceCueEnd:t===tokens.at(-1)})),
      }));
      let calls=0;
      const result = await Core.translateContextBlock({cues,bypassBoundary:true,apiBaseUrl:"https://fixture.invalid/v1",
        apiModel:"fixture",fetchImpl:async (_,req)=>{
          assert.equal(++calls,1);
          const p=JSON.parse(JSON.parse(req.body).messages[1].content);
          assert.deepEqual(p.sentences.flat().map(x=>x.text),["It was tested","and stored at a particularly low temperature","of 10 degrees Celsius"]);
          const screens=["它经过了测试","随后在极低的温度下存放","温度仅为10摄氏度"].map((text,i)=>({from:"u"+i,text}));
          return {ok:true,json:async()=>({choices:[{message:{content:JSON.stringify({screens})}}]})};
        }});
      assert.equal(calls,1);
      assert.equal(result.units.map(u=>u.originalText).join(" "),content);
      assert.deepEqual(result.units.map(u=>[u.startMs,u.endMs]),[[0,tokens[3].startMs],[tokens[3].startMs,tokens[10].startMs],[tokens[10].startMs,6300]]);
      assert.deepEqual(Core.materializeReadableSemanticUnits(result.segments,cues,{requireIntegrity:true}),result.units);
    }],
    ["elliptical second clause still follows the spoken action", () => pair({
      a:"It's sloppily written and rendered at an", b:"extremely low resolution of 28x28 pixels",
      x:"它写得很潦草，", y:"分辨率极低，只有28×28像素，", left:2800, right:2450,
      expected:[[0,1200,"It's sloppily written","它写得很潦草，"],
        [1200,4025,"and rendered at an extremely low resolution","分辨率极低，"],
        [4025,5250,"of 28x28 pixels","只有28×28像素，"]]})],
    ["subordinate introduction keeps subject and predicate together", () => pair({
      a:"As the records show solar", b:"panels are popular here", x:"记录显示，太阳能", y:"板在这里很受欢迎", left:1600, right:1920,
      expected:[[0,1280,"As the records show","记录显示，"],[1280,3520,"solar panels are popular here","太阳能板在这里很受欢迎"]]})],
    ["no recut if the introduction lacks a matching comma", () => pair({
      a:"As the records show solar", b:"panels are popular here", x:"记录显示太阳能", y:"板在这里很受欢迎", left:1600, right:1920})],
    ["non-predicate continuation is ambiguous", () => pair({
      a:"As the records show solar", b:"panels and old pipes", x:"记录显示，太阳能", y:"板和旧水管", left:1600, right:1920})],
    ["two screens when both lines fit", () => pair({expected:[
      [0,1200,"It was tested","它经过了测试，"], [1200,4200,"and stored at a low temperature","存放时的温度很低"]]})],
    ["another unit and clock", () => pair({b:"particularly low temperature of 10 degrees Celsius", y:"温度很低，仅为10摄氏度", right:2800, expected:[
      [0,1200,"It was tested","它经过了测试，"], [1200,4000,"and stored at a particularly low temperature","存放时的温度很低，"],
      [4000,5600,"of 10 degrees Celsius","仅为10摄氏度"]]})],
    ...Object.entries({
      "real pause": {gap:750}, "custom pause": {gap:500,pauseMs:500}, "sentence flag": {sentence:true},
      "source terminal": {a:"It was tested and stored at a."}, "native timing": {native:true},
      "empty translation": {y:""}, "empty first": {x:""}, "left too fast": {left:1400},
      "source too wide": {b:"exceptionally challenging temperature"},
      "target too wide": {y:"温度非常低而且十分稳定",width:24},
      "no English anchor": {a:"It was tested before storage at a"},
      "sentence particle": {x:"它通过测试，是真的"}, "negation": {y:"温度并不是很低"},
      "contrast": {b:"but this failed",y:"可是测试失败了"}, "standalone reply": {y:"是的",b:"very low temperature"},
      "no independent quantity": {b:"particularly low temperature of the room", y:"温度很低，就是室温"},
      "qualifier after reading": {b:"low temperature of 10 degrees Celsius or more", y:"温度很低，至少10摄氏度", right:2400},
      "number in modifier": {x:"它通过测试，二次存放时的"},
      "no time for a third screen": {b:"particularly low temperature of 10 degrees Celsius", y:"温度很低，仅为10摄氏度", right:1400},
    }).map(([name,args]) => [name,()=>pair(args)]),
  ];
  const failed=[];
  for (const [name,run] of cases) {
    try { await run(); console.log("PASS phrasing:", name); }
    catch (error) { failed.push(name); console.error("FAIL phrasing:", name, error.stack); }
  }
  assert.deepEqual(failed, []);
  return cases.length;
}
module.exports = verify;
if (require.main === module) verify().catch(error => { console.error(error); process.exitCode = 1; });
