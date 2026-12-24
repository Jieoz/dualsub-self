"use strict";
// Test-only decoder: exercise either production planning wire without modifying captured payloads.
function planningTokens(payload) {
  return (payload.tokens || []).map(t => Array.isArray(t) ? { id: t[0], text: t[1], width: t[2] } : t);
}
function planningCutIds(payload) {
  if ((payload.tokens || []).some(Array.isArray)) return payload.tokens.filter(t => typeof t[2] === "number").map(t => t[0]);
  return (payload.groups || []).map(g => typeof g === "string" ? g : g.toId);
}
module.exports = { planningTokens, planningCutIds };
