"use strict";
const assert = require("node:assert/strict");
const Core = require("../core.js");
const { planningCutIds } = require("./planning-wire.js");
const options = { apiBaseUrl: "https://fixture.invalid/v1", apiModel: "fixture", apiKey: "fixture", maxVisualWidth: 52 };
const cuesOf = (...texts) => texts.map((content, i) => ({ content, start: i * 2000, end: i * 2000 + 2000 }));
const screensOf = (...texts) => ({ screens: texts.map((text, i) => ({ from: "u" + i, to: "u" + i, text })) });
const reply = output => ({ ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(output) } }] }) });
function parse(source, ...translations) {
  const pieces = source.map((sourceText, i) => ({ alias: "u" + i, sourceText, tokenStart: i, tokenEnd: i + 1 }));
  return Core.parseScreenCoverageResponse(JSON.stringify(screensOf(...translations)), pieces, { lenient: true });
}
const pressure = ["At 2,500 millitorr,", "roughly 0.05 psi."];
const good = ["气压为2500毫托", "约合0.05磅/平方英寸"];
async function verify() {
  const cases = [];
  cases.push(["repeated counts must be supported on both screens without excusing duplicated words", () => {
    function strict(a, b, x, y) {
      const pieces = [a,b].map((sourceText,i)=>({sourceText,alias:'u'+i,tokenStart:4*i,tokenEnd:4*i+4}));
      return Core.parseScreenCoverageResponse(JSON.stringify(screensOf(x,y)),pieces,{strictSoft:true});
    }
    const a='There are 13,000 switches.', b='13,000 knobs change the settings.';
    const x='这里有13,000 个开关', y='13000个旋钮用来调节';
    assert.equal(strict(a,b,x,y).length,2);
    assert.equal(strict('Buy 240000 chairs.', '240,000 lamps arrive later.', '购买240000把椅子', '240,000盏灯稍后到货').length,2);
    for (const bad of ['The knobs turn.', '113000 knobs.', '13,000.5 knobs.', '-13000 knobs.', 'X13000 knobs.', '13,000 and 13,000 more.']) {
      assert.throws(()=>strict(a,bad,x,y),/重复/);
    }
    for (const bad of ['有13.000个开关','有负13000个开关','有113000个开关','有13,000个和13000个开关']) {
      assert.throws(()=>strict(a,b,bad,y),/重复/);
    }
    assert.throws(()=>strict(a,b,'13000个开关用于调节音量','13000个旋钮用于调节音量'),/重复/);
    assert.throws(()=>strict(a,b,'这里有13000个开关','13000个开关供调节'),/重复/);
    assert.throws(()=>strict('13,000 watts.', '13,000 volts.', '13000瓦功率', '13000安电流'),/quantity/);
    assert.throws(()=>parse(['13,000 watts.', '13,000 volts.'], '13000瓦功率', '13000瓦电压'),/quantity/);
  }]);
  cases.push(["pixel dimensions stay in order on their source screen, not on the preceding object",()=>{
    const source=['for me a program that takes in a grid of','28x28 pixels like this and outputs a'];
    for (const bad of [['它接收28×28像素网格','并输出一个'],['它接收28x28像素网格','28乘28像素，并输出一个'],['接收网格','并输出一个']]) {
      assert.throws(()=>parse(source,...bad),/quantity/);
    }
    for (const dim of ['28 乘 28','28x28','28×28','２８ Ｘ ２８','28*28']) {
      assert.doesNotThrow(()=>parse(source,'写个接收网格的程序','像这种'+dim+'像素的，再输出'));
    }
    assert.throws(()=>parse(['render 48 X 32 pixels'],'绘制32×48像素'),/quantity/);
    assert.throws(()=>parse(['render 48','x 32 pixels'],'绘制48','乘32像素'),/quantity/);
    assert.doesNotThrow(()=>parse(['Model R28x28 and 784 pixel neurons'],'这个型号和784个像素神经元'));
    assert.doesNotThrow(()=>parse(['render 48 x 32 pixels'],'绘制48乘以32的图像'));
  }]);
  cases.push(["a digit identified at the end of a sentence cannot migrate to the next one",async()=>{
    const src=['We have no trouble recognizing it as a 3.', 'And we can do this quickly.'];
    const moved=['我们能轻松把它识别为','3。我们很快就能做到'];
    assert.throws(()=>parse(src,...moved),/quantity/);
    assert.throws(()=>parse(['We classified it as a 7.'],'把它归为数字八'),/quantity/);
    assert.throws(()=>parse(['They read it as a 7.'],'读成了17'),/quantity/);
    assert.doesNotThrow(()=>parse(['We classify it as a 5.'],'我们把它归为五'));
    assert.doesNotThrow(()=>parse(['Read it as a 3.5.'],'把它读成三点五'));
    assert.doesNotThrow(()=>parse(['We recognize it as a 3D model.'],'我们认出这是立体模型'));
    assert.doesNotThrow(()=>parse(['Read it as a 1.'],'读成一个1'));
    const cues=cuesOf(...src), valid=['我们能轻松认出这是个3','我们很快就能做到'];
    let count=0;
    const result=await Core.translateContextBlock({...options,cues,bypassBoundary:true,fetchImpl:async(_,req)=>{
      const [system,user]=JSON.parse(req.body).messages;
      assert.deepEqual(JSON.parse(user.content).sentences.flat().map(q=>q.text),src);
      if(++count===2)assert.match(system.content,/quantity/);
      return reply(screensOf(...(count===1?moved:valid)));
    }});
    assert.equal(count,2);assert.deepEqual(result.units.map(q=>q.translation),valid);
    const wrong=result.segments.map((q,i)=>{const seg={...q,translation:moved[i]};return {...seg,integrity:Core.semanticSegmentIntegrity(seg)};});
    assert.throws(()=>Core.materializeReadableSemanticUnits(wrong,cues,{requireIntegrity:true}),/quantity/);
    assert.deepEqual(Core.materializeReadableSemanticUnits(result.segments,cues,{requireIntegrity:true}).map(q=>q.startMs),[0,2000]);
  }]);
  cases.push(["a plural numeral is a digit, not elapsed time; require the right digit",()=>{
    const phrase="these are recognizable as 3s";
    for(const ok of ["都认得出是3","它们都是数字三"])assert.doesNotThrow(()=>parse([phrase],ok));
    for(const bad of ["都认得出是4","它们都能认出","可以辨认为3秒"])assert.throws(()=>parse([phrase],bad),/quantity/);
    for (const span of ["wait for 3s", "3 s remaining", "at 3s", "after 3 seconds", "recognizable after 3s"]) {
      assert.throws(()=>parse([span],"数字3"),/quantity/);assert.doesNotThrow(()=>parse([span],"等三秒"));
    }
    assert.doesNotThrow(()=>parse([phrase,"wait 3s"],"可以认作3","等三秒"));
  }]);
  cases.push(["spoken electrical readings belong to the matching screen, not an adjacent screen", () => {
    const span = ['they can shove three whole kilowatts of', 'power into their water boily things.'];
    for (const z of ['他们能用四千瓦的功率', '他们能用三瓦的功率','他们能用3千瓦时的电量','他们可以用很大的功率']) {
      assert.throws(() => parse(span,z,'灌进烧水壶里'),/quantity/);
    }
    assert.throws(() => parse(span,'他们用三千瓦的功率','烧水壶也有3千瓦'), /quantity/);
    assert.throws(() => parse(['at three whole','kilowatts'], '功率为三','千瓦'),/quantity/);
    for (const z of ['他们能提供整整3千瓦的电','他们能把整整三千瓦的功率','他们能把足足3 kW的功率']) {
      assert.equal(parse(span,z,'灌进烧水壶里')[0].text,z);
    }
    assert.throws(()=>parse(['Five volts and two amps.'],'五伏三安'),/quantity/);
    assert.equal(parse(['Five volts and two amps.'],'五伏两安')[0].text,'五伏两安');
    // A suffix of a compound number must not be treated as an independent fact.
    for (const [line,value] of [['twenty-three',23],['twenty three',23],['two point three',2.3],['one hundred and three',103]]) {
      assert.doesNotThrow(()=>parse([line+' kilowatts'],'功率为'+value+'千瓦'));
    }
  }]);
  cases.push(["each screen owns its whole number and unit, even on the lenient final attempt", () => {
    for (const texts of [["降到低压", good[1]], ["气压为2500", good[1]], [good[0]], good.slice().reverse(),
      ["气压为2500 psi", "约合0.05毫托"], ["气压为12,500毫托", good[1]], [good[0], "约为0.051 psi"],
      ["气压为2500毫托，约0.05 psi", "现在很低"], ["气压为2500毫托，约0.05 psi", good[1]]]) {
      assert.throws(() => parse(pressure, ...texts), /screen coverage quantity/, texts.join(" / "));
    }
    assert.throws(() => parse(["At 5 kg and 5 kg."], "重5公斤"), /quantity/);
    assert.throws(() => parse(["At 2,500", "millitorr"], "气压2500", "毫托"), /quantity/);
    assert.deepEqual(parse(pressure, ...good).map(s => s.text), good);
  }]);
  cases.push(["existing retry repairs once and fails closed after two invalid answers", async () => {
    for (const repair of [true, false]) {
      const sent = [];
      const run = Core.translateContextBlock({ ...options, cues: cuesOf(...pressure), bypassBoundary: true, lenient: true,
        fetchImpl: async (_, req) => {
          const body = JSON.parse(req.body);
          sent.push(body.messages[0].content);
          return reply(screensOf(...(repair && sent.length === 2 ? good : ["气压很低", good[1]])));
        } });
      if (repair) assert.deepEqual((await run).units.map(u => u.translation), good);
      else await assert.rejects(run, /screen coverage quantity/);
      assert.equal(sent.length, 2);
      assert.match(sent[1], /quantity.*2,500 millitorr/);
    }
  }]);
  cases.push(["integrity-valid stale cache cannot split or move a measurement, even at a recovered sentence cut", () => {
    const cached = (cues, ends, texts) => {
      const timeline = Core.buildCanonicalTokenTimeline(cues);
      const segments = ends.map((tokenEnd, i) => {
        const tokenStart = ends[i - 1] || 0;
        const span = timeline.tokens.slice(tokenStart, tokenEnd);
        const segment = { segmentId: "b" + i, tokenStart, tokenEnd, translation: texts[i], sourceFingerprint: timeline.sourceFingerprint,
          sourceTextHash: Core.hashCacheIdentity(Core.joinRestoredWords(span.map(t => t.text))) };
        return { ...segment, integrity: Core.semanticSegmentIntegrity(segment) };
      });
      return Core.materializeReadableSemanticUnits(segments, cues, { requireIntegrity: true });
    };
    const cues = cuesOf(...pressure);
    assert.throws(() => cached(cues, [3, 6], ["压力很低", good[1]]), /quantity/);
    assert.throws(() => cached(cues, [3, 6], good.slice().reverse()), /quantity/);
    assert.throws(() => cached(cues, [2, 6], ["气压为2500", "毫托，约0.05 psi"]), /quantity/);
    assert.throws(() => cached(cuesOf("At 2,500 millitorr.", pressure[1]), [6], [good.slice().reverse().join("。")]), /quantity/);
    assert.deepEqual(cached(cues, [3, 6], good).map(u => u.translation), good);
  }]);
  cases.push(["source caps, raw cue seams, snapshot and clip targets preserve both pressure readings", () => {
    const source = cuesOf("The pressure was 2,500", "millitorr, or about 0.05", "psi at sea level.");
    const check = lines => {
      assert.ok(lines.some(s => s.includes("2,500 millitorr")), JSON.stringify(lines));
      assert.ok(lines.some(s => s.includes("0.05 psi")), JSON.stringify(lines));
    };
    for (const cues of [source, cuesOf(source.map(c => c.content).join(" "))]) {
      const fallback = Core.resegmentCues(cues, { maxWords: 4, continuationMaxWords: 4 });
      check(fallback.map(c => c.content));
      assert.ok(fallback.every(c => Core.restoredWords(c.content).length <= 4));
      const timeline = Core.buildCanonicalTokenTimeline(cues);
      const units = Core.buildCueTokenSpanUnits(timeline, fallback);
      assert.ok(Core.validateTokenSpanCoverage(timeline, units).ok);
      const snapshot = Core.cuesFromTimelineSnapshot(Core.createTimelineSnapshot({ timeline, units }));
      check(snapshot.map(c => c.content));
    }
    const clips = Core.sliceClipsByCue(source, 1800);
    check(clips.map(clip => clip.cues.map(c => c.content).join(" ")));
    assert.deepEqual(clips.flatMap(clip => clip.cues), source);
  }]);
  cases.push(["first and regular requests close raw cue cuts without changing source coverage or timing", async () => {
    for (const bypassBoundary of [true, false]) {
      const cues = cuesOf("At 2,500", "millitorr,", "about 0.05", "psi.");
      const payloads = [];
      const result = await Core.translateContextBlock({ ...options, cues, bypassBoundary, fetchImpl: async (_, req) => {
        const p = JSON.parse(JSON.parse(req.body).messages[1].content);
        if (p.tokens) {
          assert.ok(!planningCutIds(p).includes("g1") && !planningCutIds(p).includes("g4"));
          return reply({ semanticCutsAfter: ["g2"] });
        }
        payloads.push(p.sentences.flat().map(piece => piece.text));
        return reply(screensOf(...good));
      } });
      assert.deepEqual(payloads, [["At 2,500 millitorr,", "about 0.05 psi."]]);
      assert.deepEqual(result.units.map(u => [u.tokenStart, u.tokenEnd, u.startMs, u.endMs]), [[0, 3, 0, 4000], [3, 6, 4000, 8000]]);
      assert.deepEqual(Core.materializeReadableSemanticUnits(result.segments, cues, { requireIntegrity: true }), result.units);
    }
  }]);
  cases.push(["planner protects multi-token units and grouped numbers", () => {
    const tokens = ["2", "500", "milli", "torr", "or", "0.05", "pounds", "per", "square", "inch"].map((text, i) => ({ id: String(i), text }));
    assert.deepEqual(Core.semanticPlanningGroups(tokens).groups.map(g => g.toId), ["3", "4", "9"]);
  }]);
  cases.push(["formatting and unit aliases remain equivalent without accepting omissions", () => {
    for (const [original, translated] of [
      ["At 2,500 millitorr", "读数为２５００ mTorr"], ["2,500 mTorr", "读数，2 500.00毫托"],
      ["at 0.05 psi", "气压是.050 PSI"], ["0.05 psi", "每平方英寸0.05磅"],
      ["0.05 pounds per square inch", "压力为0.05磅每平方英寸"], ["0.05 psi", "压力为0.05 lbf/in²"],
      ["2.50 kPa", "气压2.5千帕"], ["100 mbar", "气压100毫巴"], ["0.1mm", "误差为0.1毫米"],
      ["8.8 kilowatts", "功率8.8千瓦"], ["1,500 watts", "功率1500瓦特"], ["240-volt circuit", "240伏电路"],
      ["six of the 5 kg bags", "每袋5千克，取六袋"], ["100 percent", "占100％"], ["at −3°C", "气温-3摄氏度"],
      ["12 km/h", "时速12公里"], ["2 minutes and 29 seconds", "用时2分29秒"], ["12.5 cm", "长12.5厘米"],
      ["3 liters", "容量为3升"], ["250 ms", "延时250毫秒"], ["0.05 psi", "0.05 PSI"],
      ["The 2,500 mTorr setting", "设为两千五百毫托"], ["3 minutes", "需要三分钟"],
    ]) {
      assert.throws(() => parse([original], "少了一组数据"), /quantity/, original);
      assert.equal(parse([original], translated)[0].text, Core.sanitizeSubtitleLine(translated), translated);
    }
    for (const [original, wrong] of [["−3°C", "气温为3摄氏度"], ["1.2 kW", "功率1.2瓦"], ["12 kg", "重112公斤"],
      ["12 kg", "重1.12公斤"], ["0.05 psi", "压力0.05磅"], ["0.05 psi", "读数0.05 psionic"],
      ["2,500 mTorr", "压力2500托"], ["5 kg and 3 cm", "重3公斤，长5厘米"]]) {
      assert.throws(() => parse([original], wrong), /quantity/, wrong);
    }
  }]);
  cases.push(["counts, identifiers, times and ambiguous units do not trigger the quantity gate", () => {
    for (const source of ["There are 2,500 people", "Chapter 2 in our book", "X500 psi", "V12 Engine", "Number 3 a day",
      "we read 3 messages", "there are 20 ways", "at 12:30", "1/2 kg", "at 12:30 minutes", "the code A-5 W", "20 psionic powers"]) {
      assert.equal(parse([source], "普通句子")[0].text, "普通句子", source);
    }
  }]);
  cases.push(["separately timed pressure readings cannot be submitted, cached or merged as one screen", async () => {
    const tokens = ["2,500", "millitorr", "or", "0.05", "psi"].map((text, i) => ({ text, start: i * 125, end: i * 125 + 125 }));
    const cues = [{ content: tokens.map(t => t.text).join(" "), start: 0, end: 625, tokens }];
    assert.deepEqual([...Core.pressureScreenCuts(tokens)], [2]);
    assert.equal(parse(["0.05 psi"], "0.05磅/平方英寸")[0].text, "0.05磅/平方英寸");
    const merged = { from: "u0", to: "u1", text: good.join("，") };
    let calls = 0;
    const result = await Core.translateContextBlock({ ...options, cues, bypassBoundary: true, fetchImpl: async (_, req) => {
      const p = JSON.parse(JSON.parse(req.body).messages[1].content);
      assert.deepEqual(p.sentences.flat().map(piece => piece.text), ["2,500 millitorr", "or 0.05 psi"]);
      assert.equal(p.maxTo.u0, "u0");
      return reply(++calls === 1 ? { screens: [merged] } : screensOf(...good));
    } });
    assert.equal(calls, 2);
    assert.deepEqual(result.units.map(u => u.startMs), [0, 250]);
    const cached = { segmentId: "b0", tokenStart: 0, tokenEnd: 5, translation: merged.text };
    cached.integrity = Core.semanticSegmentIntegrity(cached);
    assert.throws(() => Core.materializeReadableSemanticUnits([cached], cues, { requireIntegrity: true }), /quantity/);
  }]);
  for (const [name, test] of cases) {
    await test();
    console.log("PASS quantity " + name);
  }
  return cases.length;
}
module.exports = verify;
if (require.main === module) verify().catch(error => { console.error(error); process.exitCode = 1; });
