#!/usr/bin/env node
"use strict";
/**
 * Popup 布局可操作性门禁。
 *
 * 背景（v0.6.4 回归）：Chrome 扩展 popup 的高度是【由内容反推】的，不存在一个
 * 预先给定的视口高度。popup.html 里写 `html,body{height:100%}` 时，父级高度未定
 * → 百分比高度解析为 0 → body 塌缩成 0px → `flex:1` 的滚动区拿到 0 高度，叠加
 * `overflow:hidden` 后整个设置面板锁死：用户只看到两个分区标题，任何控件都无法
 * 操作，也无法滚动。
 *
 * 为什么既有 browser-popup/run.js 没抓到：它只验证 SRT 导出的确认/进度/导出/取消
 * 流程，从不检查控件是否真的可见可操作；而在普通浏览器标签里视口高度是确定的，
 * `height:100%` 能正常解析 —— 用固定视口测 popup 等于先给了 Chrome 不会给的东西。
 *
 * 因此本门禁把 popup.html 放进一个【高度不受约束】的 iframe，复现"高度由内容决定"
 * 这一 popup 特有条件，然后断言关键控件确实可见、可操作、在面板边界内。
 */
const assert = require("assert");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const ROOT = path.resolve(__dirname, "../..");
const endpoint = process.env.DUALSUB_CDP_URL || "http://172.19.0.33:9222";
const publicHost =
  process.env.DUALSUB_REPLAY_HOST ||
  Object.values(os.networkInterfaces())
    .flat()
    .find((x) => x && x.family === "IPv4" && !x.internal && /^172\./.test(x.address))?.address ||
  "127.0.0.1";

// Chrome popup 的高度上限。面板总高必须留在此之内，否则外层会出现第二条滚动条。
const POPUP_MAX_HEIGHT = 600;
// 滚动区至少要有这么高才算"可用"（低于此值说明发生了塌缩）。
const MIN_USABLE_CONTENT_HEIGHT = 300;

// 首屏必须可直接操作的常用控件：总开关、API 三项、字号、保存。
const CRITICAL_CONTROLS = ["enabled", "apiBaseUrl", "apiKey", "apiModel", "fontSize", "saveBtn"];

// 折叠区内的控件：不要求首屏可见，但展开后必须存在且可点击（有非零尺寸）。
// 新增导出按钮时如果忘了接线或被 CSS 藏掉，这里会红。
const COLLAPSED_SECTION_CONTROLS = ["exportSrtBtn", "exportProgressSrtBtn", "srtMode", "apiUserAgent", "apiOriginator"];

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (!m.id || !this.pending.has(m.id)) return;
      const { resolve, reject } = this.pending.get(m.id);
      this.pending.delete(m.id);
      m.error ? reject(new Error(m.error.message)) : resolve(m.result);
    };
  }
  send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
}

// 宿主页把 popup.html 塞进一个不给高度的 iframe，模拟 popup 由内容定高。
const HOST_PAGE = `<!DOCTYPE html><meta charset="utf-8"><title>popup layout host</title>
<style>html,body{margin:0;padding:0}iframe{width:380px;border:0;display:block}</style>
<iframe id="f" height="0" src="./popup.html"></iframe>`;

function serve(overrides) {
  const allowed = new Set(["popup.html", "popup.js", "core.js"]);
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const name = new URL(req.url, "http://x").pathname.replace(/^\//, "") || "host.html";
      if (name === "host.html") {
        res.setHeader("content-type", "text/html; charset=utf-8");
        return res.end(HOST_PAGE);
      }
      if (!allowed.has(name)) {
        res.writeHead(404);
        return res.end("not found");
      }
      res.setHeader(
        "content-type",
        name.endsWith(".html") ? "text/html; charset=utf-8" : "text/javascript; charset=utf-8"
      );
      let body = fs.readFileSync(path.join(ROOT, name), "utf8");
      // 故障注入用：把修复退回成 v0.6.4 的写法，验证门禁真的会变红。
      if (overrides && overrides[name]) body = overrides[name](body);
      res.setHeader("cache-control", "no-store");
      res.end(body);
    });
    server.listen(0, "0.0.0.0", () => resolve(server));
  });
}

