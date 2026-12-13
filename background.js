"use strict";
importScripts("core.js");

const allowedSites = new Set(["https://www.youtube.com", "https://m.youtube.com", "https://www.netflix.com"]);
const identityRuleBase = 810000;
let nextIdentityRule = identityRuleBase;
const endpointGates = new Map();
const dnr = chrome.declarativeNetRequest;
// Session rules survive a service-worker suspension. Remove only our reserved
// range before accepting requests after a new worker instance starts.
const identityStartup = dnr ? dnr.getSessionRules().then(rules => {
  const ids = rules.filter(r => r.id >= identityRuleBase && r.id < identityRuleBase + 100000).map(r => r.id);
  return ids.length ? dnr.updateSessionRules({removeRuleIds:ids}) : undefined;
}).then(() => null, () => Error("无法清理 API 客户端身份规则")) : Promise.resolve(null);

function identityValue(value, name) {
  if (value == null || value === "") return "";
  if (typeof value !== "string" || value.length > 256 || !/^[\x20-\x7e]+$/.test(value) || value.trim() !== value) {
    throw Error(name + " 必须是至多 256 字符的可打印 ASCII 文本，不能包含首尾空白或控制字符");
  }
  return value;
}
function abortError() { return Error("请求已取消"); }
// Empty identities share a gate (unchanged parallel dispatch); a custom identity
// is an exclusive writer. Different exact endpoints never block one another.
function acquireEndpoint(endpoint, exclusive, signal) {
  return new Promise((resolve, reject) => {
    let gate = endpointGates.get(endpoint);
    if (!gate) { gate = {active:0, writer:false, queue:[], failed:null}; endpointGates.set(endpoint, gate); }
    const task = {exclusive, resolve, reject, signal};
    const cancel = () => { const i = gate.queue.indexOf(task); if (i >= 0) { gate.queue.splice(i,1); reject(abortError()); drain(); } };
    function drain() {
      if (gate.failed) { gate.queue.splice(0).forEach(t => { t.signal.removeEventListener("abort", t.cancel); t.reject(gate.failed); }); return; }
      while (gate.queue.length && !gate.writer) {
        const t = gate.queue[0];
        if (t.exclusive && gate.active) break;
        gate.queue.shift(); t.signal.removeEventListener("abort", t.cancel);
        if (t.signal.aborted) { t.reject(abortError()); continue; }
        gate.active++; gate.writer = t.exclusive;
        t.resolve(failure => { gate.active--; gate.writer = false; if (failure) gate.failed = failure; drain(); });
        if (t.exclusive) break;
      }
      if (!gate.active && !gate.queue.length && !gate.failed) endpointGates.delete(endpoint);
    }
    task.cancel = cancel;
    if (signal.aborted) { reject(abortError()); return; }
    signal.addEventListener("abort", cancel, {once:true}); gate.queue.push(task); drain();
  });
}
async function dispatchTranslation(saved, endpoint, body, signal) {
  const ua = identityValue(saved.apiUserAgent, "User-Agent");
  const originator = identityValue(saved.apiOriginator, "originator");
  const custom = !!(ua || originator);
  const u = new URL(endpoint);
  // Fetch canonicalizes host casing, default ports and dot segments. Identity
  // rules and endpoint locks must use that same wire URL, not raw config aliases.
  endpoint = u.href;
  // Never install identity modifications on platform traffic, even if the user
  // accidentally enters a platform URL as their API base.
  if (custom && /(^|\.)(youtube\.com|netflix\.com)$/i.test(u.hostname)) throw Error("API 客户端身份不能用于视频网站域名");
  const startupError = await identityStartup;
  if (startupError) throw startupError;
  const release = await acquireEndpoint(endpoint, custom, signal);
  let ruleId = null, cleanupFailure = null;
  try {
    if (signal.aborted) throw abortError();
    if (custom) {
      if (!dnr) throw Error("浏览器不支持 API 客户端身份规则");
      if (nextIdentityRule >= identityRuleBase + 99999) throw Error("API 客户端身份规则编号已用尽，请重启扩展");
      ruleId = ++nextIdentityRule;
      const requestHeaders = [];
      if (ua) requestHeaders.push({header:"user-agent",operation:"set",value:ua});
      if (originator) requestHeaders.push({header:"originator",operation:"set",value:originator});
      await dnr.updateSessionRules({addRules:[{id:ruleId,priority:1,
        action:{type:"modifyHeaders",requestHeaders},
        condition:{regexFilter:"^" + endpoint.replace(/[.*+?^${}()|[\]\\]/g,"\\$&") + "$",isUrlFilterCaseSensitive:true,
          initiatorDomains:[chrome.runtime.id],requestMethods:["post"],resourceTypes:["xmlhttprequest"]}}]});
    }
    if (signal.aborted) throw abortError();
    const headers = {"Content-Type":"application/json",Authorization:"Bearer " + saved.apiKey};
    if (originator) headers.originator = originator;
    if (DualsubCore.translationEndpoint(saved.apiBaseUrl,saved.apiMode).mode === "codex_responses") headers.Accept = "text/event-stream, application/json";
    const response = await fetch(endpoint,{method:"POST",headers,body,signal,credentials:"omit",redirect:"error"});
    const text = [401,403].includes(response.status) ? "" : await response.text();
    return {status:response.status,type:response.headers.get("Content-Type"),text};
  } finally {
    try { if (ruleId != null) await dnr.updateSessionRules({removeRuleIds:[ruleId]}); }
    catch (_) { cleanupFailure = Error("API 客户端身份规则清理失败，请重启扩展后重试"); }
    release(cleanupFailure);
    if (cleanupFailure) throw cleanupFailure;
  }
}

