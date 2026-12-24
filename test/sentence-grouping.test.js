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
      assert.equal(Core.BLOCK_CONTRACT_VERSION, "block-v30");
      assert.notEqual(Core.makeCacheKey(identity), Core.makeCacheKey({ ...identity, contractVersion: "block-v28" }), "v28 fragments must not bypass the new checks");
      assert.notEqual(Core.makeCacheKey(identity), Core.makeCacheKey({ ...identity, contractVersion: "block-v22" }));
      assert.equal(Core.makeCacheKey(identity), Core.makeCacheKey({ ...identity, contractVersion: "block-v30" }));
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
