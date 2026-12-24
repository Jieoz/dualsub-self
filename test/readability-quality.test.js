"use strict";
const assert = require("node:assert/strict");
const Core = require(process.env.DUALSUB_TEST_CORE || "../core.js");
const { planningCutIds } = require("./planning-wire.js");

async function verify() {
  const cases = [
    ["direct screens retain their complete source span", () => {
      const pieces = [
        { content: "This is", start: 240, end: 1000, tokenStart: 0, tokenEnd: 2 },
        { content: "a drop.", start: 1000, end: 2000, tokenStart: 2, tokenEnd: 4 },
      ];
      const units = Core.finalizeSentenceScreens([{ from: 0, to: 1, text: "这是一滴" }], pieces);
      assert.equal(units[0].originalText, "This is a drop.");
      assert.equal(units[0].tokenStart, 0);
      assert.equal(units[0].tokenEnd, 4);
      assert.equal(units[0].srcStart, 1);
      assert.equal(units[0].srcEnd, 2);
      assert.equal(units[0].sentenceEnd, true);
      assert.equal(units[0].startMs, 240);
      assert.equal(units[0].endMs, 2000);
    }],
    ["direct screens preserve stripped native sentence boundaries", () => {
      const pieces = [
        { content: "I don't know", start: 0, end: 480, tokens: [{ text: "know", sentenceEnd: true }] },
        { content: "Doesn't matter", start: 480, end: 959, tokens: [{ text: "matter", sentenceEnd: true }] },
      ];
      const units = Core.finalizeSentenceScreens([
        { from: 0, to: 0, text: "我也不知道" }, { from: 1, to: 1, text: "无所谓" },
      ], pieces);
      assert.equal(units.length, 2, "a source sentence end is a hard boundary even when merging improves arithmetic");
      assert.deepEqual(units.map(u => [u.startMs, u.endMs]), [[0, 480], [480, 959]]);
    }],
    ["direct screens preserve punctuation and explicit sentence-end metadata", () => {
      for (const marker of [{ content: "Finished." }, { content: "Finished", sentenceEnd: true }]) {
        const units = Core.finalizeSentenceScreens([
          { from: 0, to: 0, text: "这件事情已经做完" }, { from: 1, to: 1, text: "接着做下一件" },
        ], [{ ...marker, start: 0, end: 400 }, { content: "Next.", start: 400, end: 3000 }]);
        assert.equal(units.length, 2);
      }
    }],
    ["eligible readability merges do not invent punctuation in source text", () => {
      const pieces = [
        { content: "塗装", start: 0, end: 100, tokenStart: 0, tokenEnd: 1 },
        { content: "は0.1 mm", start: 100, end: 2000, tokenStart: 1, tokenEnd: 4 },
      ];
      const units = Core.finalizeSentenceScreens([
        { from: 0, to: 0, text: "车漆部分" }, { from: 1, to: 1, text: "厚0.1毫米" },
      ], pieces);
      assert.equal(units.length, 1, "existing arithmetic should still rescue a non-sentence fragment");
      assert.equal(units[0].originalText, "塗装は0.1 mm", "translation punctuation must not leak into exact source text");
      assert.equal(units[0].translation, "车漆部分，厚0.1毫米");
      assert.deepEqual([units[0].startMs, units[0].endMs], [0, 2000]);
      assert.deepEqual([units[0].tokenStart, units[0].tokenEnd], [0, 4]);
    }],
    ["default regular translation and cache preserve exact source during readability merging", async () => {
      const cues = [
        { content: "塗装", start: 0, end: 100 },
        { content: "は0.1 mm", start: 100, end: 2000 },
      ];
      let planning = 0, translation = 0;
      const result = await Core.translateContextBlock({
        cues, apiBaseUrl: "https://fixture.invalid/v1", apiKey: "fixture", apiModel: "fixture", maxVisualWidth: 48,
        fetchImpl: async (_url, request) => {
          const payload = JSON.parse(JSON.parse(request.body).messages[1].content);
          let output;
          if (payload.tokens) {
            planning++;
            // A deterministic local boundary fixture, not a genuine model result.
            assert.ok(planningCutIds(payload).includes("g1"));
            output = { semanticCutsAfter: ["g1"] };
          } else {
            translation++;
            assert.deepEqual(payload.sentences.flat().map(p => p.text), ["塗装", "は0.1 mm"]);
            output = { screens: [
              { from: "u0", to: "u0", text: "车漆部分" },
              { from: "u1", to: "u1", text: "厚0.1毫米" },
            ] };
          }
          return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(output) } }] }) };
        },
      });
      assert.equal(planning, 1, "the default regular production path must run boundary planning");
      assert.equal(translation, 1);
      assert.equal(result.units.length, 1);
      assert.equal(result.units[0].originalText, "塗装は0.1 mm");
      assert.deepEqual([result.units[0].tokenStart, result.units[0].tokenEnd], [0, 5]);
      assert.equal(result.units[0].translation, "车漆部分，厚0.1毫米");
      const cached = Core.materializeReadableSemanticUnits(result.segments, cues, { requireIntegrity: true, maxVisualWidth: 48 });
      assert.deepEqual(cached, result.units);
    }],
    ["readability merges still respect pauses width and sufficient reading time", () => {
      const render = (gap, text, opts) => Core.finalizeSentenceScreens([
        { from: 0, to: 0, text: "这部分的内容" }, { from: 1, to: 1, text },
      ], [{ content: "first", start: 0, end: 100 }, { content: "next", start: 100 + gap, end: 4000 }], opts);
      const paused = render(750, "下一部分");
      assert.equal(paused.length, 2);
      assert.equal(paused[0].endMs, 100);
      assert.equal(paused[1].startMs, 850);
      assert.equal(render(0, "下一部分的内容很长", { maxVisualWidth: 16 }).length, 2);
      const enough = Core.finalizeSentenceScreens([
        { from: 0, to: 0, text: "这是一滴" }, { from: 1, to: 1, text: "液体在硬表面上的样子" },
      ], [{ content: "a drop", start: 240, end: 2080 }, { content: "of liquid", start: 2080, end: 5520 }]);
      assert.equal(enough.length, 2, "the retained first-screen fragment is not unreadable by the existing arithmetic; do not blindly merge it");
    }],
    ["default translation prompt requests natural Japanese-to-Chinese reordering", async () => {
      let instructions, payload;
      await assert.rejects(Core.translateContextBlock({
        cues: [
          { content: "日本車らしい和の落ち着いた", start: 0, end: 800 },
          { content: "高級感", start: 800, end: 1600 },
        ],
        bypassBoundary: true,
        apiBaseUrl: "https://fixture.invalid/v1",
        apiMode: "codex_responses",
        apiKey: "fixture",
        apiModel: "fixture",
        targetLang: "zh-Hans",
        fetchImpl: async (_url, request) => {
          const body = JSON.parse(request.body);
          instructions = body.instructions;
          payload = JSON.parse(body.input[0].content[0].text);
          throw new Error("offline prompt capture");
        },
      }));
      assert.equal(payload.sentences.length, 1, "cue cuts without source sentence punctuation remain optional pieces");
      assert.equal(payload.sentences[0].length, 2);
      assert.ok(instructions.includes("日译中时优先按中文习惯重排词序和修饰关系"));
      assert.ok(instructions.includes("不得因此增删信息"));
    }],
    ["refinement counts legal lexical groups, not individual timeline characters", async () => {
      const raw = require("./fixtures/youtube-p1w-ja-decimal-head.json");
      const cues = Core.cleanupCues(Core.parseJson3(raw));
      const tokens = Core.buildCanonicalTokenTimeline(cues.slice(4, 8)).tokens.map(t => ({ ...t, tokenId: t.id }));
      const groups = Core.semanticPlanningGroups(tokens).groups;
      assert.ok(tokens.length > Core.SEMANTIC_REFINE_MAX_WORDS && groups.length < Core.SEMANTIC_REFINE_MAX_WORDS);
      let calls = [];
      const run = async list => Core.refineOversizedSemanticUnits(list, list.map(() => ""), {
        apiBaseUrl: "https://fixture.invalid/v1", apiModel: "fixture", fetchImpl: async (_, req) => {
          const p = JSON.parse(JSON.parse(req.body).messages[1].content); calls.push(p);
          return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ semanticCutsAfter: [p.groups[3].toId] }) } }] }) };
        },
      });
      const result = await run(tokens);
      assert.equal(calls.length, 0, "a short enumeration should go straight to translation");
      assert.deepEqual(result, tokens.map(() => ""));
      const longer = Core.buildCanonicalTokenTimeline(cues.slice(0, 5)).tokens.map(t => ({ ...t, tokenId: t.id }));
      const cuts = await run(longer);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].currentWordCount, calls[0].groups.length);
      assert.equal(cuts[longer.findIndex(t => t.id === calls[0].groups[3].toId)], ".");
    }],
  ];
  const failures = [];
  for (const [name, run] of cases) {
    try { await run(); console.log("PASS readability: " + name); }
    catch (error) { failures.push(name); console.error("FAIL readability: " + name + "\n" + error.stack); }
  }
  assert.equal(failures.length, 0, "readability regressions: " + failures.join("; "));
  console.log("PASS readability quality: " + cases.length + "/" + cases.length);
  return cases.length;
}
module.exports = verify;
if (require.main === module) verify().catch(error => { console.error(error); process.exitCode = 1; });