chrome.runtime.onConnect.addListener(port => {
  const sender = port.sender;
  const popup = port.name === "dualsub-popup-translation" && sender && sender.id === chrome.runtime.id &&
    sender.url === chrome.runtime.getURL("popup.html") && (sender.frameId == null || sender.frameId === 0);
  const content = port.name === "dualsub-translation" && sender && sender.id === chrome.runtime.id &&
    sender.tab && sender.frameId === 0 && allowedSites.has(sender.origin);
  if (!popup && !content) { port.disconnect(); return; }
  const abort = new AbortController(); let started = false;
  port.onDisconnect.addListener(() => abort.abort());
  port.onMessage.addListener(async request => {
    if (started) return;
    started = true;
    try {
      let saved;
      if (popup) {
        if (!allowedSites.has(request.origin) || !request.config || typeof request.config !== "object") throw Error("无效的测试配置");
        // Trusted packaged popup may test an unsaved draft; all endpoint/model/
        // protocol/identity checks below are identical to the saved-content path.
        saved = request.config;
      } else {
        const key = "dualsub:" + sender.origin;
        saved = (await chrome.storage.local.get(key))[key];
      }
      if (!saved || (!popup && saved.enabled === false) || typeof saved.apiKey !== "string" || !saved.apiKey) throw Error("请先保存翻译接口设置");
      const target = DualsubCore.translationEndpoint(saved.apiBaseUrl, saved.apiMode);
      const url = new URL(target.url);
      if (!["https:","http:"].includes(url.protocol) || url.username || url.password || url.hash ||
          request.endpoint !== target.url || typeof request.body !== "string" || request.body.length > 1048576) throw Error("翻译请求与当前配置不一致");
      const body = JSON.parse(request.body);
      if (body.model !== saved.apiModel || (target.mode === "codex_responses" ? !Array.isArray(body.input) : !Array.isArray(body.messages))) throw Error("翻译请求模型或协议与当前配置不一致");
      const result = await dispatchTranslation(saved,target.url,request.body,abort.signal);
      if (!abort.signal.aborted) port.postMessage(result);
    } catch (error) {
      if (!abort.signal.aborted) port.postMessage({error:error instanceof TypeError ? "无法连接配置的翻译接口" : error.message});
    }
  });
});