async function connect() {
  const v = await fetch(endpoint + "/json/version").then((r) => r.json());
  const ws = new WebSocket(
    v.webSocketDebuggerUrl.replace(/ws:\/\/[^/]+/, endpoint.replace(/^http/, "ws"))
  );
  await new Promise((r, j) => {
    ws.onopen = r;
    ws.onerror = j;
  });
  return new CDP(ws);
}

// popup.js 需要 chrome.* 才能完成初始化；缺失会抛错并中断渲染。
const bootstrap = String.raw`(()=>{window.chrome={runtime:{lastError:null},storage:{local:{get(_k,cb){cb({})},set(_v,cb){if(cb)cb()}}},tabs:{query(_q,cb){cb([{id:1,url:"https://www.youtube.com/watch?v=fixture-video"}])},sendMessage(_id,m,cb){setTimeout(()=>cb({ok:true,videoId:"fixture-video",tracks:[],apiUsage:{promptTokens:0,completionTokens:0,totalTokens:0,requests:0}}),0)}}}})();`;

async function evaluate(cdp, sid, expression) {
  const out = await cdp.send(
    "Runtime.evaluate",
    { expression, awaitPromise: true, returnByValue: true },
    sid
  );
  if (out.exceptionDetails) throw new Error(out.exceptionDetails.exception?.description || out.exceptionDetails.text || "evaluation failed");
  return out.result.value;
}

async function waitFor(cdp, sid, expr, label, timeout = 5000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      last = await evaluate(cdp, sid, expr);
      if (last) return;
    } catch (e) {
      last = e.message;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timeout waiting for ${label} (last=${JSON.stringify(last)})`);
}

/** 在宿主页里量取 iframe 内 popup 的真实布局。 */
const MEASURE = `(() => {
  const d = document.getElementById('f').contentDocument;
  const w = document.getElementById('f').contentWindow;
  const body = d.body;
  const content = d.querySelector('.content');
  const rect = el => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height), top: Math.round(r.top), bottom: Math.round(r.bottom) };
  };
  const controls = {};
  for (const id of ${JSON.stringify(CRITICAL_CONTROLS)}) {
    const el = d.getElementById(id);
    controls[id] = el ? rect(el) : null;
  }
  const details = [...d.querySelectorAll('details')];
  const expand = open => details.forEach(x => { x.open = open; });
  const bodyH = () => Math.round(body.getBoundingClientRect().height);
  const collapsedHeight = bodyH();
  expand(true);
  const expandedHeight = bodyH();
  const expandedContent = content ? content.scrollHeight : 0;
  // 折叠区控件只在展开态测量：要求存在且有可点击尺寸
  const collapsedControls = {};
  for (const id of ${JSON.stringify(COLLAPSED_SECTION_CONTROLS)}) {
    const el = d.getElementById(id);
    collapsedControls[id] = el ? rect(el) : null;
  }
  expand(false);
  return {
    bodyHeight: collapsedHeight,
    bodyComputedHeight: w.getComputedStyle(body).height,
    contentClientHeight: content ? content.clientHeight : 0,
    contentScrollHeight: content ? content.scrollHeight : 0,
    expandedBodyHeight: expandedHeight,
    expandedContentScrollHeight: expandedContent,
    detailsCount: details.length,
    controls,
    collapsedControls,
  };
})()`;

async function measure(cdp, overrides, expression = MEASURE) {
  const server = await serve(overrides);
  const target = await cdp.send("Target.createTarget", { url: "about:blank" });
  const sid = (await cdp.send("Target.attachToTarget", { targetId: target.targetId, flatten: true }))
    .sessionId;
  try {
    await cdp.send("Page.enable", {}, sid);
    await cdp.send("Runtime.enable", {}, sid);
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: bootstrap }, sid);
    await cdp.send(
      "Page.navigate",
      { url: `http://${publicHost}:${server.address().port}/host.html` },
      sid
    );
    await waitFor(
      cdp,
      sid,
      "(()=>{const f=document.getElementById('f');return document.readyState==='complete'&&f&&f.contentDocument&&f.contentDocument.readyState==='complete'&&!!f.contentDocument.querySelector('.content')})()",
      "popup iframe ready"
    );
    return await evaluate(cdp, sid, expression);
  } finally {
    await cdp.send("Target.detachFromTarget", { sessionId: sid }).catch(() => {});
    await cdp.send("Target.closeTarget", { targetId: target.targetId }).catch(() => {});
    server.close();
  }
}

