"use strict";
const assert = require("node:assert/strict");
const Core = require(process.env.DUALSUB_GROUPING_CORE || "../core.js");
const { planningCutIds } = require("./planning-wire.js");
const options = { apiBaseUrl: "https://fixture.invalid/v1", apiModel: "fixture", apiKey: "fixture", maxVisualWidth: 48 };
const response = output => ({ ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(output) } }] }) });
function retainedFirstSentence() {
  // Existing genuine JSON3 fixture, restricted to the exact installed 240–5520ms source.
  const raw = JSON.parse(JSON.stringify(require("./fixtures/youtube-axt-sentence-split-raw.json")));
  raw.events = raw.events.slice(0, 5);
  raw.events[4].dDurationMs = 1520;
  raw.events[4].segs = raw.events[4].segs.slice(0, 2);
  const source = Core.cleanupCues(Core.parseJson3(raw));
  const timeline = Core.buildCanonicalTokenTimeline(source);
  const fallback = Core.resegmentCues(source, {
    tailTrimMs: Core.DEFAULT_CONFIG.tailTrimMs, maxWords: Core.DISPLAY_UNIT_MAX_WORDS,
    maxVisualWidth: Core.SOURCE_DISPLAY_MAX_WIDTH, continuationMaxWords: Core.SOURCE_UNIT_MAX_WORDS, rollingSource: true,
  });
  const snapshot = Core.createTimelineSnapshot({ revision: 1, videoId: "fixture", trackCode: "en", timeline,
    units: Core.buildCueTokenSpanUnits(timeline, fallback) });
  return Core.cuesFromTimelineSnapshot(snapshot);
}
function assertCoverage(result, count) {
  let cursor = 0;
  for (const segment of result.segments) { assert.equal(segment.tokenStart, cursor); cursor = segment.tokenEnd; }
  assert.equal(cursor, count);
}
async function verify() {
  const cases = [
    ["restoring a noun phrase cannot strand a sub-second predicate to its left", async()=>{
      const src=["just requires","learning which combination","of subcomponents corresponds to which digits"];
      let j=0, sent;
      const cues=src.map(content=>{
        const tokens=content.split(" ").map(text=>({text,start:j*275,end:++j*275,nativeTiming:false}));
        return {content,start:tokens[0].start,end:tokens.at(-1).end,tokens,sourceFingerprint:"snapshot"};
      });
      const result=await Core.translateContextBlock({...options,cues,bypassBoundary:true,fetchImpl:async(_,req)=>{
        sent=JSON.parse(JSON.parse(req.body).messages[1].content).sentences.flat().map(p=>p.text);
        return response({screens:["只需要学会","哪些子组件的组合","对应哪些数字"].map((text,i)=>({from:"u"+i,text}))});
      }});
      assert.deepEqual(sent,["just requires learning","which combination of subcomponents","corresponds to which digits"]);
      assert.equal(result.units[0].endMs,825);assert.equal(result.units[1].startMs,825);assertCoverage(result,j);
    }],
    ["pair the predicate with its subject ahead of a second coordinated subject", async()=>{
      const parts=["this sensor in the second layer", "is picking up on and the", "display tells you"];
      let j=0;
      const cues=parts.map(content=>{
        const tokens=content.split(" ").map(text=>({text,start:j*280,end:++j*280,nativeTiming:false}));
        return {content,start:tokens[0].start,end:tokens.at(-1).end,tokens,sourceFingerprint:"snapshot"};
      });
      let pieces, hint;
      const result=await Core.translateContextBlock({...options,cues,bypassBoundary:true,fetchImpl:async(_,req)=>{
        const [sys,user]=JSON.parse(req.body).messages;
        pieces=JSON.parse(user.content).sentences.flat().map(p=>p.text);hint=sys.content;
        const merged=pieces[1]==="is picking up on";
        return response({screens:merged?[{from:"u0",to:"u1",text:"被第二层这个传感器检测到"},{from:"u2",text:"而显示屏会告诉你"}]:
          [{from:"u0",text:"第二层的这个传感器"},{from:"u1",to:"u2",text:"检测到，而显示屏会告诉你"}]});
      }});
      assert.deepEqual(pieces,[parts[0],"is picking up on","and the display tells you"]);
      assert.match(hint,/u0-u1\|u2/);assert.equal(result.units[1].startMs,2800);assertCoverage(result,j);
    }],
    ["keep an embedded question and its noun phrase together on an interpolated cut", async()=>{
      const samples = [
        [["So the weights tell you what pixel", "pattern this neuron in the second layer"], ["So the weights tell you what pixel pattern", "this neuron in the second layer"]],
        [["all 784 pixel neurons from", "the first layer and each one of"], ["all 784 pixel neurons from the first layer", "and each one of"]],
        [["all 120 participants from", "the first session and each of them"], ["all 120 participants from the first session", "and each of them"]],
        [["But if I told you hey sit down and write for me", "a program that takes in a grid of"], ["But if I told you hey sit down", "and write for me a program that takes in a grid of"]],
        [["But if I told you hey sit down and write", "for me a program that takes in a grid of"], ["But if I told you hey sit down", "and write for me a program that takes in a grid of"]],
        [["Please sit here and draw for us", "a map that covers the entire valley"], ["Please sit here", "and draw for us a map that covers the entire valley"]],
        [["tells you how high the weighted", "sum needs to be before the neuron"], ["tells you how high the weighted sum", "needs to be before the neuron"]],
        [["The particular light-sensitive cells in your", "eye that are firing when you"], ["The particular light-sensitive cells in your eye", "that are firing when you"]],
        [["even though the specific values of each", "pixel is very different from one"], ["even though the specific values of each pixel", "is very different from one"]],
        [["that are firing when you", "see this 3 are very different from the"], ["that are firing when you see this 3", "are very different from the"]],
        [["are very different from the", "ones firing when you see this 3"], ["are very different from the ones", "firing when you see this 3"]],
        [["more into what this particular", "network we're seeing is really doing"], ["more into what this particular network", "we're seeing is really doing"]],
        [["and the bias tells you how high the weighted", "sum needs to be"], ["and the bias tells you", "how high the weighted sum needs to be"]],
        [["The survey asks how large the annual", "budget should be"], ["The survey asks", "how large the annual budget should be"]],
        [["learning which combination", "of subcomponents corresponds to which digits"], ["learning which combination of subcomponents", "corresponds to which digits"]],
        [["decide which set", "of instructions applies to the new design"], ["decide which set of instructions", "applies to the new design"]],
        [["that it could take on the challenge", "of recognizing digits"], ["that it could take on", "the challenge of recognizing digits"]],
      ];
      for (const [lines, expected] of samples) for (const kind of ["estimated", "pause", "native"]) {
        let j=0, sent;
        const cues=lines.map((content,i)=>{
          const gap=kind==="pause"?i*1000:0;
          const tokens=content.split(" ").map(text=>({text,start:j*300+gap,end:++j*300+gap,nativeTiming:kind==="native",sourceCueEnd:false}));
          return {content,start:tokens[0].start,end:tokens.at(-1).end,tokens,sourceFingerprint:"snapshot"};
        });
        const result=await Core.translateContextBlock({...options,cues,bypassBoundary:true,fetchImpl:async(_,req)=>{
          sent=JSON.parse(JSON.parse(req.body).messages[1].content).sentences.flat().map(p=>p.text);
          return response({screens:[{from:"u0",text:"需要确认的问题"},{from:"u1",text:"这里是接下来的内容"}]});
        }});
        assert.deepEqual(sent,kind==="estimated"?expected:lines,kind+": "+lines[0]);
        assert.equal(result.units[1].startMs,kind==="estimated"?expected[0].split(" ").length*300:cues[1].start);
        assertCoverage(result,j);
      }
    }],
    ["an unpunctuated snapshot must not end a request mid-preposition if a real sentence ended nearby", async()=>{
      const rows=['We compare','the numbers','in two groups','Here is the average','of the readings in','the second group','for this month'];
      const cues=rows.map((content,i)=>({start:i*2000,end:i*2000+2000,content,sourceFingerprint:'snapshot',
        tokens:content.split(' ').map((text,j,a)=>({text,sentenceEnd:i===2 && j===a.length-1}))}));
      const split=opts=>Core.sliceClipsByCue(cues,30000,{maxCuesPerClip:5,...opts});
      const chunks=split({});assert.equal(chunks[0].endMs,6000);assert.equal(chunks[1].startMs,6000);
      assert.deepEqual(chunks.flatMap(c=>c.cues),cues);assert.equal(chunks[1].cues[0].content,rows[3]);
      assert.equal(split({preferSentenceEnd:false})[0].endMs,10000);
      assert.equal(split({keepSemanticGroups:true})[0].endMs,10000);
      cues[4].tokens.at(-1).sentenceEnd=true;assert.equal(split({})[0].endMs,10000);
      cues[4].tokens.at(-1).sentenceEnd=false;cues[2].tokens.at(-1).sentenceEnd=false;
      cues[0].tokens.at(-1).sentenceEnd=true;assert.equal(split({})[0].endMs,10000);
    }],
    ["landing preserves the two endpoints and does not leave a sub-second predicate stub", async()=>{
      for(const [head,dest,tail] of [
        ['That way going from the third layer','to the last one just requires','learning which combination of subcomponents'],
        ['Moving from the first stage','to the next stage only needs','knowing what set of conditions will apply'],
      ]) for (const mode of ['estimated','native','pause']) {
        let j=0, lines;
        const cues=[head,dest,tail].map((content,i)=>{
          const gap=mode==='pause'&&i>0?850:0;
          const tokens=content.split(' ').map(text=>({text,start:j*275+gap,end:++j*275+gap,nativeTiming:mode==='native',sourceCueEnd:false}));
          tokens.at(-1).sourceCueEnd=i>0;
          return {content,start:tokens[0].start,end:tokens.at(-1).end,tokens,sourceFingerprint:'snapshot'};
        });
        const result=await Core.translateContextBlock({...options,cues,bypassBoundary:true,fetchImpl:async(_,req)=>{
          lines=JSON.parse(JSON.parse(req.body).messages[1].content).sentences.flat().map(p=>p.text);
          return response({screens:lines.map((_,i)=>({from:'u'+i,text:['从一处到另一处','只需要知道','哪些条件适用'][i]}))});
        }});
        const expected=[head+' '+dest.split(' ').slice(0,4).join(' '),dest.split(' ').slice(4).join(' ')+' '+tail.split(' ')[0],tail.slice(tail.indexOf(' ')+1)];
        assert.deepEqual(lines,mode==='estimated'?expected:[head,dest,tail],mode);
        assert.deepEqual(result.units.map(q=>q.startMs),mode==='estimated'?[0,cues[1].tokens[4].start,cues[2].tokens[1].start]:cues.map(c=>c.start));
        assertCoverage(result,j);
      }
    }],
    ["landing on a snapshot display row does not strand a subject before its predicate", async()=>{
      for (const gap of [0,1000]) {
        let j = 0, lines;
        const cues = ["Unless you've been living under a rock I", "think I hardly need to motivate"].map((content,i)=>{
          const tokens = content.split(' ').map(text=>({text,start:j*240+i*gap,end:++j*240+i*gap,nativeTiming:false,sourceCueEnd:false}));
          return {content,start:tokens[0].start,end:tokens.at(-1).end,tokens,sourceFingerprint:"snapshot"};
        });
        const result=await Core.translateContextBlock({...options,cues,bypassBoundary:true,fetchImpl:async(_,req)=>{
          lines=JSON.parse(JSON.parse(req.body).messages[1].content).sentences.flat();
          return response({screens:lines.map((p,i)=>({from:p.id,text:["除非你一直与世隔绝","我想我不必多解释"][i]}))});
        }});
        assert.deepEqual(lines.map(p=>p.text),gap ? cues.map(c=>c.content) :
          ["Unless you've been living under a rock", "I think I hardly need to motivate"]);
        assert.equal(result.units[1].startMs, gap ? cues[1].start : cues[0].tokens.at(-1).start);
        assertCoverage(result,j);
      }
    }],
    ["keep a brief predicate with its own cue when the planner splits off its last two words", async()=>{
      const source=["That way going from the third layer","to the last one just requires","learning which combination of subcomponents"];
      let j=0;
      const cues=source.map(content=>{
        const tokens=content.split(' ').map(text=>({text,start:j*275,end:++j*275,nativeTiming:false}));
        tokens.at(-1).sourceCueEnd=true;
        return {content,start:tokens[0].start,end:tokens.at(-1).end,tokens};
      });
      let lines;
      const result=await Core.translateContextBlock({...options,cues,fetchImpl:async(_,req)=>{
        const p=JSON.parse(JSON.parse(req.body).messages[1].content);
        if(p.tokens)return response({semanticCutsAfter:["g10","g12"]});
        if(p.groups)return response({semanticCutsAfter:[]});
        lines=p.sentences.flat();return response({screens:lines.map((l,i)=>({from:l.id,text:"第"+i+"段内容"}))});
      }});
      assert.deepEqual(lines.map(p=>p.text),source);
      assertCoverage(result,j);
    }],
    ["alternate planning cuts inside coordinated complements still expose the paired head", async()=>{
      const source=["Unless you've been living under a rock I", "think I hardly need to motivate the relevance", "and importance of machine learning and neural networks"];
      let j=0;
      const cues=source.map((content,i)=>{
        const tokens=content.split(' ').map((text,index)=>({text,start:j*240,end:++j*240,nativeTiming:false,sourceCueEnd:index===7&&i<2}));
        return {content,start:tokens[0].start,end:tokens.at(-1).end,tokens};
      });
      for(const cuts of [["g6","g20"],["g6","g17"],[]]){
        let lines;
        const result=await Core.translateContextBlock({...options,cues,fetchImpl:async(_,req)=>{
          const payload=JSON.parse(JSON.parse(req.body).messages[1].content);
          if(payload.tokens)return response({semanticCutsAfter:cuts});
          if(payload.groups)return response({semanticCutsAfter:[]});
          lines=payload.sentences.flat();
          return response({screens:lines.map((p,i)=>({from:p.id,text:"第"+i+"段内容"}))});
        }});
        assert.deepEqual(lines.map(p=>p.text),["Unless you've been living under a rock","I think I hardly need to motivate","the relevance and importance","of machine learning and neural networks"]);
        assertCoverage(result,j);
      }
    }],
    ["a synthetic cue edge must not leave a single final noun on its own after width splitting", async()=>{
      const words = "recognizing other images as their own distinct ideas".split(" ");
      const tokens=words.map((text,i)=>({text,start:45460+i*340,end:i===7?48340:45800+i*340,
        nativeTiming:false,sourceCueEnd:i===6||i===7,sentenceEnd:i===7}));
      for (const bypassBoundary of [true,false]) {
        let pieces;
        const cues=[tokens.slice(0,7),tokens.slice(7)].map(ts=>({start:ts[0].start,end:ts.at(-1).end,tokens:ts,content:ts.map(t=>t.text).join(" ")}));
        const result=await Core.translateContextBlock({...options,cues,bypassBoundary,fetchImpl:async(_,req)=>{
          const payload=JSON.parse(JSON.parse(req.body).messages[1].content);
          if (!payload.sentences) return response({semanticCutsAfter:[]});
          pieces=payload.sentences.flat();return response({screens:pieces.map((p,i)=>({from:p.id,text:["识别其他图像","把它们视为独立的概念"][i]}))});
        }});
        assert.deepEqual(pieces.map(p=>p.text),["recognizing other images","as their own distinct ideas."]);
        assert.deepEqual(result.units.map(u=>u.startMs),[45460,46480]);
        assertCoverage(result,words.length);
      }
    }],
    ["a timed conjunction squeezed by both line limits borrows its left noun, never across silence",async()=>{
      const words = "think I hardly need to motivate the relevance and importance of machine learning and neural networks".split(" ");
      const clocks = [69009,69240,69471,69702,69933,70164,70395,70626,70857,71109,71361,71614,71866,72118,72370,72622,72875];
      for (const [cuts,pause] of [[["g9"],0], [["g5","g9"],0], [["g9"],1000]]) {
        const tokens=words.map((text,i)=>({text,start:clocks[i]+(i>=8?pause:0),end:clocks[i+1]+(i>=8?pause:0),nativeTiming:false,sourceCueEnd:i===7}));
        const cues=[tokens.slice(0,8),tokens.slice(8)].map(ts=>({start:ts[0].start,end:ts.at(-1).end,tokens:ts,content:ts.map(t=>t.text).join(" ")}));
        let pieces;
        const result=await Core.translateContextBlock({...options,cues,fetchImpl:async(_,req)=>{
          const payload=JSON.parse(JSON.parse(req.body).messages[1].content);
          if (payload.tokens) return response({semanticCutsAfter:cuts});
          pieces=payload.sentences.flat();return response({screens:pieces.map((p,i)=>({from:p.id,text:"第"+i+"段内容"}))});
        }});
        assert.equal(pieces.map(p=>p.text).join(" "),words.join(" "));
        assert.ok(pieces.every(p=>Core.semanticDisplayWidth(p.text)<=Core.SOURCE_DISPLAY_MAX_WIDTH));
        assert.deepEqual(pieces.map(p=>p.text),pause ? ["think I hardly need to motivate the relevance","and importance","of machine learning and neural networks"] : ["think I hardly need to motivate","the relevance and importance","of machine learning and neural networks"]);
        assert.equal(result.units[1].startMs,pause ? clocks[8]+pause : clocks[6]);
        assertCoverage(result,words.length);
      }
    }],
    ["landing path offers legal breaks for oversized timed cues without an extra planning call",async()=>{
      const text="Every other neuron in this layer is going to be connected to all the inputs from the previous layer";
      const tokens=text.split(" ").map((word,i)=>({text:word,start:i*300,end:i*300+300,nativeTiming:false}));
      let request, calls=0;
      const result=await Core.translateContextBlock({...options,bypassBoundary:true,cues:[{content:text,start:0,end:tokens.at(-1).end,tokens}],
        fetchImpl:async(_,req)=>{
          calls++;request=JSON.parse(JSON.parse(req.body).messages[1].content);
          return response({screens:request.sentences.flat().map((p,i)=>({from:p.id,text:"第"+i+"段测试译文"}))});
        }});
      assert.equal(calls,1);assert.equal(request.sentences.length,1);
      const ps=request.sentences.flat();assert.ok(ps.length>=2); assert.equal(ps.map(p=>p.text).join(" "),text);
      assert.ok(ps.every(p=>Core.semanticDisplayWidth(p.text)<=Core.SOURCE_DISPLAY_MAX_WIDTH));
      assertCoverage(result,tokens.length);
    }],
    ["the planner fallback keeps a predicate with its object and balances synthetic word clocks", async () => {
      const text = "and outputs a single number between 0 and 10 telling you what it thinks the digit is";
      const words = text.split(" ");
      const tokens = words.map((word, i) => ({text:word, start:i*300, end:i*300+300}));
      const reqs = [];
      const result = await Core.translateContextBlock({ ...options, cues:[{content:text,start:0,end:words.length*300,tokens}],
        fetchImpl:async (_, req) => {
          const payload=JSON.parse(JSON.parse(req.body).messages[1].content);
          if (!payload.sentences) return response({semanticCutsAfter:[]});
          reqs.push(payload.sentences.flat().map(p=>p.text));
          return response({screens:[{from:"u0",text:"并输出一个0到10之间的数字"},{from:"u1",text:"表示它认为这是哪个数字"}]});
        }});
      assert.deepEqual(reqs, [["and outputs a single number between 0 and 10", "telling you what it thinks the digit is"]]);
      assert.equal(result.units[1].startMs,tokens[words.indexOf("telling")].start);
      assertCoverage(result, words.length);
    }],
    ["long two-cue sentence must advance on the recorded source clock even in lenient mode", async () => {
      const cues = retainedFirstSentence();
      let calls = 0;
      const result = await Core.translateContextBlock({ ...options, cues, lenient: true, bypassBoundary: true,
        fetchImpl: async () => response({ screens: ++calls === 1 ? [{from:"u0",to:"u1",text:"整句话提前出现"}] :
          [{from:"u0",text:"这是液滴"},{from:"u1",text:"在正常大气中撞击硬表面的样子"}] }) });
      assert.equal(calls, 2);
      assert.equal(result.units.length, 2);
      assert.equal(result.units[1].startMs, cues[1].tokens[0].start);
      assert.deepEqual(Core.materializeReadableSemanticUnits(result.segments, cues, { requireIntegrity:true }), result.units);
    }],
    ["short sentence budgets use the full spoken span across optional pieces", async () => {
      const pieces = [
        { content: "I", start: 20480, end: 20560 }, { content: "don't know.", start: 20560, end: 20960 },
        { content: "Doesn't matter.", start: 20960, end: 21439 }, { content: "Now for the next topic.", start: 21439, end: 26640 },
      ];
      let sent, system;
      const result = await Core.translateSentenceScreens({ ...options, pieces, systemPrompt: "专用风格", fetchImpl: async (_, req) => {
        const body = JSON.parse(req.body); system = body.messages[0].content; sent = JSON.parse(body.messages[1].content);
        return response({ screens: [{ from: "u0", to: "u1", text: "我不知道" }, { from: "u2", to: "u2", text: "无所谓" },
          { from: "u3", to: "u3", text: "现在来说下个话题" }] });
      } });
      assert.deepEqual(sent.shortCharHints, { u0: 4, u2: 4 });
      assert.match(system, /不确定.{0,15}不理解/, "shortening should preserve the difference between uncertainty and misunderstanding");
      assert.ok(system.startsWith("专用风格") && system.includes("shortCharHints") && !system.includes("日译中"));
      assert.deepEqual(result.map(s => [s.from, s.to]), [[0, 1], [2, 2], [3, 3]]);
    }],
    ["both paths split at real silence even when the planner and translator join across it", async () => {
      for (const bypassBoundary of [true, false]) {
        const cues = [{ content: "blue", start: 0, end: 1350 }, { content: "green", start: 2100, end: 3750 }];
        const sent = [];
        const result = await Core.translateContextBlock({ ...options, cues, bypassBoundary, fetchImpl: async (_, req) => {
          const payload = JSON.parse(JSON.parse(req.body).messages[1].content);
          if (payload.tokens) return response({ semanticCutsAfter: [] });
          sent.push(payload.sentences.map(row => row.map(p => p.text)));
          if (sent.length === 1) return response({ screens: [{ from: "u0", to: payload.sentences.flat().at(-1).id, text: "蓝色和绿色" }] });
          return response({ screens: [{ from: "u0", to: "u0", text: "蓝色" }, { from: "u1", to: "u1", text: "绿色" }] });
        } });
        assert.deepEqual(result.units.map(u => [u.startMs, u.endMs]), [[0, 1350], [2100, 3750]]);
        assert.deepEqual(sent, [[["blue"], ["green"]], [["blue"], ["green"]]]);
        assert.deepEqual(Core.materializeReadableSemanticUnits(result.segments, cues, { requireIntegrity: true }), result.units);
      }
    }],
    ["pause within a snapshot cue cannot be swallowed during readability merging", async () => {
      const cues = [{ content: "blue green", start: 0, end: 2700, tokens: [
        { text: "blue", start: 0, end: 180 }, { text: "green", start: 930, end: 2700 },
      ] }];
      const result = await Core.translateContextBlock({ ...options, cues, bypassBoundary: true, fetchImpl: async (_, req) => {
        const p = JSON.parse(JSON.parse(req.body).messages[1].content);
        return response({ screens: p.sentences.flat().map((piece, i) => ({ from: piece.id, to: piece.id, text: i ? "绿色" : "蓝色的部分" })) });
      } });
      assert.deepEqual(result.units.map(u => [u.startMs, u.endMs]), [[0, 180], [930, 2700]]);
      assert.deepEqual(Core.materializeReadableSemanticUnits(result.segments, cues, { requireIntegrity: true }), result.units);
    }],
    ["a sub-threshold gap permits a coherent screen and a quantity has no optional cut", async () => {
      const cues = [{ content: "height", start: 0, end: 1150 }, { content: "above sea level", start: 1899, end: 3010 }];
      let sent;
      const result = await Core.translateContextBlock({ ...options, cues, bypassBoundary: true, fetchImpl: async (_, req) => {
        sent = JSON.parse(JSON.parse(req.body).messages[1].content);
        return response({ screens: [{ from: "u0", to: "u1", text: "海拔高度" }] });
      } });
      assert.equal(result.units.length, 1); assert.equal(sent.sentences.length, 1);
      const tokens = [{ text: "0.1", start: 0, end: 600, sourceCueEnd: true }, { text: "mm", start: 600, end: 1400 }];
      await Core.translateContextBlock({ ...options, cues: [{ start: 0, end: 1400, content: "0.1 mm", tokens }], bypassBoundary: true,
        fetchImpl: async (_, req) => {
          sent = JSON.parse(JSON.parse(req.body).messages[1].content);
          return response({ screens: [{ from: "u0", to: "u0", text: "0.1毫米" }] });
        } });
      assert.deepEqual(sent.sentences.flat().map(p => p.text), ["0.1 mm"]);
    }],
    ["retained cue-timed list can be grouped with its predicate after browser resegmentation", async () => {
      const raw = require("./fixtures/youtube-p1w-ja-decimal-head.json");
      const source = Core.cleanupCues(Core.parseJson3(raw));
      const timeline = Core.buildCanonicalTokenTimeline(source);
      const fallback = Core.resegmentCues(source, { tailTrimMs: Core.DEFAULT_CONFIG.tailTrimMs,
        maxWords: Core.DISPLAY_UNIT_MAX_WORDS, maxVisualWidth: Core.SOURCE_DISPLAY_MAX_WIDTH,
        continuationMaxWords: Core.SOURCE_UNIT_MAX_WORDS, rollingSource: true });
      const cues = Core.cuesFromTimelineSnapshot(Core.createTimelineSnapshot({ timeline, units: Core.buildCueTokenSpanUnits(timeline, fallback) }));
      let payload, instructions, calls = 0;
      const result = await Core.translateContextBlock({ ...options, cues, bypassBoundary: true, fetchImpl: async (_, req) => {
        calls++;
        instructions = JSON.parse(req.body).messages[0].content;
        payload = JSON.parse(JSON.parse(req.body).messages[1].content);
        const pieces = payload.sentences.flat();
        const first = pieces.findIndex(p => p.text === "塗装");
        const last = pieces.findIndex(p => p.text === "どれをとっても超一流");
        const screens = [];
        for (let i = 0; i < pieces.length; i++) {
          const list = first >= 0 && i === first && last > first;
          screens.push({ from: pieces[i].id, to: pieces[list ? last : i].id, text: list ? "车漆、发动机、装饰，样样顶尖" : /0\.1\s*mm/.test(pieces[i].text) ? "偏差0.1毫米" : "第" + i + "段内容" });
          if (list) i = last;
        }
        return response({ screens });
      } });
      assert.equal(payload.sentences.length, 1);
      assert.equal(calls, 1);
      const list = result.units.find(u => u.originalText === "塗装エンジン装飾どれをとっても超一流");
      assert.ok(list, "the source list and predicate must be addressable without neighbouring topics");
      assert.match(instructions, /共同结论.{0,15}同屏/);
      assert.match(instructions, /各自.{0,20}分屏/, "independent statements must take precedence over the width-based merge preference");
      assert.deepEqual([list.startMs, list.endMs, list.tokenStart, list.tokenEnd], [8438, 12725, 62, 80]);
      assertCoverage(result, timeline.tokens.length);
      assert.deepEqual(Core.materializeReadableSemanticUnits(result.segments, cues, { requireIntegrity: true }), result.units);
    }],
    ["retained full first-clip pipeline advertises one true sentence with two unchanged pieces", async () => {
      const cues = retainedFirstSentence();
      let calls = 0, payload;
      const result = await Core.translateContextBlock({ ...options, cues, bypassBoundary: true, fetchImpl: async (_url, req) => {
        calls++; payload = JSON.parse(JSON.parse(req.body).messages[1].content);
        assert.equal(payload.maxTo.u0, "u0");
        return response({ screens: [{ from: "u0", text: "看看一滴液体" }, { from: "u1", text: "在正常大气中撞击硬表面的样子" }] });
      } });
      assert.equal(calls, 1);
      assert.deepEqual(payload.sentences.flat(), [
        { id: "u0", text: "This is what it looks like for a drop of" },
        { id: "u1", text: "liquid to hit a hard surface in our normal atmosphere." },
      ]);
      assert.equal(payload.sentences.length, 1, "cue boundary must not invent a sentence");
      assertCoverage(result, 20);
      assert.equal(result.units[0].startMs, 240);
      assert.equal(result.units.at(-1).endMs, 5520);
      assert.ok(result.units.length >= 2 && result.units[1].startMs > 240);
      assert.equal(result.units.map(u => u.originalText).join(" "), "This is what it looks like for a drop of liquid to hit a hard surface in our normal atmosphere");
    }],
    ["a real sentence end inside one semantic group creates two groups and parser still rejects crossing", async () => {
      let payload, calls = 0;
      await Core.translateSentenceScreens({ ...options, pieces: [
        { content: "First.", start: 0, end: 2000, tokenStart: 0, tokenEnd: 1, semanticGroupId: "same" },
        { content: "Next.", start: 2000, end: 4000, tokenStart: 1, tokenEnd: 2, semanticGroupId: "same" },
      ], fetchImpl: async (_url, req) => { calls++; payload = JSON.parse(JSON.parse(req.body).messages[1].content);
          return response({ screens: [{ from: "u0", to: "u0", text: "第一件事" }, { from: "u1", to: "u1", text: "接下来" }] }); } });
      assert.equal(calls, 1);
      assert.deepEqual(payload.sentences, [[{ id: "u0", text: "First." }], [{ id: "u1", text: "Next." }]]);
      const pieces = [
        { alias: "u0", sourceText: "First.", tokenStart: 0, tokenEnd: 1, startMs: 0, endMs: 2000 },
        { alias: "u1", sourceText: "Next.", tokenStart: 1, tokenEnd: 2, startMs: 2000, endMs: 4000 },
      ];
      assert.throws(() => Core.parseScreenCoverageResponse(JSON.stringify({ screens: [{ from: "u0", to: "u1", text: "第一件事接下来" }] }), pieces,
        { lenient: false, strictSoft: true, maxVisualWidth: 48 }), /crosses sentence boundary/);
    }],
    ["regular semantic planning cuts are optional pieces not invented sentences", async () => {
      let planning = 0, translated = 0, payload;
      const result = await Core.translateContextBlock({ ...options, cues: retainedFirstSentence(), fetchImpl: async (_url, req) => {
        const p = JSON.parse(JSON.parse(req.body).messages[1].content);
        if (p.tokens) { planning++; assert.ok(planningCutIds(p).includes("g9")); return response({ semanticCutsAfter: ["g9"] }); }
        translated++; payload = p;
        assert.equal(p.maxTo.u0, "u0");
        return response({ screens: [{ from: "u0", text: "看看一滴液体" }, {from:"u1",text:"撞上硬表面"}, {from:"u2",text:"在正常大气中"}] });
      } });
      assert.equal(planning, 1); assert.equal(translated, 1);
      assert.equal(payload.sentences.length, 1, "synthetic model clause cut must not become a hard source sentence");
      assert.deepEqual(payload.sentences.flat().map(p => p.id), ["u0", "u1", "u2"]);
      assert.equal(payload.sentences.flat().map(p => p.text).join(" "), "This is what it looks like for a drop of liquid to hit a hard surface in our normal atmosphere.");
      assertCoverage(result, 20);
      assert.equal(result.units[0].startMs, 240);
      assert.equal(result.units.at(-1).endMs, 5520);
      assert.ok(result.units.length >= 2 && result.units[1].startMs > 240);
    }],
    ["unpunctuated block stays one context group but can return multiple width-bounded screens", async () => {
      let calls = 0, payload;
      const result = await Core.translateContextBlock({ ...options, maxVisualWidth: 16, bypassBoundary: true,
        cues: [{ content: "first part", start: 0, end: 2000 }, { content: "next part", start: 2000, end: 4000 }],
        fetchImpl: async (_url, req) => { calls++; payload = JSON.parse(JSON.parse(req.body).messages[1].content);
          return response({ screens: [{ from: "u0", to: "u0", text: "这部分介绍液体" }, { from: "u1", to: "u1", text: "接着观察其变化" }] }); } });
      assert.equal(calls, 1); assert.equal(payload.sentences.length, 1); assert.equal(payload.maxChars, 8);
      assert.equal(result.units.length, 2, "grouping is not forced single-screen output");
      assert.ok(result.units.every(u => Core.semanticDisplayWidth(u.translation) <= 16));
      assert.deepEqual(result.units.map(u => [u.startMs, u.endMs]), [[0, 2000], [2000, 4000]]);
      assertCoverage(result, 4);
    }],
    ["cancellation propagates without a grouping retry", async () => {
      const controller = new AbortController(); let calls = 0;
      await assert.rejects(Core.translateContextBlock({ ...options, cues: retainedFirstSentence(), bypassBoundary: true, signal: controller.signal,
        fetchImpl: async () => { calls++; controller.abort(); return response({ screens: [] }); } }), /aborted/);
      assert.equal(calls, 1);
    }],
    ["new grouping contract invalidates otherwise identical old translated cache keys", () => {
      const identity = { videoId: "fixture", trackCode: "en", apiModel: "fixture", sourceText: "same source", targetLang: "zh-Hans" };
      assert.notEqual(Core.makeCacheKey(identity), Core.makeCacheKey({ ...identity, contractVersion: "block-v25" }));
      assert.notEqual(Core.makeCacheKey(identity), Core.makeCacheKey({ ...identity, contractVersion: "block-v30" }), "v30 translations must not mask changed segmentation or context");
      assert.notEqual(Core.makeCacheKey(identity), Core.makeCacheKey({ ...identity, contractVersion: "block-v31" }), "pre-release translations must not mask the snapshot fix");
      assert.notEqual(Core.makeCacheKey(identity), Core.makeCacheKey({ ...identity, contractVersion: "block-v32" }));
      assert.notEqual(Core.makeCacheKey(identity), Core.makeCacheKey({ ...identity, contractVersion: "block-v33" }));
      assert.notEqual(Core.makeCacheKey(identity), Core.makeCacheKey({ ...identity, contractVersion: "block-v34" }));
      assert.notEqual(Core.makeCacheKey(identity), Core.makeCacheKey({ ...identity, contractVersion: "block-v35" }));
      assert.notEqual(Core.makeCacheKey(identity), Core.makeCacheKey({ ...identity, contractVersion: "block-v36" }));
      assert.notEqual(Core.makeCacheKey(identity), Core.makeCacheKey({ ...identity, contractVersion: "block-v37" }));
      assert.notEqual(Core.makeCacheKey(identity), Core.makeCacheKey({ ...identity, contractVersion: "block-v38" }));
      assert.notEqual(Core.makeCacheKey(identity), Core.makeCacheKey({ ...identity, contractVersion: "block-v39" }));
      assert.notEqual(Core.makeCacheKey(identity), Core.makeCacheKey({ ...identity, contractVersion: "block-v40" }));
      assert.notEqual(Core.makeCacheKey(identity), Core.makeCacheKey({ ...identity, contractVersion: "block-v41" }));
      assert.notEqual(Core.makeCacheKey(identity), Core.makeCacheKey({ ...identity, contractVersion: "block-v42" }));
      assert.notEqual(Core.makeCacheKey(identity), Core.makeCacheKey({ ...identity, contractVersion: "block-v43" }));
      assert.notEqual(Core.makeCacheKey(identity), Core.makeCacheKey({ ...identity, contractVersion: "block-v44" }));
      assert.notEqual(Core.makeCacheKey(identity), Core.makeCacheKey({ ...identity, contractVersion: "block-v45" }));
      assert.notEqual(Core.makeCacheKey(identity), Core.makeCacheKey({ ...identity, contractVersion: "block-v46" }));
      assert.equal(Core.BLOCK_CONTRACT_VERSION, "block-v47");
      assert.notEqual(Core.makeCacheKey(identity), Core.makeCacheKey({ ...identity, contractVersion: "block-v28" }), "v28 fragments must not bypass the new checks");
      assert.notEqual(Core.makeCacheKey(identity), Core.makeCacheKey({ ...identity, contractVersion: "block-v22" }));
      assert.equal(Core.makeCacheKey(identity), Core.makeCacheKey({ ...identity, contractVersion: "block-v47" }));
    }],
    ["unknown coverage IDs remain rejected", () => {
      assert.throws(() => Core.parseScreenCoverageResponse(JSON.stringify({ screens: [{ from: "u0", to: "missing", text: "完整译文" }] }),
        [{ alias: "u0", sourceText: "source", tokenStart: 0, tokenEnd: 1 }], {}), /unknown piece/);
    }],
  ];
  const failures = [];
  for (const [name, run] of cases) {
    try { await run(); console.log("PASS sentence grouping: " + name); }
    catch (error) { failures.push(name); console.error("FAIL sentence grouping: " + name + "\n" + error.stack); }
  }
  assert.equal(failures.length, 0, "sentence grouping regressions: " + failures.join("; "));
  console.log("PASS sentence grouping: " + cases.length + "/" + cases.length);
  return cases.length;
}
module.exports = verify;
if (require.main === module) verify().catch(error => { console.error(error); process.exitCode = 1; });
