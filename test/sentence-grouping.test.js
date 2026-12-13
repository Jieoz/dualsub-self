"use strict";
const assert = require("node:assert/strict");
const Core = require(process.env.DUALSUB_GROUPING_CORE || "../core.js");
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
    ["retained full first-clip pipeline advertises one true sentence with two unchanged pieces", async () => {
      const cues = retainedFirstSentence();
      let calls = 0, payload;
      const result = await Core.translateContextBlock({ ...options, cues, bypassBoundary: true, fetchImpl: async (_url, req) => {
        calls++; payload = JSON.parse(JSON.parse(req.body).messages[1].content);
        return response({ screens: [{ from: "u0", to: "u1", text: "这是一滴液体在正常大气中撞击硬表面的样子" }] });
      } });
      assert.equal(calls, 1);
      assert.deepEqual(payload.sentences.flat(), [
        { id: "u0", text: "This is what it looks like for a drop of" },
        { id: "u1", text: "liquid to hit a hard surface in our normal atmosphere." },
      ]);
      assert.equal(payload.sentences.length, 1, "cue boundary must not invent a sentence");
      assertCoverage(result, 20);
      assert.deepEqual(result.units.map(u => [u.startMs, u.endMs]), [[240, 5520]]);
      assert.equal(result.units[0].originalText, "This is what it looks like for a drop of liquid to hit a hard surface in our normal atmosphere");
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
        if (p.tokens) { planning++; assert.ok(p.groups.includes("g9")); return response({ semanticCutsAfter: ["g9"] }); }
        translated++; payload = p;
        return response({ screens: [{ from: "u0", to: p.sentences.flat().at(-1).id, text: "这是一滴液体在正常大气中撞击硬表面的样子" }] });
      } });
      assert.equal(planning, 1); assert.equal(translated, 1);
      assert.equal(payload.sentences.length, 1, "synthetic model clause cut must not become a hard source sentence");
      assert.deepEqual(payload.sentences.flat().map(p => p.id), ["u0", "u1", "u2"]);
      assert.equal(payload.sentences.flat().map(p => p.text).join(" "), "This is what it looks like for a drop of liquid to hit a hard surface in our normal atmosphere.");
      assertCoverage(result, 20);
      assert.deepEqual(result.units.map(u => [u.startMs, u.endMs]), [[240, 5520]]);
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
      assert.equal(Core.BLOCK_CONTRACT_VERSION, "block-v23");
      assert.notEqual(Core.makeCacheKey(identity), Core.makeCacheKey({ ...identity, contractVersion: "block-v22" }));
      assert.equal(Core.makeCacheKey(identity), Core.makeCacheKey({ ...identity, contractVersion: "block-v23" }));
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