// 在同一 popup 中操作真实表单；只替换扩展存储和消息通道。先测无高度 iframe，
// 再按实际弹窗尺寸检查滚动、控件命中和样式，不用固定视口替代上面的防塌缩门禁。
async function checkAppearance(frame, width) {
  frame.style.width = width + "px";
  frame.height = "600";
  const w = frame.contentWindow, d = frame.contentDocument;
  const $ = id => d.getElementById(id);
  const check = (ok, message) => { if (!ok) throw new Error(`${width}px: ${message}`); };
  const input = (id, value) => {
    $(id).value = value;
    $(id).dispatchEvent(new w.Event("input", { bubbles: true }));
  };
  const style = id => w.getComputedStyle($(id));
  const box = id => $(id).getBoundingClientRect();
  const content = d.querySelector(".content");
  const visible = id => {
    const r = box(id);
    return r.width && r.height && d.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === $(id);
  };

  $("fontSize").focus();
  input("fontSize", "36");
  input("fontColor", "#eeaa00");
  check(["previewOrig", "previewTrans"].every(id => $(id)?.textContent.trim() && visible(id)),
    "改字号后未在控件旁看到双语预览");
  check(visible("fontSize") && style("previewOrig").fontSize === w.DualsubCore.computeFontPx(360, 36) + "px" &&
    style("previewOrig").color === "rgb(238, 170, 0)", "原文未实时更新");
  check(style("previewTrans").fontSize === style("previewOrig").fontSize, "译文默认字号应跟随原文");
  check(box("previewTrans").bottom <= box("previewOrig").top, "初始译文应在上");
  $("transOnTop").click();
  check(box("previewOrig").bottom <= box("previewTrans").top, "切换顺序未更新预览");
  $("showOriginal").click();
  check(!box("previewOrig").height && visible("previewTrans"), "关闭原文后应只预览译文");
  $("showOriginal").click();
  check(d.documentElement.scrollWidth <= width && content.scrollWidth <= content.clientWidth, "面板横向溢出");

  input("fontWeight", "700");
  input("fontFamily", "Noto Sans SC");
  check(["previewOrig", "previewTrans"].every(id => style(id).fontWeight === "700" && style(id).fontFamily.includes("Noto Sans SC")),
    "未独立设置前，两行应共用字重和字体");
  check(["transFontSize", "transFontFamily", "transFontWeight"].every(id => $(id)?.value === ""),
    "跟随时译文字段应留空，不应显示 0 或固定值");
  check(["fontFamily", "transFontFamily"].every(id => $(id).list?.options.length >= 3), "两行均应能选用本地常用字体");
  input("transFontWeight", "400");
  input("transFontFamily", "Custom Local Font");
  input("transFontSize", "28");
  input("transColor", "#cceeff");
  check(style("previewTrans").fontWeight === "400" && style("previewTrans").fontFamily.includes("Custom Local Font") &&
    style("previewTrans").fontSize === w.DualsubCore.computeFontPx(360, 28) + "px" &&
    style("previewTrans").color === "rgb(204, 238, 255)" && style("previewOrig").fontWeight === "700" &&
    style("previewOrig").fontFamily.includes("Noto Sans SC") && style("previewOrig").color === "rgb(238, 170, 0)",
    "译文样式应独立生效，不覆盖原文");
  input("transFontSize", "");
  input("transFontFamily", "");
  input("transFontWeight", "");
  check(["fontSize", "fontWeight", "fontFamily"].every(prop => style("previewTrans")[prop] === style("previewOrig")[prop]),
    "清空后未重新跟随原文");

  $("apiBaseUrl").value = "https://gw.example/v1";
  check($("hideNativeCaptions").checked, "默认应隐藏原生 CC");
  $("hideNativeCaptions").click();
  check(!$("hideNativeCaptions").checked, "CC 开关未响应点击");
  input("lineGap", "12");
  input("shadowStrength", "strong");
  input("shadowColor", "#031829");
  input("shadowOpacity", "64");
  $("background").click();
  input("backgroundColor", "#221100");
  input("backgroundOpacity", "37");
  check(style("subtitlePreview").gap === "12px" && style("previewTrans").backgroundColor === "rgba(34, 17, 0, 0.37)" &&
    /rgba\(3, 24, 41, 0.64\)/.test(style("previewOrig").textShadow), "行距/阴影/背景未实时反映在预览");
  check($("subtitlePosition") && $("subtitleAlign") && $("movieAppearanceBtn"), "缺少字幕位置、对齐或观影推荐");
  $("movieAppearanceBtn").click();
  check(d.body.getBoundingClientRect().height <= 600 && visible("saveBtn"), "推荐提示将保存按钮挤出弹窗");
  check($("fontSize").value === "18" && $("fontWeight").value === "400" && $("fontColor").value === "#ffffff" &&
    $("transFontSize").value === "24" && $("transFontWeight").value === "600" && $("transColor").value === "#7fdfff" &&
    $("showOriginal").checked && $("transOnTop").checked && box("previewTrans").bottom <= box("previewOrig").top &&
    style("previewTrans").backgroundColor === "rgba(0, 0, 0, 0.45)" && !$("hideNativeCaptions").checked &&
    $("apiBaseUrl").value === "https://gw.example/v1", "观影推荐不符或改动了非样式设置");
  input("subtitlePosition", "top");
  input("subtitleAlign", "left");
  input("bottomOffset", "12");
  input("sideMargin", "24");
  const left = box("previewTrans").left - box("subtitlePreview").left;
  const top = box("previewTrans").top - box("subtitlePreview").top;
  input("subtitlePosition", "middle");
  input("subtitleAlign", "right");
  check(left > 0 && box("previewTrans").left > box("subtitlePreview").left + left &&
    box("previewTrans").top - box("subtitlePreview").top > top, "切换位置后预览未移动");
  $("avoidControls").click();
  $("appearanceAdvanced").open = true;
  input("shadowStrength", "custom");
  input("shadowX", "-4");
  input("shadowY", "2");
  input("shadowBlur", "6");
  input("shadowColor", "#031829");
  input("shadowOpacity", "64");
  $("shadowBlur").scrollIntoView({block:"center"});
  check(["shadowX", "shadowY", "shadowBlur", "previewOrig", "previewTrans"].every(visible), "阴影控件或预览不可见");
  check(["previewTrans", "previewOrig"].every(id => style(id).textShadow === "rgba(3, 24, 41, 0.64) -4px 2px 6px"), "自定义阴影未更新");
  input("shadowStrength", "none");
  check(style("previewOrig").textShadow === "none", "关阴影未生效");
  input("shadowStrength", "custom");
  check(content.scrollWidth <= content.clientWidth && d.documentElement.scrollWidth <= width, "自定义阴影横向溢出");
  let saved, sent;
  w.chrome.storage.local.set = (obj, cb) => { saved = obj["dualsub:https://www.youtube.com"]; cb(); };
  const send = w.chrome.tabs.sendMessage;
  w.chrome.tabs.sendMessage = (id, msg, cb) => {
    if (msg.type === "set-config") sent = msg.config;
    send(id, msg, cb);
  };
  $("saveBtn").click();
  await new Promise(resolve => w.setTimeout(resolve, 0));
  check(saved && sent && JSON.stringify(saved) === JSON.stringify(sent) && sent.subtitlePosition === "middle" &&
    sent.subtitleAlign === "right" && sent.bottomOffset === 12 && sent.sideMargin === 24 && !sent.avoidControls &&
    sent.shadowStrength === "custom" && sent.shadowX === -4 && sent.shadowY === 2 && sent.shadowBlur === 6,
    "保存时外观丢失或与发给播放器的内容不一致");
  $("resetAppearanceBtn").click();
  check($("subtitlePosition").value === "bottom" && $("subtitleAlign").value === "center" && $("avoidControls").checked &&
    $("bottomOffset").value === "90" && $("sideMargin").value === "0" && $("shadowX").value === "0", "位置或阴影未恢复");
  const defaults = w.DualsubCore.DEFAULT_CONFIG;
  check($("lineGap").value === String(defaults.lineGap) && $("shadowStrength").value === defaults.shadowStrength &&
    !$("background").checked && $("hideNativeCaptions").checked && $("apiBaseUrl").value === "https://gw.example/v1" &&
    style("subtitlePreview").gap === defaults.lineGap + "px" && style("previewOrig").backgroundColor === "rgba(0, 0, 0, 0)",
    "恢复默认外观误改 API 或未恢复样式");
}

