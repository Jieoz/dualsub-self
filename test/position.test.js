"use strict";
const assert = require("node:assert/strict");
const Core = require("../core.js");
const custom = {
  subtitlePosition: "top", subtitleAlign: "right", bottomOffset: 34, sideMargin: 28, avoidControls: false,
  shadowStrength: "custom", shadowX: -3, shadowY: 0, shadowBlur: 7, shadowOpacity: 65, shadowColor: "#012345",
};
const css = Core.subtitleStyles(custom, 480);
assert.equal(css.trans.textShadow, "-3px 0px 7px rgba(1, 35, 69, 0.65)");
assert.equal(css.orig.textShadow, css.trans.textShadow);
assert.equal(css.container.textAlign, "right");
assert.equal(css.container.justifyContent, "flex-start");
const restored = Core.importConfig(Core.exportConfig(custom));
assert.ok(restored.ok);
for (const [k, v] of Object.entries(custom)) assert.equal(restored.config[k], v, k);
for (const strength of ["weak", "medium", "strong", "none"]) {
  const preset = Core.subtitleStyles({ ...custom, shadowStrength: strength }, 480);
  assert.equal(preset.orig.textShadow, Core.shadowCss(strength).replace(/#000/g, "rgba(1, 35, 69, 0.65)"));
}
assert.equal(Core.subtitleStyles({ ...custom, shadowOpacity: 0 }, 480).orig.textShadow, "none");
const old = Core.migrateConfig({ bottomOffset: 11, fontSize: 25, shadow: false });
assert.deepEqual([old.bottomOffset, old.fontSize, old.shadowStrength, old.subtitlePosition, old.subtitleAlign],
  [11, 25, "none", "bottom", "center"]);
const bad = Core.normalizeAppearance({ subtitlePosition: "fixed", subtitleAlign: "__proto__", sideMargin: -7,
  shadowX: -99, shadowY: 100, shadowBlur: -2, avoidControls: "no" });
assert.deepEqual([bad.subtitlePosition, bad.subtitleAlign, bad.sideMargin, bad.shadowX, bad.shadowY, bad.shadowBlur, bad.avoidControls],
  ["bottom", "center", 0, -12, 12, 0, true]);
console.log("PASS position, shadow presets/custom/off, migration & backup");
