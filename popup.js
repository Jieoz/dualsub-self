/*
 * popup.js — 设置 UI 逻辑（原生 JS，零依赖）
 * =============================================================
 * 配置读取链路（关键修复）：
 *  - popup 直接从 chrome.storage.local 按当前 tab 的 origin 读配置回显，
 *    不依赖内容脚本（isolated.js）是否已注入/运行。这样先开 popup、
 *    非播放页、刚装扩展时也能正确回显已存配置，不会回落到 #000000。
 *  - 颜色框初始化兜底到 DEFAULT_CONFIG 的颜色，绝不空值。
 *  - 保存时：popup 自己写一次 storage（冗余保证一致），并通过
 *    chrome.tabs.sendMessage(set-config) 让 isolated.js 即时生效。
 *    两边 key 统一为 "dualsub:" + origin。
 *  - 轨道清单仍向内容脚本要（get-state），拿不到就只填 auto。
 */
(function () {
  "use strict";

  var Core = window.DualsubCore || {};
  var DEFAULT_CONFIG = Core.DEFAULT_CONFIG || {};

  // 表单字段 id 列表（与 DEFAULT_CONFIG 对应）
  var TEXT_FIELDS = ["apiBaseUrl", "apiKey", "apiModel", "apiUserAgent", "apiOriginator", "targetLang", "fontFamily", "transFontFamily"];
  var NUM_FIELDS = ["fontSize", "transFontSize", "bottomOffset", "sideMargin", "tailTrimMs", "lineGap",
    "shadowX", "shadowY", "shadowBlur", "shadowOpacity", "backgroundOpacity"];
  var COLOR_FIELDS = ["fontColor", "transColor", "strokeColor", "shadowColor", "backgroundColor"];
  var BOOL_FIELDS = ["enabled", "background", "transOnTop", "showOriginal", "showLoading", "waitForFirstTranslation", "hideNativeCaptions", "avoidControls"];
  var STYLE_SELECTS = ["fontWeight", "transFontWeight", "shadowStrength", "subtitlePosition", "subtitleAlign"];
  var SELECT_FIELDS = ["apiMode", "sourceLang"].concat(STYLE_SELECTS);
  // 推荐只在主动点击时套用，不作为默认值或旧版配置的迁移目标。
  var MOVIE_APPEARANCE = {
    transOnTop: true, showOriginal: true,
    transColor: "#7fdfff", transFontSize: 24, transFontWeight: "600",
    fontColor: "#ffffff", fontSize: 18, fontWeight: "400",
    background: true, backgroundColor: "#000000", backgroundOpacity: 45,
  };
  // strokeWidth 是 0–3 的小数滑块，单独处理（NUM_FIELDS 走 parseInt 会截断小数）。

  function $(id) {
    return document.getElementById(id);
  }

  function setStatus(msg, kind) {
    var el = $("status");
    el.textContent = msg || "";
    el.className = kind || "";
  }

  function updateUsageInfo(usage) {
    var el = $("usageInfo");
    if (!el) return;
    var text = formatUsageInfo(usage);
    if (el.textContent !== text) el.textContent = text;
  }

  function formatUsageInfo(usage, compact) {
    usage = usage || {};
    var requests = Number(usage.requests) || 0;
    var scope = "Token 用量不是费用；含本页播放、预取及全轨准备，非导出专属。";
    if (!requests) return compact ? "准备期间本页尚无回执（非导出专属）" : "本页尚无 API 响应回执；未报告用量不等于零。\n" + scope;
    function counts(value) {
      var n = Number(value.requests) || 0;
      var known = value.knownRequests == null ? n : Number(value.knownRequests) || 0;
      return n + " 次 · 已知 " + known + " · 未知 " + (Number(value.unknownRequests) || 0);
    }
    if (compact) {
      var hasTotal = usage.reported ? usage.reported.totalTokens > 0 : usage.totalTokens != null;
      return "准备期间本页：" + counts(usage) + "\n已知总计 " + (hasTotal ? usage.totalTokens : "未知") +
        " Token（含预取，非导出专属，不是费用）";
    }
    function tokens(value) {
      return [["输入", "promptTokens"], ["输出", "completionTokens"], ["总计", "totalTokens"],
        ["含推理", "reasoningTokens"]].map(function (field) {
        var reported = value.reported ? Number(value.reported[field[1]]) || 0 :
          (value[field[1]] != null ? Number(value.requests) || 0 : 0);
        return field[0] + " " + (reported ? Number(value[field[1]]) || 0 : "未知") +
          (reported && reported < value.requests ? "（" + reported + " 次有值）" : "");
      }).join(" · ");
    }
    var lines = ["本页 API 回执：" + counts(usage), "已知用量合计：" + tokens(usage) + " Token"];
    var phases = usage.phases || {};
    [["plan", "分句"], ["translation", "翻译"], ["repair", "补译"], ["retry", "重试"]].forEach(function (entry) {
      var value = phases[entry[0]];
      if (value) lines.push(entry[1] + "：" + counts(value) + (value.requests ? "；" + tokens(value) : ""));
    });
    var cache = usage.cacheTokens || {};
    var fields = Object.keys(cache);
    if (!fields.length) lines.push("供应商缓存 Token：未报告（不代表 0）");
    fields.forEach(function (field) {
      lines.push("供应商缓存 " + field + "：" + cache[field].tokens + "（" + cache[field].requests + " 次有值）");
    });
    lines.push(scope);
    return lines.join("\n");
  }

  /** 获取当前活动标签页 */
  function activeTab() {
    return new Promise(function (resolve) {
      chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
        resolve(tabs && tabs[0] ? tabs[0] : null);
      });
    });
  }

  /** 从 tab.url 取 origin（用于拼 storage key）。
   *  非 YouTube/Netflix 页面（chrome://newtab、chrome://extensions 等）的 origin
   *  不可用作存储 key——回退到 YouTube origin，让用户在任何页面都能保存配置。 */
  var FALLBACK_ORIGIN = "https://www.youtube.com";
  function originOf(url) {
    try {
      var u = new URL(url);
      if (u.origin === "https://www.youtube.com" || u.origin === "https://m.youtube.com" || u.origin === "https://www.netflix.com") return u.origin;
      return FALLBACK_ORIGIN;
    } catch (e) {
      return FALLBACK_ORIGIN;
    }
  }

  /** 直接从 chrome.storage.local 读某 origin 的配置（与默认合并） */
  function loadConfigFromStorage(origin) {
    return new Promise(function (resolve) {
      if (!origin) {
        resolve(Object.assign({}, DEFAULT_CONFIG));
        return;
      }
      var key = "dualsub:" + origin;
      try {
        chrome.storage.local.get([key], function (res) {
          var saved = res && res[key];
          // 先迁移再补默认，否则默认强度会遮住旧版 shadow:false。
          var raw = saved && typeof saved === "object" ? saved : {};
          resolve(Object.assign({}, DEFAULT_CONFIG, Core.migrateConfig ? Core.migrateConfig(raw) : raw));
        });
      } catch (e) {
        resolve(Object.assign({}, DEFAULT_CONFIG));
      }
    });
  }

  /** 直接把配置写回 storage（与 isolated.js 用同一 key，冗余一致） */
  function saveConfigToStorage(origin, config) {
    return new Promise(function (resolve) {
      if (!origin) {
        resolve(false);
        return;
      }
      var obj = {};
      obj["dualsub:" + origin] = config;
      try {
        chrome.storage.local.set(obj, function () {
          resolve(true);
        });
      } catch (e) {
        resolve(false);
      }
    });
  }

  /** 给内容脚本发消息，封装成 Promise；标签页非 YouTube 时静默失败 */
  function sendToTab(tabId, msg) {
    return new Promise(function (resolve) {
      try {
        chrome.tabs.sendMessage(tabId, msg, function (resp) {
          if (chrome.runtime.lastError) {
            resolve(null);
            return;
          }
          resolve(resp);
        });
      } catch (e) {
        resolve(null);
      }
    });
  }

  /** 用配置对象填充表单 */
  function fillForm(config) {
    if (!config) return;
    TEXT_FIELDS.forEach(function (id) {
      if ($(id) && config[id] != null) $(id).value = config[id];
    });
    // 颜色框：兜底到默认色，绝不留空（空值会显示成 #000000）
    COLOR_FIELDS.forEach(function (id) {
      if (!$(id)) return;
      var dflt = DEFAULT_CONFIG[id] || "#ffffff";
      $(id).value = normColor(config[id], dflt);
    });
    NUM_FIELDS.forEach(function (id) {
      if ($(id) && config[id] != null) $(id).value = id === "transFontSize" && !config[id] ? "" : config[id];
    });
    BOOL_FIELDS.forEach(function (id) {
      if ($(id)) $(id).checked = !!config[id];
    });
    // 描边粗细滑块（0–3 小数）+ 旁边数值显示
    if ($("strokeWidth")) {
      var sw = config.strokeWidth != null ? config.strokeWidth : (DEFAULT_CONFIG.strokeWidth != null ? DEFAULT_CONFIG.strokeWidth : 1.2);
      $("strokeWidth").value = sw;
      updateStrokeWidthLabel();
    }
    // 固定选项的下拉（如 fontWeight / shadowStrength）：直接按值选中
    if ($("apiMode")) trySetSelect("apiMode", config.apiMode || "auto");
    STYLE_SELECTS.forEach(function (id) {
      if (config[id] != null) trySetSelect(id, String(config[id]));
    });
    if ($("sourceLang") && config.sourceLang != null) {
      // 选项可能还没填充，先记下来，填充轨道后再设
      $("sourceLang").dataset.want = config.sourceLang;
      trySetSelect("sourceLang", config.sourceLang);
    }
    renderPreview();
  }

  function renderPreview() {
    var config = readForm();
    var preview = $("subtitlePreview");
    var previewHeight = 120;
    var styles = Core.subtitleStyles(config, 360, previewHeight);
    preview.style.minHeight = previewHeight + "px";
    Object.assign(preview.style, styles.container);
    preview.style.paddingInline = "calc(2% + " + styles.sideInset + ")";
    $("shadowOffsets").hidden = config.shadowStrength !== "custom";
    $("bottomOffset").disabled = config.subtitlePosition === "middle";
    Object.assign($("previewOrig").style, styles.orig);
    Object.assign($("previewTrans").style, styles.trans);
    $("previewOrig").hidden = !config.showOriginal;
    $("previewTrans").style.order = config.transOnTop ? "-1" : "1";
  }

  /** 颜色规整：优先用 Core.normalizeColor，无 Core 时本地兜底 */
  function normColor(v, fallback) {
    if (Core.normalizeColor) return Core.normalizeColor(v, fallback);
    var s = String(v == null ? "" : v).trim();
    return /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(s) ? s : fallback;
  }

  function trySetSelect(id, value) {
    var sel = $(id);
    if (!sel) return;
    for (var i = 0; i < sel.options.length; i++) {
      if (sel.options[i].value === value) {
        sel.value = value;
        return;
      }
    }
  }

  /** 实时刷新描边粗细旁的数值文本（拖动滑块时调用） */
  function updateStrokeWidthLabel() {
    var sl = $("strokeWidth");
    var lbl = $("strokeWidthVal");
    if (sl && lbl) lbl.textContent = Number(sl.value).toFixed(1) + " px";
  }

  /** 用轨道清单填充源语言下拉（保留 auto + 当前已选） */
  function fillTracks(tracks) {
    var sel = $("sourceLang");
    if (!sel) return;
    var want = sel.dataset.want || sel.value || "auto";
    sel.innerHTML = "";
    var optAuto = document.createElement("option");
    optAuto.value = "auto";
    optAuto.textContent = "自动（视频默认顺序）";
    sel.appendChild(optAuto);
    (tracks || []).forEach(function (t) {
      var o = document.createElement("option");
      o.value = t.code;
      var tag = /-asr$/.test(t.code) || t.kind === "asr" ? " [自动]" : "";
      o.textContent = (t.name || t.code) + tag + (t.pending ? "（等待源字幕）" : "");
      sel.appendChild(o);
    });
    trySetSelect("sourceLang", want);
  }

  /** 从表单读出配置对象 */
  function readForm() {
    var c = {};
    TEXT_FIELDS.forEach(function (id) {
      if ($(id)) c[id] = /^(apiUserAgent|apiOriginator)$/.test(id) ? $(id).value : $(id).value.trim();
    });
    // 颜色：空值/非法值丢弃回落默认，绝不把空串存进配置
    COLOR_FIELDS.forEach(function (id) {
      if ($(id)) c[id] = normColor($(id).value, DEFAULT_CONFIG[id] || "#ffffff");
    });
    NUM_FIELDS.forEach(function (id) {
      if ($(id)) c[id] = parseInt($(id).value, 10) || 0;
    });
    BOOL_FIELDS.forEach(function (id) {
      if ($(id)) c[id] = $(id).checked;
    });
    SELECT_FIELDS.forEach(function (id) {
      if ($(id)) c[id] = $(id).value;
    });
    // 描边粗细：0–3 的小数（保留小数，不能 parseInt 截断）。非法回落默认。
    if ($("strokeWidth")) {
      var sw = Number($("strokeWidth").value);
      if (!isFinite(sw)) sw = DEFAULT_CONFIG.strokeWidth != null ? DEFAULT_CONFIG.strokeWidth : 1.2;
      if (sw < 0) sw = 0;
      if (sw > 3) sw = 3;
      c.strokeWidth = sw;
    }
    return Object.assign(c, Core.normalizeAppearance(c));
  }

  /* ---------------- 初始化 ---------------- */
  var currentTabId = null;
  var currentOrigin = null;

  async function refreshPageStatus() {
    var resp = await sendToTab(currentTabId, { type: "get-state" });
    if (resp) {
      if ($("playbackStatus")) $("playbackStatus").textContent = resp.playbackStatus || "";
      updateUsageInfo(resp.apiUsage);
    }
    return resp;
  }

  async function init() {
    var tab = await activeTab();
    currentTabId = tab ? tab.id : null;
    currentOrigin = tab ? originOf(tab.url || "") : null;
    if (!tab || !/youtube\.com/.test(tab.url || "")) {
      setStatus("设置保存在 YouTube 配置下，刷新 YouTube 播放页后生效。", "");
    }

    // 关键：直接从 storage 读配置回显，不依赖内容脚本是否在跑
    var stored = await loadConfigFromStorage(currentOrigin);
    fillForm(stored);

    // 轨道清单仍向内容脚本要（拿不到就只有 auto）
    if (currentTabId != null) {
      var resp = await refreshPageStatus();
      if (resp && resp.tracks) {
        fillTracks(resp.tracks);
        trySetSelect("sourceLang", stored.sourceLang || "auto");
      }
      // 只读取内容脚本状态，不触发翻译；长请求期间也可看到逐响应阶段回执。
      var refreshing = false;
      var usageTimer = setInterval(async function () {
        if (refreshing) return;
        refreshing = true;
        try { await refreshPageStatus(); } finally { refreshing = false; }
      }, 1000);
      window.addEventListener("pagehide", function () { clearInterval(usageTimer); }, { once: true });
    }
  }

  /* ---------------- 事件 ---------------- */
  // Same background transport and scoped identity rules as content requests.
  function popupTranslationFetch(cfg, signal) {
    return function (endpoint, options) {
      var requestSignal = options.signal || signal;
      return new Promise(function (resolve, reject) {
        var port = chrome.runtime.connect({name: "dualsub-popup-translation"});
        var done = false;
        function finish(error, response) {
          if (done) return;
          done = true;
          if (requestSignal) requestSignal.removeEventListener("abort", cancel);
          port.disconnect();
          if (error) reject(error); else resolve(response);
        }
        function cancel() { finish(new Error("请求已取消")); }
        if (requestSignal) { if (requestSignal.aborted) { cancel(); return; } requestSignal.addEventListener("abort", cancel, {once:true}); }
        port.onDisconnect.addListener(function () { finish(new Error("翻译连接已关闭")); });
        port.onMessage.addListener(function (message) {
          if (message.error) { finish(new Error(message.error)); return; }
          finish(null, new Response(message.text || "", {status:message.status,headers:{"Content-Type":message.type || "application/json"}}));
        });
        port.postMessage({origin:currentOrigin,config:cfg,endpoint:endpoint,body:options.body});
      });
    };
  }

  document.addEventListener("DOMContentLoaded", function () {
    init();

    $("movieAppearanceBtn").addEventListener("click", function () {
      fillForm(Object.assign(readForm(), MOVIE_APPEARANCE));
      setStatus("已套用观影推荐，点「保存设置」生效。", "");
    });
    $("resetAppearanceBtn").addEventListener("click", function () {
      fillForm(Object.assign(readForm(), Core.normalizeAppearance({})));
      setStatus("已恢复默认外观，点「保存设置」生效。", "");
    });

    function onAppearanceInput(event) {
      renderPreview();
      // 首屏只露出字号时，首次调节后让预览一起进入可视区。
      if (event.target === $("fontSize") || event.target === $("transFontSize")) {
        $("subtitlePreview").scrollIntoView({block: "nearest"});
      }
    }
    $("appearance").addEventListener("input", onAppearanceInput);
    $("appearance").addEventListener("change", onAppearanceInput);

    // 描边粗细滑块拖动时实时更新旁边数值文本
    if ($("strokeWidth")) {
      $("strokeWidth").addEventListener("input", updateStrokeWidthLabel);
    }

    $("saveBtn").addEventListener("click", async function () {
      var cfg = readForm();
      // 先直接写 storage（冗余保证一致，内容脚本不在也能存住）
      var wrote = await saveConfigToStorage(currentOrigin, cfg);
      // 再通知内容脚本即时生效（在 YouTube 页时）
      var resp = currentTabId != null ? await sendToTab(currentTabId, { type: "set-config", config: cfg }) : null;
      if (resp && resp.ok) {
        setStatus("已保存 ✓（已即时生效）", "ok");
      } else if (wrote) {
        setStatus("已保存到本地 ✓（在 YouTube 播放页刷新后生效）", "ok");
      } else {
        setStatus("保存失败：无法写入本地存储", "err");
      }
    });

    $("testBtn").addEventListener("click", async function () {
      var cfg = readForm();
      if (!cfg.apiBaseUrl || !cfg.apiModel) {
        setStatus("请先填写 API Base URL 和模型", "err");
        return;
      }
      setStatus("测试中…", "");
      var resp;
      var controller = new AbortController();
      var cancelTest = function () { controller.abort(); };
      window.addEventListener("pagehide", cancelTest, {once:true});
      var usageReceipts = [];
      function receiptText() {
        return "\n连接测试 API 回执：" + usageReceipts.length + " 次（不计入本页播放用量）" +
          usageReceipts.map(function (receipt) {
            var usage = receipt.usage || {};
            var input = usage.prompt_tokens != null ? usage.prompt_tokens : usage.input_tokens;
            var output = usage.completion_tokens != null ? usage.completion_tokens : usage.output_tokens;
            var total = usage.total_tokens;
            if (total == null && typeof input === "number" && typeof output === "number") total = input + output;
            return "\n" + (receipt.phase || "translation") + "：总计 " +
              (typeof total === "number" && Number.isFinite(total) && total >= 0 ? total : "未知") + " Token";
          }).join("");
      }
      try {
        var result = await Core.translateContextBlock(Object.assign({}, cfg, {
          cues: [{start: 0, end: 3200, content: "In a vacuum, the splash disappears."}],
          signal: controller.signal, fetchImpl: popupTranslationFetch(cfg, controller.signal),
          bypassBoundary: true, onUsage: function (usage, phase) { usageReceipts.push({usage:usage, phase:phase}); }
        }));
        var sample = result.units.map(function (unit) { return unit.translation; }).join(" ");
        resp = {ok: !!sample, sample: sample, error: "接口未返回可显示的译文"};
      } catch (error) {
        setStatus("连接失败：" + error.message + receiptText(), "err");
        return;
      } finally {
        window.removeEventListener("pagehide", cancelTest);
      }
      if (resp.ok) {
        setStatus("连接成功 ✓\n示例翻译： " + (resp.sample || "") + receiptText(), "ok");
      } else {
        setStatus("连接失败：" + (resp.error || "未知错误") + receiptText(), "err");
      }
    });

    /* ---------------- 配置导入 / 导出 ---------------- */
    // 导出：默认排除 API Key；核心导出器不可用时 fail-closed，绝不回退原始序列化。
    $("exportBtn").addEventListener("click", function () {
      var cfg = readForm();
      if (!Core.exportConfig) {
        setStatus("导出失败：core.js 安全导出器未加载", "err");
        return;
      }
      var text = Core.exportConfig(cfg);
      try {
        var blob = new Blob([text], { type: "application/json" });
        var url = URL.createObjectURL(blob);
        var a = document.createElement("a");
        a.href = url;
        a.download = "mydualsub-config.json";
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(function () {
          URL.revokeObjectURL(url);
        }, 1000);
        setStatus("已导出配置（默认不含 API Key）", "ok");
      } catch (e) {
        setStatus("导出失败：" + (e && e.message ? e.message : e), "err");
      }
    });

    // 导入：选 JSON 文件 → 解析 → 校验 → 回填表单（用户再点保存生效）
    $("importBtn").addEventListener("click", function () {
      $("importFile").click();
    });
    $("importFile").addEventListener("change", function (ev) {
      var file = ev.target.files && ev.target.files[0];
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function () {
        var res = Core.importConfig
          ? Core.importConfig(String(reader.result || ""))
          : { ok: false, error: "core.js 未加载" };
        if (res.ok) {
          fillForm(res.config);
          setStatus('已导入配置 ✓ 点"保存设置"生效', "ok");
        } else {
          setStatus("导入失败：" + (res.error || "未知错误"), "err");
        }
        $("importFile").value = ""; // 允许重复导入同一文件
      };
      reader.onerror = function () {
        setStatus("读取文件失败", "err");
      };
      reader.readAsText(file);
    });

    /* ---------------- 导出双语 SRT ---------------- */
    // 向当前 tab 的 isolated.js 取已翻译的渲染单元，用 Core.buildSrt 生成 SRT，
    // 走 a[download] + Blob 下载（不依赖 chrome.downloads，免加 manifest 权限）。
    function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

    function downloadSrtResponse(resp, mode) {
      var srt = Core.buildSrt ? Core.buildSrt(resp.units, { mode: mode, requireTranslations: true }) : "";
      if (!srt) throw new Error("仍存在未翻译字幕单元，已阻止导出半成品");
      var blob = new Blob([srt], { type: "text/plain;charset=utf-8" });
      var url = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = url;
      a.download = makeSrtFilename(resp.videoId, resp.targetLang);
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
      return a.download;
    }

    $("cancelSrtBtn").addEventListener("click", async function () {
      if (currentTabId != null) await sendToTab(currentTabId, { type: "cancel-full-srt" });
      setStatus("正在取消：当前在途批次结束后不再产生新请求…", "");
    });

    $("exportSrtBtn").addEventListener("click", async function () {
      if (currentTabId == null) {
        setStatus("请在 YouTube 播放页导出（字幕数据来自内容脚本）", "err");
        return;
      }
      var mode = $("srtMode") ? $("srtMode").value : "bilingual_orig_top";
      var exportBtn = $("exportSrtBtn");
      var cancelBtn = $("cancelSrtBtn");
      exportBtn.disabled = true;
      try {
        var resp = await sendToTab(currentTabId, { type: "export-srt" });
        if (!resp) throw new Error("无响应：请在 YouTube 标签页打开并刷新后重试");
        if (!resp.ok) {
          var missing = Number(resp.missingUnits) || 0;
          var confirmed = window.confirm(
            "全轨尚有 " + missing + " 个字幕单元未翻译。\n\n" +
            "继续会按字幕块（clip）逐块请求翻译 API，每块单元数不固定；分句、补译和重试可能增加请求并产生费用。是否开始？"
          );
          if (!confirmed) {
            setStatus("已取消：未启动任何全轨翻译请求", "");
            return;
          }
          var started = await sendToTab(currentTabId, { type: "prepare-full-srt", confirmed: true });
          if (!started || !started.ok) throw new Error(started && started.error || "无法启动全轨翻译");
          cancelBtn.style.display = "block";
          while (true) {
            var progress = await sendToTab(currentTabId, { type: "full-srt-status" });
            if (!progress || !progress.ok) throw new Error("无法读取全轨翻译进度");
            var usage = progress.usage || {};
            setStatus(
              "全轨翻译：" + progress.completedUnits + "/" + progress.totalUnits +
              " 单元，字幕块 " + progress.completedBatches + "/" + progress.totalBatches +
              "\n" + formatUsageInfo(usage, true),
              ""
            );
            if (progress.status === "completed") break;
            if (progress.status === "cancelled") throw new Error("全轨翻译已取消");
            if (progress.status === "failed") throw new Error("全轨翻译失败：" + (progress.error || "未知错误"));
            await sleep(500);
          }
          resp = await sendToTab(currentTabId, { type: "export-srt" });
        }
        if (!resp || !resp.ok || !resp.units || !resp.units.length) throw new Error("全轨仍未完整翻译，拒绝导出半成品");
        var filename = downloadSrtResponse(resp, mode);
        setStatus("已导出 SRT ✓（" + filename + "）", "ok");
      } catch (e) {
        setStatus("导出失败：" + (e && e.message ? e.message : e), "err");
      } finally {
        exportBtn.disabled = false;
        cancelBtn.style.display = "none";
      }
    });

    // 诊断导出:只读当前进度,绝不触发任何翻译请求(与上面的成品导出严格分开)。
    // 成品导出 fail-closed 是刻意设计(不产半英文半中文成品),所以不能改它来
    // 满足「看看现在翻成什么样」的需求 —— 那会破坏成品契约。这里单独一条路径。
    $("exportProgressSrtBtn").addEventListener("click", async function () {
      if (currentTabId == null) {
        setStatus("请在 YouTube 播放页导出（字幕数据来自内容脚本）", "err");
        return;
      }
      var mode = $("srtMode") ? $("srtMode").value : "bilingual_orig_top";
      var btn = $("exportProgressSrtBtn");
      btn.disabled = true;
      try {
        var resp = await sendToTab(currentTabId, { type: "export-srt" });
        if (!resp) throw new Error("无响应：请在 YouTube 标签页打开并刷新后重试");
        if (!resp.units || !resp.units.length) throw new Error("当前还没有任何字幕单元（轨道未加载？）");
        if (!Core || !Core.buildProgressSrt) throw new Error("core.js 未加载");
        var srt = Core.buildProgressSrt(resp.units, { mode: mode, videoId: resp.videoId });
        if (!srt) throw new Error("当前没有可导出的内容");
        var blob = new Blob([srt], { type: "text/plain;charset=utf-8" });
        var url = URL.createObjectURL(blob);
        var a = document.createElement("a");
        a.href = url;
        a.download = makeSrtFilename((resp.videoId || "unknown") + "-progress", resp.targetLang);
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
        var stats = Core.progressSrtStats ? Core.progressSrtStats(resp.units) : null;
        setStatus(
          "已导出当前进度 ✓（" + a.download + "）\n" +
          (stats ? ("已译 " + stats.translated + "/" + stats.total +
            "，<150ms/词 的单元 " + stats.tooFast + " 个\n") : "") +
          "未发起任何翻译请求",
          "ok"
        );
      } catch (e) {
        setStatus("导出失败：" + (e && e.message ? e.message : e), "err");
      } finally {
        btn.disabled = false;
      }
    });
  });

  /** 生成 ASCII 安全文件名：dualsub-<videoId>-<lang>.srt（非法字符替换为 _） */
  function makeSrtFilename(videoId, lang) {
    function safe(s, dflt) {
      var v = String(s == null ? "" : s).replace(/[^A-Za-z0-9_.-]/g, "_");
      return v || dflt;
    }
    return "dualsub-" + safe(videoId, "video") + "-" + safe(lang, "trans") + ".srt";
  }
})();