function checkLayout(m) {
  const problems = [];
  if (m.contentClientHeight < MIN_USABLE_CONTENT_HEIGHT) {
    problems.push(
      `滚动区塌缩：可视高 ${m.contentClientHeight}px < ${MIN_USABLE_CONTENT_HEIGHT}px（内容 ${m.contentScrollHeight}px）`
    );
  }
  if (m.bodyHeight < MIN_USABLE_CONTENT_HEIGHT) {
    problems.push(`面板塌缩：body 高 ${m.bodyHeight}px（computed ${m.bodyComputedHeight}）`);
  }
  if (m.expandedBodyHeight > POPUP_MAX_HEIGHT) {
    problems.push(
      `全部分区展开后面板高 ${m.expandedBodyHeight}px 超出 Chrome popup 上限 ${POPUP_MAX_HEIGHT}px`
    );
  }
  for (const [id, r] of Object.entries(m.controls)) {
    if (!r) {
      problems.push(`控件缺失：#${id}`);
      continue;
    }
    if (r.w <= 0 || r.h <= 0) {
      problems.push(`控件不可见：#${id} 尺寸 ${r.w}x${r.h}`);
      continue;
    }
    // 控件必须落在面板可见范围内，而不是被挤到 0 高容器之外。
    if (r.bottom <= 0 || r.top >= m.bodyHeight) {
      problems.push(`控件在面板可见区之外：#${id} top=${r.top} bottom=${r.bottom} 面板高=${m.bodyHeight}`);
    }
  }
  // 折叠区控件：展开后必须存在且有可点击尺寸（不检查首屏位置，它们本就在折叠区里）
  for (const [id, r] of Object.entries(m.collapsedControls || {})) {
    if (!r) {
      problems.push(`折叠区控件缺失：#${id}`);
      continue;
    }
    if (r.w <= 0 || r.h <= 0) {
      problems.push(`折叠区控件展开后仍不可点击：#${id} 尺寸 ${r.w}x${r.h}`);
    }
  }
  return problems;
}

