"use strict";
importScripts("core.js");

// Only the packaged top-frame content script can open this internal port. The
// destination and bearer come from the settings saved for that exact site.
const allowedSites = new Set(["https://www.youtube.com", "https://m.youtube.com", "https://www.netflix.com"]);
chrome.runtime.onConnect.addListener(port => {
  const sender = port.sender;
  if (port.name !== "dualsub-translation" || !sender || sender.id !== chrome.runtime.id ||
      !sender.tab || sender.frameId !== 0 || !allowedSites.has(sender.origin)) {
    port.disconnect();
    return;
  }
  const abort = new AbortController();
  let started = false;
  port.onDisconnect.addListener(() => abort.abort());
  port.onMessage.addListener(async request => {
    if (started) return;
    started = true;
    try {
      const key = "dualsub:" + sender.origin;
      const saved = (await chrome.storage.local.get(key))[key];
      if (!saved || saved.enabled === false || !saved.apiKey) throw Error("请先保存翻译接口设置");
      const target = DualsubCore.translationEndpoint(saved.apiBaseUrl, saved.apiMode);
      const url = new URL(target.url);
      if (!["https:", "http:"].includes(url.protocol) || url.username || url.password ||
          request.endpoint !== target.url || typeof request.body !== "string" || request.body.length > 1048576) {
        throw Error("翻译请求与当前配置不一致");
      }
      const body = JSON.parse(request.body);
      if (body.model !== saved.apiModel || (target.mode === "codex_responses" ? !Array.isArray(body.input) : !Array.isArray(body.messages))) {
        throw Error("翻译请求模型或协议与当前配置不一致");
      }
      const headers = {"Content-Type":"application/json", Authorization:"Bearer " + saved.apiKey};
      if (target.mode === "codex_responses") headers.Accept = "text/event-stream, application/json";
      const response = await fetch(url, {method:"POST", headers, body:request.body,
        signal:abort.signal, credentials:"omit", redirect:"error"});
      const text = [401,403].includes(response.status) ? "" : await response.text();
      if (!abort.signal.aborted) port.postMessage({status:response.status, type:response.headers.get("Content-Type"), text});
    } catch (error) {
      if (!abort.signal.aborted) port.postMessage({error: error instanceof TypeError ? "无法连接配置的翻译接口" : error.message});
    }
  });
});