(async () => {
  const cdp = await connect();
  try {
    // 1) 当前实现必须通过
    const now = await measure(cdp, null);
    const problems = checkLayout(now);
    if (problems.length) {
      console.error("FAIL popup 布局可操作性门禁:");
      problems.forEach((p) => console.error("  - " + p));
      console.error("  实测: " + JSON.stringify(now));
      process.exit(1);
    }
    assert.ok(now.detailsCount > 0, "预期存在可折叠分区");

    for (const width of [380, 320]) {
      await measure(cdp, null, `(${checkAppearance})(document.getElementById('f'), ${width})`);
      console.log(`PASS popup ${width}px 双语预览`);
    }

    // 2) 故障注入：退回 v0.6.4 的 height:100% + overflow:hidden 写法，门禁必须变红。
    //    否则这个门禁是装饰性的。
    const injected = await measure(cdp, {
      "popup.html": (src) =>
        src.replace(
          /body \{\n        display: flex;\n        flex-direction: column;\n      \}/,
          "html, body { height: 100%; }\n      body {\n        display: flex;\n        flex-direction: column;\n        max-height: 594px;\n        overflow: hidden;\n      }"
        ),
    });
    const injectedProblems = checkLayout(injected);
    if (!injectedProblems.length) {
      console.error(
        "FAIL 故障注入未被捕获：把 popup 退回 v0.6.4 的 height:100% 写法后门禁仍然通过，" +
          "说明该门禁无法防止塌缩回归。实测: " + JSON.stringify(injected)
      );
      process.exit(1);
    }

    console.log(
      `PASS popup 布局可操作性门禁（面板 ${now.bodyHeight}px / 滚动区 ${now.contentClientHeight}px 可视 ` +
        `${now.contentScrollHeight}px 内容 / ${CRITICAL_CONTROLS.length} 个关键控件可操作；` +
        `故障注入被捕获：${injectedProblems[0]}）`
    );
  } finally {
    cdp.ws.close();
  }
})().catch((e) => {
  console.error(e.stack || e);
  process.exit(1);
});
