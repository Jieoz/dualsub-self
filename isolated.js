/*
 * isolated.js — 运行在 world: "ISOLATED"（扩展沙箱）
 * =============================================================
 * 职责：
 *  1. 接收 main.js 推来的字幕轨道清单（RPC）。
 *  2. 拉取并解析字幕（json3 / vtt），清洗时间轴。
 *  3. 调用用户配置的 OpenAI 兼容翻译 API：连续 cue block 整体翻译并由目标语言自然分屏；
 *     同屏原文和译文共享时间窗，配合预取、缓存和失败退避重试。
 *  4. 渲染双语叠加层，跟随 <video> 的 timeupdate 显示当前 cue。
 *  5. 读写 chrome.storage.local（按 origin 存配置）。
 *  6. 与 popup 通信（chrome.runtime.onMessage）：配置变更、测试连接。
 *
 * 纯逻辑（解析/清洗/翻译/clip 切分）复用 core.js（DualsubCore）。
 */
(function () {
  "use strict";

  var Core = window.DualsubCore;
  if (!Core) {
    console.error("[dualsub] core.js 未加载，isolated.js 退出");
    return;
  }

  // ---- RPC 通道（与 main.js 一致）----
  var CHANNEL = "__dualsub_rpc_8f3ad7c1b2e94__";
  var SENDER = "isolated";
  var RPC_PEER = "main";

  /* ---- 站点适配器 ----
   * 当前页属于哪个站点，全靠这一个查询。播放器/视频选择器、要隐藏的原生
   * 字幕容器、字幕格式、轨是否滚动重发都从这里取，下游不出现站点分支。
   * 未支持站点 → null，脚本本不该被注入，这里只做防御。
   */
  var SITE = Core.siteAdapterFor(location.hostname);
  if (!SITE) {
    console.warn("[dualsub] 未支持的站点，isolated.js 退出:", location.hostname);
    return;
  }

  // ---- 配置 ----
  var STORAGE_KEY = "dualsub:" + location.origin; // 按 origin 存
  // 每个缓存 entry 使用独立 storage key；不同标签页写不同 entry 不再共享对象 RMW 覆盖。
  var CACHE_ENTRY_PREFIX = "dualsub:cache-entry-v90:";
  var CACHE_MAX_ENTRIES = 800;
  var DEFAULT_CONFIG = Core.DEFAULT_CONFIG;

  // 跨 clip 的全局 in-flight 翻译请求上限（每个内容脚本实例一个信号量）。
  // 滑动窗口预取(planPrefetch)会让当前/下一个/下下个… clip 几乎同时各发起一次
  // translateContextBlock（一个 block = 一次请求）。若不封顶，瞬时并发可达窗口深度
  // → 网关 429 → 退避 → 反而更卡。这里把所有 clip 的请求收敛到一个全局上限下排队，
  // 在 cap 内仍尽量保持最大领先，但绝不冲垮网关。可被 config.globalConcurrency 覆盖。
  var GLOBAL_INFLIGHT_DEFAULT = 4;
  var gateMax = GLOBAL_INFLIGHT_DEFAULT; // 当前 gate 的配置上限（cap 会随 429/超时自适应回缩，故单独记配置值）
  var globalGate = Core.makeAdaptiveGate({ max: GLOBAL_INFLIGHT_DEFAULT, min: 1 });

  /** 按配置（重）建自适应 gate；仅当配置上限变了才换，避免丢弃在途令牌（cap 自适应不触发重建） */
  function ensureGate() {
    var want = parseInt(config.globalConcurrency, 10);
    if (!Number.isFinite(want) || want < 1) want = GLOBAL_INFLIGHT_DEFAULT;
    if (!globalGate || gateMax !== want) {
      gateMax = want;
      globalGate = Core.makeAdaptiveGate({ max: want, min: 1 });
    }
    return globalGate;
  }

  var config = Object.assign({}, DEFAULT_CONFIG);

  // ---- 运行状态 ----
  var state = {
    videoId: null,
    tracks: [], // main.js 推来的轨道清单
    activeTrack: null, // 当前选中的轨道
    cues: [], // 最终原文 cue（由 timelineSnapshot 的 token spans 唯一重建）
    sourceTimeline: null, // 当前轨唯一 canonical token 流；fallback/semantic/renderer/SRT 共享
    timelineSnapshot: null, // 不可变 TimelineSnapshot；所有译文提交均生成新 revision
    segmentationMode: "block", // 连续源 cue block 整体翻译，双语同步换屏
    timelineEpoch: 0, // 每次整轨切换递增，拒绝旧异步翻译结果写入新分段
    requestGeneration: 0, // 视频/轨道/翻译身份变化即递增；所有异步副作用都必须持有同代快照
    requestControllers: [], // 当前代在途 fetch；身份失效时主动 abort，而非只拒绝迟到写入
    translationInflight: {}, // 完整缓存身份 -> Promise；semantic/实时/seek 共享同一个请求
    cacheWriteChain: Promise.resolve(), // chrome.storage read-modify-write 串行化，防并发覆盖
    clips: [], // 按 cue 边界切的 clip
    cueMap: [], // 全局 cue 下标 -> {clipIdx,cueIdx}（cueClipIndexMap 建表）
    // 每个 block 直接产出 [{srcStart,srcEnd,originalText,translation,startMs,endMs}]。
    clipUnits: {}, // clipIndex -> 渲染单元数组（成功翻译才有；缺失=未翻/翻译中→回退显原文）
    renderUnits: [], // 全局渲染时间轴（各 clip 的渲染单元按 start 升序拼接）。findCueIndexAt 在此上查当前行
    clipState: {}, // clipIndex -> 'pending'|'done'|'error'|'failed'（error=可重试；failed=达 maxFails 终态）
    clipBackoff: {}, // clipIndex -> backoff 控制器（失败退避）
    clipRevived: {}, // clipIndex -> 已用掉「用户播到此处」的那一次复活机会（见 translateClip）
    clipInflight: {}, // clipIndex -> bool：translateClip 进行中（重入互斥，防同 clip 并发）
    // 轨道稳定身份 -> true：内容级检测判定为中文源、已决定不介入的轨。
    // 必须持久于 resetForNewVideo()，否则 activeTrack 被置 null 后 onManifest
    // 下一轮轮询又会重新选中并重拉同一条轨（实测 10 轮轮询 fetch 10 次）。
    // 键用 code|languageCode|kind（同 manifestIdentity 的约定）而不是 URL：
    // YouTube timedtext URL 带会轮换的 pot 签名参数，用 URL 做键会在签名刷新后
    // miss，退化回每轮重拉。切视频时清空（见 changedVideo 分支）。
    skippedChineseTracks: {},
    retryTimer: null, // 后台失败重试调度器 id（第2层；只在有 error clip 时活跃）
    renderer: null, // 叠加层 DOM
    videoEl: null,
    fontObserver: null, // ResizeObserver：观察播放器高度变化，同比缩放字号（全屏放大）
    // ---- 运行循环 / 生命周期（低配机占用优化）----
    renderTimer: null, // 仅无帧回调 API 时的兜底 setInterval id
    renderFrameHandle: null, // requestVideoFrameCallback / rAF 句柄
    trackRetryTimer: null,   // 轨道加载重试定时器
    accessError: null, // 当前接口已拒绝请求。保存设置后允许再次尝试。
    trackFailure: null,      // 重试用尽后的失败原因,供 popup 显示
    renderDriver: null, // "vfc" | "raf" | "interval"，决定用哪个 cancel
    prefetchTimer: null, // 预取定时器 id（与渲染解耦、降频）
    seekTimer: null, // seek 防抖定时器 id
    listeners: [], // 已绑定的监听器 [{target,type,fn}]，teardown 时统一解绑
    lastHitCueIdx: -1, // 上次命中的全局 cue 下标（findCueIndexAt 的 O(1) 提示）
    lastPrefetchMs: -1e9, // 上次 prefetch 的播放位置（节流）
    currentClipIdx: 0, // 当前播放位置所在 clip（重试调度按距离排优先级）
    prefetchBatch: null, // 标记最近一次强制预取，防止旧窗口的延迟回调重新入队
    seeking: false, // 进度条拖动中（防抖期间不渲染/不预取目标外位置）
    waitPausedByUs: false,
    waitPausedVideo: null, // 暂停所有权只属于真正被 pause 成功的元素，不随 DOM 查询漂移
    waitPausedAt: null, // 等待起点，与是否由扩展暂停（waitPausedByUs）独立
    waitTimer: null,
    firstClipReady: false,
    pendingTrackWait: false,
    waitGateClipIdx: 0,
    userPlayIntentAt: null,
    waitPauseHoldTimer: null,
    clipLatencyEwma: null, // 单 clip 翻译请求延迟 EWMA（recordClipLatency 采样）
    apiUsage: createApiUsage(),
    cacheWriteSeq: 0,
    srtJob: null,
    // MAIN world 与页面同权，事件 sender 字符串不是认证。首次通过 URL/video/track
    // 严格绑定的清单会锁定本视频轨道身份，后续只允许同身份刷新签名 URL。
    manifestIdentity: null,
  };


  function beginRuntimeRequest() {
    var controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    var context = { generation: state.requestGeneration, controller: controller };
    state.requestControllers.push(context);
    return context;
  }

  function endRuntimeRequest(context) {
    if (!context) return;
    var next = [];
    for (var i = 0; i < state.requestControllers.length; i++) {
      if (state.requestControllers[i] !== context) next.push(state.requestControllers[i]);
    }
    state.requestControllers = next;
  }

  function isRuntimeRequestCurrent(context) {
    return !!config.enabled && !!context && context.generation === state.requestGeneration &&
      !(context.controller && context.controller.signal && context.controller.signal.aborted);
  }

  // 区间换入时无条件废弃全部在途请求。曾考虑按源文本指纹保留区间外的在途请求
  // （每次换入砍掉约 2 个），但那需要同时绕过 requestGeneration 失效判定，而这个
  // epoch 不变量是防止旧断句译文错写进新时间轴的唯一保障 —— 收益(每 120s 省 1-2 次
  // 请求)远小于风险，故保持全砍。
  function invalidateRuntimeRequests() {
    if (state.srtJob && (state.srtJob.status === "running" || state.srtJob.status === "cancelling")) {
      state.srtJob.cancelRequested = true;
      state.srtJob.status = "cancelled";
      state.srtJob.error = "运行时身份已变化";
    }
    state.requestGeneration++;
    var active = state.requestControllers.slice();
    state.requestControllers = [];
    for (var i = 0; i < active.length; i++) {
      try { if (active[i].controller) active[i].controller.abort(); } catch (e) {}
    }
    state.clipInflight = {};
    state.translationInflight = {};
  }

  function runtimeAbortError() {
    var error = new Error("runtime request superseded");
    error.name = "AbortError";
    return error;
  }

  // 保底渲染节拍(ms)。与帧回调并存 —— 帧回调给精度,它给活性
  // (rVFC 只在合成新帧时触发,无媒体源/缓冲/暂停时不产帧)。见 startRenderLoop。
  var PREFETCH_INTERVAL_MS = 1000;
  var RENDER_FALLBACK_INTERVAL_MS = 250;

  // 字幕轨加载失败后的重试节奏。YouTube 在限流/降级时会返回 200 + 合法 JSON
  // 但 events 为空,解析出 0 条 cue —— 这是**瞬态**故障,重试通常就拿到真轨。
  // 递增间隔避免在真的持续故障时打死端点;用尽后才向用户报错。
  var TRACK_RETRY_DELAYS_MS = [800, 2000, 5000];
  var SEEK_SETTLE_MS = 350; // seek 停稳多少 ms 后才翻目标 clip
  var RETRY_INTERVAL_MS = 3000; // 失败 clip 后台重试调度节拍（第2层）
  // 首块等待的硬上限（毫秒）：翻译故障/端点异常时视频不能永远卡在 0:00。
  // 后台重试不受影响，译文迟到照样上屏；cap 只用于解死锁，正常慢块（实测最慢 23.6s）不触发。
  var FIRST_WAIT_HARD_CAP_MS = 30000;

  /* =====================================================
   * 配置存取
   * ===================================================== */
  function loadConfig() {
    return new Promise(function (resolve) {
      try {
        chrome.storage.local.get([STORAGE_KEY], function (res) {
          var saved = res && res[STORAGE_KEY];
          if (saved && typeof saved === "object") {
            // 平滑迁移旧配置（布尔 stroke/shadow → 新 strokeWidth/shadowStrength），老配置不炸
            config = Object.assign({}, DEFAULT_CONFIG, Core.migrateConfig(saved));
          }
          resolve(config);
        });
      } catch (e) {
        resolve(config);
      }
    });
  }

  function saveConfig() {
    try {
      var obj = {};
      obj[STORAGE_KEY] = config;
      chrome.storage.local.set(obj);
    } catch (e) {}
  }

  /* =====================================================
   * 翻译持久缓存（chrome.storage.local，按 clip 维度）
   * key = videoId|轨道code|targetLang|model|clipStartMs
   * 命中直接用不重翻；写入时 LRU 裁剪防配额溢出。
   * ===================================================== */
  // v0.5.2：JSON3 词级时间可用时，先做严格词流等价的句子/从句恢复。
  // 所有失败都整轨回落，绝不把模型改写或半段边界混进字幕时间轴。
  /**
   * 请求延迟采样（供 planPrefetch 自适应预取深度）。
   *
   * 为什么要有它：模型单请求延迟方差极大（flash-lite ~5s，推理模型 20-35s），
   * 预取深度若固定 3，一个 clip 播放期 ~29s 时，翻译领先播放的余量 =
   * 3×29s − 请求延迟。延迟 25s+ 时余量只剩 4s —— 任何一次慢请求播放就追上翻译，
   * 屏幕出现「翻译中」。深度必须跟实测延迟走，而不是拍脑袋定死。
   *
   * 样本来源：loadOrTranslateClip 的真实网络请求（不含缓存命中）。EWMA 平滑
   * （α=0.3）抗单次抖动；冷启动无样本时用保守默认 20000ms（宁深勿浅）。
   */
  var CLIP_LATENCY_EWMA_ALPHA = 0.3;
  var CLIP_LATENCY_DEFAULT_MS = 20000;

  function recordClipLatency(ms) {
    var v = Number(ms);
    if (!Number.isFinite(v) || v <= 0) return;
    state.clipLatencyEwma = state.clipLatencyEwma == null
      ? v
      : Math.round(state.clipLatencyEwma * (1 - CLIP_LATENCY_EWMA_ALPHA) + v * CLIP_LATENCY_EWMA_ALPHA);
  }

  function currentClipLatencyMs() {
    return state.clipLatencyEwma != null ? state.clipLatencyEwma : CLIP_LATENCY_DEFAULT_MS;
  }

  function usageTotals() {
    return { promptTokens: 0, completionTokens: 0, totalTokens: 0, reasoningTokens: 0,
      requests: 0, knownRequests: 0, unknownRequests: 0,
      reported: { promptTokens: 0, completionTokens: 0, totalTokens: 0, reasoningTokens: 0 }, cacheTokens: {} };
  }

  function createApiUsage() {
    var usage = usageTotals();
    usage.phases = {};
    ["plan", "translation", "repair", "retry"].forEach(function (phase) {
      usage.phases[phase] = usageTotals();
    });
    return usage;
  }

  function usageToken(value) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
  }

  function recordApiUsage(usage, phase) {
    usage = usage && typeof usage === "object" ? usage : {};
    var prompt = usageToken(usage.prompt_tokens != null ? usage.prompt_tokens : usage.input_tokens);
    var completion = usageToken(usage.completion_tokens != null ? usage.completion_tokens : usage.output_tokens);
    var total = usageToken(usage.total_tokens);
    if (total == null && prompt != null && completion != null) total = prompt + completion;
    var details = usage.completion_tokens_details || usage.output_tokens_details || {};
    var reasoning = usageToken(details.reasoning_tokens);
    var cacheFields = {};
    // 按供应商原字段保留，不把不同口径的缓存 token 相加，也不把缺失补成零。
    ["prompt_tokens_details.cached_tokens", "input_tokens_details.cached_tokens", "prompt_cache_hit_tokens",
      "prompt_cache_miss_tokens", "cache_read_input_tokens", "cache_creation_input_tokens",
      "cache_creation.ephemeral_5m_input_tokens", "cache_creation.ephemeral_1h_input_tokens"].forEach(function (field) {
      var value = usage;
      field.split(".").forEach(function (part) { value = value && typeof value === "object" ? value[part] : undefined; });
      value = usageToken(value);
      if (value != null) cacheFields[field] = value;
    });
    // 兼容旧 Core 的无阶段回调；新 Core 每个成功 HTTP 响应只回调一次。
    if (["plan", "translation", "repair", "retry"].indexOf(phase) === -1) phase = "translation";
    [state.apiUsage, state.apiUsage.phases[phase]].forEach(function (target) {
      var fields = { promptTokens: prompt, completionTokens: completion, totalTokens: total, reasoningTokens: reasoning };
      Object.keys(fields).forEach(function (field) {
        if (fields[field] == null) return;
        target[field] += fields[field];
        target.reported[field]++;
      });
      target.requests++;
      target[total == null ? "unknownRequests" : "knownRequests"]++;
      Object.keys(cacheFields).forEach(function (field) {
        var counter = target.cacheTokens[field] || (target.cacheTokens[field] = { tokens: 0, requests: 0 });
        counter.tokens += cacheFields[field];
        counter.requests++;
      });
    });
  }

  function commitPendingUsage(context, pendingUsage) {
    var receipts = pendingUsage.splice(0); // 拒绝的回执也要丢弃，不能在重新启用后再结算。
    if (!isRuntimeRequestCurrent(context)) return false;
    receipts.forEach(function (receipt) { recordApiUsage(receipt.usage, receipt.phase); });
    return true;
  }

  function storageGet(keys) {
    return new Promise(function (resolve) {
      try { chrome.storage.local.get(keys, function (res) { resolve(res && typeof res === "object" ? res : {}); }); }
      catch (_) { resolve({}); }
    });
  }

  function storageSet(obj) {
    return new Promise(function (resolve) {
      try { chrome.storage.local.set(obj, resolve); } catch (_) { resolve(); }
    });
  }

  function storageRemove(keys) {
    return new Promise(function (resolve) {
      try { chrome.storage.local.remove(keys, resolve); } catch (_) { resolve(); }
    });
  }

  function entryStorageKey(prefix, key) { return prefix + String(key || ""); }

  async function readEntry(prefix, key) {
    var storageKey = entryStorageKey(prefix, key);
    var values = await storageGet([storageKey]);
    var entry = values[storageKey];
    return entry && typeof entry === "object" ? entry : null;
  }

  async function pruneEntryNamespace(prefix, maxEntries) {
    var all = await storageGet(null);
    var entries = Object.keys(all).filter(function (key) { return key.indexOf(prefix) === 0; }).map(function (key) {
      var entry = all[key] || {};
      return { key: key, t: Number(entry.t) || 0, seq: Number(String(entry._writeMarker || "").split(":")[1]) || 0 };
    }).sort(function (a, b) { return b.t - a.t || b.seq - a.seq; });
    var stale = entries.slice(Math.max(0, Number(maxEntries) || 0)).map(function (item) { return item.key; });
    if (!stale.length || !chrome.storage.local.remove) return;
    await new Promise(function (resolve) { try { chrome.storage.local.remove(stale, resolve); } catch (_) { resolve(); } });
  }

  async function removeEntryIfCurrentWrite(storageKey, marker) {
    var current = await storageGet([storageKey]);
    if (current[storageKey] && current[storageKey]._writeMarker === marker) await storageRemove([storageKey]);
  }

  function serializeCacheMutation(mutate) {
    var task = state.cacheWriteChain.then(mutate);
    state.cacheWriteChain = task.catch(function (err) { console.warn("[dualsub] cache mutation failed:", err); });
    return task;
  }

  function scheduleEntryPrune(prefix, maxEntries) {
    if (!state.entryPruneTimers) state.entryPruneTimers = {};
    // Storage callbacks arrive on separate event-loop turns. Batch a short burst
    // without continually postponing capacity enforcement under sustained writes.
    if (state.entryPruneTimers[prefix] != null) return;
    state.entryPruneTimers[prefix] = setTimeout(function () {
      delete state.entryPruneTimers[prefix];
      serializeCacheMutation(function () {
        return pruneEntryNamespace(prefix, maxEntries);
      });
    }, 100);
  }

  function writeEntry(prefix, key, value, maxEntries, generation, isAccepted) {
    return serializeCacheMutation(function () {
      return writeEntryNow(prefix, key, value, maxEntries, generation, isAccepted);
    });
  }

  async function writeEntryNow(prefix, key, value, maxEntries, generation, isAccepted) {
    if (generation != null && (generation !== state.requestGeneration || !config.enabled)) return false;
    if (isAccepted && !isAccepted()) return false;
    var storageKey = entryStorageKey(prefix, key);
    var marker = String(generation == null ? "free" : generation) + ":" + (++state.cacheWriteSeq) + ":" + Date.now();
    var obj = {}; obj[storageKey] = Object.assign({ t: Date.now(), _writeMarker: marker }, value);
    await storageSet(obj);
    if ((generation != null && (generation !== state.requestGeneration || !config.enabled)) || (isAccepted && !isAccepted())) {
      await removeEntryIfCurrentWrite(storageKey, marker);
      return false;
    }
    scheduleEntryPrune(prefix, maxEntries);
    return true;
  }

  function clipCueFingerprint(clip) {
    return Core.hashCacheIdentity(clip && clip.previousSpeech || "") + "|" + (clip && clip.cues || []).map(function (cue) {
      // 同一显示行可能来自不同原始切口。缓存和换代继承都应跟随送译使用的边界。
      var spans = (cue.tokens || []).map(function (t) {
        return [t.start, t.end, t.sentenceEnd ? 1 : 0, t.sourceCueEnd ? 1 : 0].join(",");
      });
      return [cue.start, cue.end, String(cue.content || "").replace(/\s+/g, " ").trim(), Core.hashCacheIdentity(spans.join(";"))].join(":");
    }).join("~");
  }

  function translationIdentitySnapshot() {
    return {
      apiBaseUrl: config.apiBaseUrl, apiMode: config.apiMode,
      apiKey: config.apiKey,
      apiModel: config.apiModel,
      targetLang: config.targetLang,
      systemPrompt: config.systemPrompt || "",
      reasoningEffort: config.reasoningEffort,
      maxLineChars: config.maxLineChars,
    };
  }

  function clipCacheKey(clip, segmentationMode, identity) {
    identity = identity || translationIdentitySnapshot();
    return Core.makeCacheKey({
      videoId: state.videoId,
      trackCode: state.activeTrack ? state.activeTrack.code : "",
      targetLang: identity.targetLang,
      apiModel: identity.apiModel,
      apiBaseUrl: identity.apiBaseUrl, apiMode: identity.apiMode,
      systemPrompt: identity.systemPrompt || "",
      reasoningEffort: identity.reasoningEffort,
      maxLineChars: identity.maxLineChars,
      contractVersion: Core.BLOCK_CONTRACT_VERSION,
      segmentationMode: segmentationMode || state.segmentationMode,
      clipStartMs: clip.startMs,
      cueFingerprint: clipCueFingerprint(clip),
    });
  }

  function readCacheEntry(key) { return readEntry(CACHE_ENTRY_PREFIX, key); }


  var CHANNEL_OUT = "__dualsub_main_to_iso_9f47c2ae51d8__"; // 与 main.js 约定的出站通道
  /** isolated.js → main.js 的单行回执通道（manifest-ack 等） */
  function sendToPeer(subject, content) {
    try {
      var detail = { sender: SENDER, receiver: RPC_PEER, subject: subject, content: content };
      window.dispatchEvent(new CustomEvent(CHANNEL_OUT, { detail: detail }));
    } catch (e) {
      // 通道异常只影响重发节流，不致命
    }
  }

  /* =====================================================
   * RPC：接收 main.js 的轨道清单
   * ===================================================== */
  window.addEventListener(CHANNEL, function (ev) {
    var detail = ev && ev.detail;
    // sender/receiver 只用于路由，不是认证：MAIN world 与页面脚本同权，所有 content 均不可信。
    if (!detail || detail.sender !== RPC_PEER || detail.receiver !== SENDER || detail.subject !== "update-manifest") return;
    onManifest(detail.content);
  });

  function currentPageVideoId() {
    try {
      // 每帧仍读地址；仅在完整 URL 变化时重建 URL/查询参数对象，空 id 也缓存。
      var href = location.href;
      if (state.pageHref !== href) {
        state.pageId = Core.pageVideoId(href) || "";
        state.pageHref = href;
      }
      return state.pageId;
    } catch (e) { return ""; }
  }

  function manifestIdentity(manifest) {
    return manifest.videoId + "|" + manifest.files.map(trackIdentity).join("\x1e");
  }

  // 单条轨的稳定身份：不含 URL，因为 YouTube timedtext URL 带会轮换的 pot 签名。
  // 与 manifestIdentity 共用同一组字段，避免两处对「轨道身份」有不同定义。
  function trackIdentity(track) {
    return [track.code, track.languageCode, track.kind].join("\x1f");
  }

  function onManifest(content) {
    var pageVideoId = currentPageVideoId();
    var reason = {};
    var manifest = Core.validateTrackManifest(content, { expectedVideoId: pageVideoId, rejectReason: reason });
    if (!manifest) {
      console.warn("[dualsub] rejected subtitle manifest: " + (reason.msg || "unknown"));
      return;
    }
    var nextIdentity = manifestIdentity(manifest);
    if (state.videoId === manifest.videoId && state.manifestIdentity && state.manifestIdentity !== nextIdentity) {
      console.warn("[dualsub] rejected track-identity mutation for active video");
      return;
    }
    var changedVideo = manifest.videoId !== state.videoId;
    state.videoId = manifest.videoId;
    state.tracks = manifest.files;
    if (changedVideo) {
      // 切换视频：清空所有缓存与渲染，并锁定当前页面实际视频的轨道身份。
      resetForNewVideo();
      // 中文源判定按视频作用域失效：清在这里而不是 resetForNewVideo() 里，
      // 因为跳过中文轨时也会调 resetForNewVideo()，在那里清等于自己擦掉刚记下的结论
      // → 又变回每轮重拉。
      state.skippedChineseTracks = {};
      state.manifestIdentity = nextIdentity;
    } else if (!state.manifestIdentity) {
      state.manifestIdentity = nextIdentity;
    }

    // 通知 popup 轨道清单已更新（popup 打开时用于填充源语言下拉）
    notifyPopupTracks();

    if (!config.enabled) return;
    var track = pickTrack(state.tracks, config.sourceLang);
    // 已判定为中文源的轨：当作「无可用轨」。pickTrack 仍会选中它（元数据看着不是中文），
    // 不在这里短路的话每轮轮询都会重拉整轨。
    if (track && state.skippedChineseTracks[trackIdentity(track)]) track = null;
    if (!track) {
      // 无可用轨 / 中文源被跳过：清渲染，避免上一视频字幕残留
      if (state.activeTrack || state.renderUnits.length || state.cues.length) {
        resetForNewVideo();
      }
      // 只有语言元数据时可开始等待，但绝不把预选结果交给下载路径。
      if (!state.pendingTrackWait && SITE.id === "youtube" && state.tracks.some(function (t) { return t.pending; })) {
        var language = pickTrack(state.tracks.map(function (t) {
          return { code: t.code, kind: t.kind, languageCode: t.languageCode };
        }), config.sourceLang);
        if (language && !state.skippedChineseTracks[trackIdentity(language)]) {
          resetTrackWait(true);
          state.pendingTrackWait = state.waitPausedAt != null;
        }
      }
      return;
    }
    if (state.activeTrack && state.activeTrack.url === track.url) {
      return; // 已经在用这条轨道且已加载
    }
    switchTrack(track);
  }

  function switchTrack(track) {
    if (!track || !track.url) return;
    var firstTrack = !state.activeTrack && state.videoId;
    var refreshing = state.activeTrack && !state.clips.length && trackIdentity(track) === trackIdentity(state.activeTrack);
    invalidateRuntimeRequests();
    state.timelineEpoch++;
    clearTrackRetryTimer();
    state.trackFailure = null;
    state.activeTrack = track;
    state.cues = [];
    state.sourceTimeline = null;
    state.timelineSnapshot = null;
    state.clips = [];
    state.cueMap = [];
    state.clipUnits = {};
    state.renderUnits = [];
    state.clipState = {};
    state.clipBackoff = {};
    state.clipRevived = {};
    state.clipInflight = {};
    state.lastHitCueIdx = -1;
    clearRenderer();
    if (!refreshing && !state.pendingTrackWait) resetTrackWait(firstTrack);
    state.pendingTrackWait = false;
    loadTrack(track);
  }

  function resetTrackWait(firstTrack) {
    // 换签和空轨重试不重置首译等待，也不夺回已手动放行的播放权。
    if (state.waitPausedAt != null) releaseWaitPause();
    state.firstClipReady = false;
    if (firstTrack && SITE.id === "youtube" && config.enabled && config.waitForFirstTranslation &&
        config.apiBaseUrl && config.apiKey && config.apiModel && !state.accessError && !document.hidden && !playerShowingAd(playerEl())) {
      var v = videoEl();
      if (v && !v.ended) {
        bindVideo();
        // 有轨道但尚无时间轴。下载、解析和首译共用一个截止时间。
        beginWait(-1);
      }
    }
  }

  function resetForNewVideo() {
    state.pendingTrackWait = false;
    invalidateRuntimeRequests();
    state.timelineEpoch++;
    state.activeTrack = null;
    state.cues = [];
    state.sourceTimeline = null;
    state.timelineSnapshot = null;
    state.clips = [];
    state.cueMap = [];
    state.clipUnits = {};
    state.renderUnits = [];
    state.clipState = {};
    state.clipInflight = {};
    state.lastHitCueIdx = -1;
    state.lastPrefetchMs = -1e9;
    clearTrackRetryTimer();
    state.trackFailure = null;
    restoreNativeCaptions();
    clearRenderer();
    if (state.waitPausedAt != null) releaseWaitPause();
  }


  // 选轨是纯函数，实现在 core.js（可被单测直接调用）。此前它住在这里，测试只能用
  // 正则断言源码文本 —— 于是 auto 判据本身是错的时候门禁依然全绿（实测 3teflb1QNN4
  // 仍选中西语轨）。行为断言比源码断言可靠，所以逻辑搬到可测的层。
  function pickTrack(tracks, sourceLang) {
    return Core.pickTrack(tracks, sourceLang);
  }

  /* =====================================================
   * 拉取 + 解析 + 切 clip
   * ===================================================== */
  // 仅在连续空轨后尝试一次桌面版「显示文字稿」。只接受当前视频、
  // 原语言、播放器选轨以及面板跳转时间相互匹配的完整行。无逐词时间。
  var EXPANDED_PANEL = 'ytd-engagement-panel-section-list-renderer[visibility="ENGAGEMENT_PANEL_VISIBILITY_EXPANDED"]';
  // YouTube 可能根据浏览器首选语言提供文字稿，即使 CC 已经切回原声语言。
  // 只在本机检查文字稿。语言不明时保留原轨重试，不发送未经核实的内容。
  async function checkedTranscript(cues, track) {
    if (!cues.length) return [];
    var text = cues.map(function (cue) { return cue.content; }).join("\n");
    var expected = track.languageCode.split("-")[0].toLowerCase();
    async function languageOf(sample) {
      var result = await chrome.i18n.detectLanguage(sample);
      var primary = result?.languages?.[0]?.language;
      return result?.isReliable && primary && primary !== "und" ? primary.split("-")[0].toLowerCase() : null;
    }
    var languages = [await languageOf(text.slice(0, 8192))];
    // 长篇日文可能整体判为不可靠。取互不重叠的首尾两段，均确认同一源语言才采用。
    if (!languages[0] && text.length >= 1024) {
      languages = await Promise.all([languageOf(text.slice(0, 512)), languageOf(text.slice(-512))]);
    }
    if (languages.some(function (lang) { return lang && lang !== expected; })) {
      return [];
    }
    if (languages.includes(null)) {
      return [];
    }
    return cues;
  }

  function readPeer(subject, payload) {
    var reply = null;
    function receive(ev) {
      var d = ev.detail;
      if (d?.sender === RPC_PEER && d.receiver === SENDER && d.subject === subject) reply = d.content;
    }
    // CustomEvent 同步往返。只在本次调用内监听，拒收迟到的结果。
    window.addEventListener(CHANNEL, receive);
    try { sendToPeer(subject, payload); }
    finally { window.removeEventListener(CHANNEL, receive); }
    return reply;
  }

  function transcriptCues(panel, track, videoId, rows) {
    var timing = readPeer("transcript-timing", { videoId: videoId });
    if (["no-selected-track", "translated-track"].includes(timing?.failure)) {
      return [];
    }
    var duration = Math.floor(videoEl()?.duration * 1000);
    if (!Number.isSafeInteger(duration) || duration <= 0 || timing?.videoId !== videoId ||
        !Array.isArray(timing.starts) || timing.starts.length !== rows.length ||
        panel.querySelector('input[type="search"], input[role="searchbox"]')?.value) return [];
    if (timing.languageCode !== track.languageCode || timing.kind !== track.kind) {
      return [];
    }
    var cues = [], size = 0;
    for (var i = 0; i < rows.length; i++) {
      var text = rows[i].querySelector(".ytAttributedStringHost")?.textContent.trim();
      var start = timing.starts[i];
      var end = i + 1 < rows.length ? timing.starts[i + 1] : duration;
      if (!text || text.length > 4096 || (size += text.length) > 1500000 ||
          !Number.isSafeInteger(start) || start < 0 || start >= end || start >= duration) return [];
      cues.push({ start: start, end: end, duration: end - start, content: text });
    }
    return cues;
  }

  async function recoverTranscript(track, current, recovery, retryAt) {
    var videoId = state.videoId;
    var watch = document.querySelector("#movie_player")?.closest("ytd-watch-flexy");
    if (!watch || watch.getAttribute("video-id") !== videoId || currentPageVideoId() !== videoId) return [];
    if (state.tracks.some(function (t) { return t.kind === "asr" && t.languageCode.split("-")[0] !== track.languageCode.split("-")[0]; })) return [];
    var panel = watch.querySelector(EXPANDED_PANEL);
    var owned = !panel;
    var button = watch.querySelector("ytd-video-description-transcript-section-renderer button");
    if (owned && (!button || button.disabled)) return [];
    function isTranscript(node) {
      return node.getAttribute?.("target-id") === "engagement-panel-searchable-transcript" ||
        !!node.querySelector("transcript-segment-view-model");
    }
    if (panel && !isTranscript(panel)) return [];
    // 用户在面板上操作后立即交还控制权，用户本来就打开的面板也不收起。
    // 入口可能比轨道清单晚到。只有真正开始读面板以后才消耗这次恢复机会。
    recovery.started = true;
    var touched = false;
    function onInput(e) {
      if (e.isTrusted && e.target?.closest?.(EXPANDED_PANEL)) touched = true;
    }
    document.addEventListener("pointerdown", onInput, true);
    document.addEventListener("keydown", onInput, true);
    document.addEventListener("wheel", onInput, { capture: true, passive: true });
    try {
      if (owned) button.click();
      // 章节的 DOM 行数可能先稳定，MAIN 里的跳转数据、选轨和行文本稍后才就绪。
      // 在原有预算内比较两份通过校验的快照，避免一次空读耗尽唯一的面板机会。
      function snapshot() {
        var rows = panel.querySelectorAll("transcript-segment-view-model");
        return rows.length && rows.length <= 12000 ? transcriptCues(panel, track, videoId, rows) : [];
      }
      function sameCues(a, b) {
        return a.length && a.length === b.length && a.every(function (cue, i) {
          return cue.start === b[i].start && cue.end === b[i].end && cue.content === b[i].content;
        });
      }
      function stillCurrent() {
        return !touched && current() && currentPageVideoId() === videoId && watch.getAttribute("video-id") === videoId &&
          document.querySelector("#movie_player")?.closest("ytd-watch-flexy") === watch;
      }
      var previous = [], rejected = [];
      for (var n = 0; n < 32; n++) {
        await new Promise(function (resolve) { setTimeout(resolve, 150); });
        if (!stillCurrent()) return [];
        var active = watch.querySelector(EXPANDED_PANEL);
        if (panel && panel !== active) return [];
        if (!active) continue;
        panel = active;
        var cues = snapshot();
        if (sameCues(cues, previous) && !sameCues(cues, rejected)) {
          var checked = await checkedTranscript(cues, track);
          if (!stillCurrent() || panel !== watch.querySelector(EXPANDED_PANEL)) return [];
          // 语言识别是异步的，期间同一面板也可能切换语言或补齐章节。
          if (checked.length && sameCues(cues, snapshot())) return checked;
          // 同一份不可信文本不反复检测；等面板换成新的内容再验证。
          if (!checked.length) rejected = cues;
          previous = [];
        } else {
          previous = cues;
        }
        // 已有行却始终无法核对，或正文仍是被拒绝的那一份：到原轨重试点就交还。
        // 空面板仍可加载；刚出现的有效快照要等下一轮复核。末次请求保留全部 32 轮。
        if (retryAt != null && performance.now() >= retryAt &&
            (sameCues(cues, rejected) || (!cues.length && panel.querySelector("transcript-segment-view-model")))) return [];
      }
      return [];
    } finally {
      document.removeEventListener("pointerdown", onInput, true);
      document.removeEventListener("keydown", onInput, true);
      document.removeEventListener("wheel", onInput, true);
      if (owned && !touched && panel?.matches(EXPANDED_PANEL) && currentPageVideoId() === videoId &&
          watch.getAttribute("video-id") === videoId && panel === watch.querySelector(EXPANDED_PANEL) && isTranscript(panel)) {
        panel.querySelector("#visibility-button button")?.click();
      }
    }
  }

  async function loadTrack(track, attempt, recovery = {}) {
    var trackUrl = track && track.url;
    var transcriptRetryAt;
    attempt = attempt || 0;
    function trackRequestCurrent(context) {
      return isRuntimeRequestCurrent(context) && !!state.activeTrack && state.activeTrack.url === trackUrl;
    }
    // 轨道请求是**可重试**的:YouTube 在限流/降级时会返回 200 + 合法 JSON 但
    // events 为空(或整个响应只有 pens/wsWinStyles),解析结果就是 0 条 cue。
    // 之前这里 console.warn 后直接 return —— 一次抖动就让整条轨永久失效,
    // 用户看到的就是「没有字幕」且无从判断原因,只能手动切换轨道。
    function retryLater(reason) {
      if (attempt >= TRACK_RETRY_DELAYS_MS.length) {
        reportTrackFailure(reason);
        return;
      }
      var delay = TRACK_RETRY_DELAYS_MS[attempt];
      // 文字稿在空轨退避期间尝试，失败后只等剩余时间，不再叠加一整轮退避。
      if (transcriptRetryAt != null) delay = Math.max(0, Math.ceil(transcriptRetryAt - performance.now()));
      console.warn("[dualsub] 字幕轨加载失败(" + reason + "),第 " + (attempt + 1) + " 次重试将在 " + delay + "ms 后");
      var epochAtSchedule = state.timelineEpoch;
      state.trackRetryTimer = setTimeout(function () {
        state.trackRetryTimer = null;
        if (epochAtSchedule !== state.timelineEpoch) return;
        if (!state.activeTrack || state.activeTrack.url !== trackUrl) return;
        loadTrack(track, attempt + 1, recovery);
      }, delay);
    }
    clearTrackRetryTimer();
    var requestContext = beginRuntimeRequest();
    try {
      var resp = await fetch(track.url, {
        credentials: "omit",
        signal: requestContext.controller ? requestContext.controller.signal : undefined,
      });
      if (!trackRequestCurrent(requestContext)) return;
      if (!resp.ok) {
        endRuntimeRequest(requestContext);
        requestContext = null;
        retryLater("HTTP " + resp.status);
        return;
      }
      var text = await resp.text();
      if (!trackRequestCurrent(requestContext)) return;
      var cues = Core.cleanupCues(Core.parseSubtitleText(text));
      if (!cues.length && SITE.id === "youtube" && attempt >= 1 && !recovery.started && !text.trim()) {
        var expectedVideo = state.videoId;
        if (attempt < TRACK_RETRY_DELAYS_MS.length) transcriptRetryAt = performance.now() + TRACK_RETRY_DELAYS_MS[attempt];
        var recovered = await recoverTranscript(track, function () { return trackRequestCurrent(requestContext); }, recovery, transcriptRetryAt);
        if (!trackRequestCurrent(requestContext) || currentPageVideoId() !== expectedVideo) return;
        cues = Core.cleanupCues(recovered);
        if (cues.length) console.info("[dualsub] 使用 YouTube 文字稿，行数", cues.length);
      }
      endRuntimeRequest(requestContext);
      requestContext = null;
      if (!cues.length) {
        // 200 + 合法 JSON 但没有任何字幕内容 —— 典型的限流/降级响应,重试通常能拿到真轨
        retryLater("轨道为空");
        return;
      }
      // 内容级中文检测：轨道元数据判不出来的中文轨在这里拦下。
      //
      // pickTrack 只能看语言码，而真实中文轨常常码不对（上传者选错标成 en、
      // YouTube 未识别给 und、搬运号轨名写中文但码是 en）。那些轨会一路走到这里，
      // 然后被送去把中文「翻译」成中文 —— 白烧 API 钱且字幕被重排得更差。
      //
      // 拦点放在解析后而非 pickTrack 内：判据需要真实 cue 文本，选轨阶段
      // 只有 URL 还没有内容。这里是内容第一次可得、且翻译尚未启动的位置。
      // 走 resetForNewVideo() 复用「无可用轨」那条既有清理路径（会
      // restoreNativeCaptions() 让原生字幕照常显示），不新增第二条隐身路径。
      //
      // 必须记住判定结果（skippedChineseTracks）：resetForNewVideo() 会把
      // activeTrack 置 null，而 pickTrack 仍会选中这条轨（它的元数据看着是 en），
      // 于是 onManifest 下一轮轮询看到「无活动轨」又重新 switchTrack 同一条轨。
      // 实测不记住的话 10 轮轮询 fetch 10 次 —— 每次轮询重拉整轨，
      // 既费流量又反复重跑检测。记住后同一条轨只判一次。
      if (Core.looksChineseCueList(cues)) {
        console.info("[dualsub] 源字幕内容为中文（轨道语言码 " +
          ((track && (track.languageCode || track.code)) || "未知") +
          "），本扩展不介入");
        state.skippedChineseTracks[trackIdentity(track)] = true;
        resetForNewVideo();
        return;
      }
      // 先立即建立稳定 fallback 原文时间轴；技术 cue 不翻译。语义恢复是整轨模型工作，不能阻塞首字幕。
      var sourceTimeline = Core.buildCanonicalTokenTimeline(cues);
      // maxVisualWidth 让词数上限按文本实际宽度折算：拉丁轨维持既有行为，逐字文字
      // （日/中/韩/泰）不再被 12 个"词"=12 字符切成碎屏。
      var fallbackCues = Core.resegmentCues(cues, {
        tailTrimMs: config.tailTrimMs,
        maxWords: Core.DISPLAY_UNIT_MAX_WORDS,
        maxVisualWidth: Core.SOURCE_DISPLAY_MAX_WIDTH,
        continuationMaxWords: Core.SOURCE_UNIT_MAX_WORDS,
        // 这条轨会不会滚动重发，由站点适配器声明。人工成品轨（Netflix）里
        // 重复台词是真内容，按滚动去重会吞词。
        rollingSource: SITE ? SITE.rollingSource : true,
      });

      if (!installCueTimeline(fallbackCues, "block", { sourceTimeline: sourceTimeline })) {
        retryLater("解析后无有效字幕");
        return;
      }
      state.trackFailure = null;
      // 原文立即可见；同一批连续 cue 直接整块翻译并由目标语言自然重组。
      // 不再先恢复源文 display/semantic 边界，也不要求译文逐 cue 对齐。
      } catch (e) {
      if (requestContext && !isRuntimeRequestCurrent(requestContext)) return;
      endRuntimeRequest(requestContext);
      requestContext = null;
      // fetch 抛错(断网/超时/JSON 解析失败)同样可重试,不能一次就放弃整条轨
      retryLater((e && e.name === "AbortError") ? "请求被中止" : ("网络或解析错误: " + (e && e.message || e)));
    } finally {
      endRuntimeRequest(requestContext);
    }
  }

  /**
   * 轨道彻底加载失败(重试全部用尽)。记录到 state 供 popup 显示 —— 之前只有
   * 一行 console.warn,用户无从判断是扩展坏了还是网络问题。
   */
  function reportTrackFailure(reason) {
    if (state.waitPausedAt != null) releaseWaitPause();
    state.trackFailure = { reason: String(reason || "未知原因"), at: Date.now() };
    console.warn("[dualsub] 字幕轨加载失败,重试已用尽:", state.trackFailure.reason);
    try {
      chrome.runtime.sendMessage({ type: "dualsub-track-failure", reason: state.trackFailure.reason });
    } catch (ignored) { /* popup 未打开时无接收方,忽略 */ }
  }

  function clearTrackRetryTimer() {
    if (state.trackRetryTimer) {
      clearTimeout(state.trackRetryTimer);
      state.trackRetryTimer = null;
    }
  }

  function sliceTimelineClips(cues) {
    // 新 block 翻译需要足够上下文；旧 4 条/12 秒 clip 会重新制造逐碎片翻译。
    // 用户配置仍可把块调大，但不能低于保证上下文的产品下限。
    var blockSeconds = Math.max(30, Number(config.clipSeconds) || 0);
    // 首块拆超短：放行门槛是 clip0+clip1，clip0 的素材越短，等待期越短（实测 12s→6s
    // 冷启动等待 10-25s→8-14s）。下限从 12 降到 6；用户显式配了 firstClipSeconds 则尊重。
    var firstSeconds = config.firstClipSeconds ? Math.max(6, Number(config.firstClipSeconds)) : 6;
    var maxCues = Math.min(20, Math.max(12, Math.floor(Number(config.maxCuesPerClip) || 0)));
    var maxChars = Math.max(600, Math.floor(Number(config.maxSourceCharsPerClip) || 0));
    return Core.sliceClipsByCue(cues, blockSeconds * 1000, {
      firstTargetMs: firstSeconds * 1000,
      maxCuesPerClip: maxCues,
      maxSourceChars: maxChars,
      keepSemanticGroups: false,
    });
  }

  function clipIdxAtIn(clips, ms) {
    if (!clips || !clips.length) return -1;
    for (var i = 0; i < clips.length; i++) {
      if (ms >= clips[i].startMs && ms < clips[i].endMs) return i;
      // In a cue gap, prepare the next upcoming clip rather than an unrelated last clip.
      if (ms < clips[i].startMs) return i;
    }
    return clips.length - 1;
  }

  // One acceptance rule for cache, playback and full-track progress: every source
  // token belongs to exactly one non-empty translated display unit.
  function isClipTranslationComplete(clip, units) {
    if (!clip || !Array.isArray(units) || !units.length) return false;
    var tokenCount = Core.buildCanonicalTokenTimeline(clip.cues || []).tokens.length;
    var cursor = 0;
    var valid = units.every(function (unit) {
      if (!unit || !Number.isInteger(unit.tokenStart) || !Number.isInteger(unit.tokenEnd) ||
          unit.tokenStart !== cursor || unit.tokenEnd <= cursor || unit.tokenEnd > tokenCount ||
          !Number.isFinite(unit.startMs) || !Number.isFinite(unit.endMs) || unit.endMs <= unit.startMs ||
          !String(unit.translation || "").trim()) return false;
      cursor = unit.tokenEnd;
      return true;
    });
    return valid && cursor === tokenCount;
  }

  function verifiedClipUnits(clip, cached, identity) {
    if (!Array.isArray(cached.segments) || !cached.segments.length || cached.segments.some(function (segment) {
      return !segment || !String(segment.translation || "").trim();
    })) throw new Error("incomplete clip translation");
    var units = Core.materializeReadableSemanticUnits(cached.segments, clip.cues, { requireIntegrity: true, maxVisualWidth: (identity || translationIdentitySnapshot()).maxLineChars });
    if (!isClipTranslationComplete(clip, units)) throw new Error("incomplete clip translation coverage");
    return units;
  }

  async function readVerifiedClipCache(clip, segmentationMode, identity, generation) {
    var key = clipCacheKey(clip, segmentationMode, identity);
    var cached = await readCacheEntry(key);
    if (generation !== state.requestGeneration || !config.enabled) throw runtimeAbortError();
    if (!cached) return null;
    try {
      // 与网络路径同一条显示管线（物化→合并→借静音→去重叠），首播与重播显示一致。
      var units = verifiedClipUnits(clip, cached, identity);
      return { key: key, cues: clip.cues, segments: cached.segments, units: units, fromCache: true };
    } catch (err) {
      console.warn("[dualsub] 缓存物化失败，丢弃该条缓存并重新翻译:", err && err.message ? err.message : err);
      // 和写入串行。若别的请求已修好本条，旧读回调不得误删新结果。
      await serializeCacheMutation(async function () {
        var current = await readCacheEntry(key);
        if (current && JSON.stringify(current) === JSON.stringify(cached)) {
          await storageRemove([entryStorageKey(CACHE_ENTRY_PREFIX, key)]);
        }
      });
      return null;
    }
  }

  function fetchTranslation(endpoint, options) {
    // An in-flight block may start another translation stage after a different
    // block has seen access denied. Check at dispatch as well as at queue entry.
    if (state.accessError) return Promise.reject(state.accessError);
    // Replay and non-extension consumers use their injected fetch implementation.
    if (!chrome.runtime.id || typeof chrome.runtime.connect !== "function") return fetch(endpoint, options);
    return new Promise(function (resolve, reject) {
      var port = chrome.runtime.connect({name: "dualsub-translation"});
      var signal = options.signal;
      function onAbort() {
        reject(runtimeAbortError());
        port.disconnect();
      }
      function clean() { if (signal) signal.removeEventListener("abort", onAbort); }
      port.onDisconnect.addListener(function () {
        var disconnected = chrome.runtime.lastError;
        clean();
        reject(new Error(disconnected ? "翻译连接中断，请重新载入扩展" : "翻译请求已关闭"));
      });
      port.onMessage.addListener(function (reply) {
        clean();
        if (reply.error) reject(new Error(reply.error));
        else resolve({ok: reply.status >= 200 && reply.status < 300, status: reply.status, url: endpoint,
          headers: new Headers({"content-type": reply.type || ""}), text: async function () { return reply.text; }});
        port.disconnect();
      });
      if (signal && signal.aborted) { onAbort(); return; }
      if (signal) signal.addEventListener("abort", onAbort, {once:true});
      port.postMessage({endpoint: endpoint, body: options.body});
    });
  }

  async function loadOrTranslateClip(clip, segmentationMode, priority) {
    var identity = translationIdentitySnapshot();
    var generation = state.requestGeneration;
    var key = clipCacheKey(clip, segmentationMode, identity);
    if (state.translationInflight[key]) return state.translationInflight[key];

    // 跳转只淘汰旧窗口尚未发出的请求，包括规划后的翻译、补译和重试。
    // 已发出的请求正常结算；回跳或全轨导出仍在等的块继续复用。
    var batch = state.prefetchBatch;
    function fetchWhileNeeded(url, options) {
      var job = state.srtJob;
      if (batch !== state.prefetchBatch && state.activePrefetchWindow &&
          state.activePrefetchWindow.indexOf(clip.index) < 0 &&
          !(job && job.status === "running" && job.waitingClip === clip.index)) {
        var error = new Error("prefetch evicted after seek");
        error.code = "PREFETCH_EVICTED";
        throw error;
      }
      return fetchTranslation(url, options);
    }
    var task = (async function () {
      var context = beginRuntimeRequest();
      var pendingUsage = [];
      // Only this request owns its write; cancellation while queued or awaiting
      // chrome.storage must be checked again inside the serialized mutation.
      function writeCache(key, payload, generation) {
        return writeEntry(CACHE_ENTRY_PREFIX, key, payload, CACHE_MAX_ENTRIES, generation, function () {
          return isRuntimeRequestCurrent(context);
        });
      }
      var latencyStartMs = Date.now(); // gate 排队也计入延迟——预取深度关心的是「翻好这块要等多久」
      try {
        // Intent 先进入优先级 gate，再做异步 storage lookup。否则高优先级 seek 会在
        // cache callback 尚未返回时被稍后到达的低优先级全轨任务抢先占槽。
        var payload = await ensureGate().run(async function () {
          if (!isRuntimeRequestCurrent(context)) throw runtimeAbortError();
          var cachedResult = await readVerifiedClipCache(clip, segmentationMode, identity, generation);
          if (!isRuntimeRequestCurrent(context)) throw runtimeAbortError();
          if (cachedResult) return { cached: cachedResult };
          if (!identity.apiBaseUrl || !identity.apiModel) throw new Error("translation configuration missing");
          // 仅将紧邻原文作为指代参考，不参与本块时间和位置编号。
          if (state.accessError) throw state.accessError;
          // 首译等待只认已获并发槽、缓存未命中的翻译；clipInflight 还包括排队者。
          context.waitClip = clip;
          context.waitTranslateAt = Date.now();
          var result = await Core.translateContextBlock({
            cues: clip.cues,
            previousSpeech: clip.previousSpeech,
            // 从中途打开时，放行所需的两块也沿用首屏整句翻译，避免先排队做额外分句请求。
            bypassBoundary: clip.index === 0 || (state.waitPausedAt != null &&
              (clip.index === state.waitGateClipIdx || clip.index === state.waitGateClipIdx + 1)),
            apiBaseUrl: identity.apiBaseUrl, apiMode: identity.apiMode,
            apiKey: identity.apiKey,
            apiModel: identity.apiModel,
            targetLang: identity.targetLang,
            systemPrompt: identity.systemPrompt,
            reasoningEffort: identity.reasoningEffort,
            maxVisualWidth: identity.maxLineChars,
            timeoutMs: Core.TRANSLATE_TIMEOUT_MS,

            fetchImpl: fetchWhileNeeded,
            onUsage: function (usage, phase) {
              pendingUsage.push({ usage: usage, phase: phase });
              // 收到回执即结算，不依赖译文解析、完整性校验或缓存写入成功。
              commitPendingUsage(context, pendingUsage);
            },
            signal: context.controller ? context.controller.signal : undefined,
          }).catch(function (err) {
            if (Core.isAccessDenied(err) && isRuntimeRequestCurrent(context)) {
              state.accessError = err;
              clearWaitTimer();
              releaseWaitPause();
            }
            throw err;
          }).finally(function () {
            context.waitClip = null;
          });
          return { translated: result };
        }, priority == null ? 20 : priority, clip.index);
        if (!isRuntimeRequestCurrent(context) || generation !== state.requestGeneration) throw runtimeAbortError();
        if (payload.cached) return payload.cached;
        // 只采真实网络请求的延迟（缓存命中不算）；失败不采（重试的退避不是模型延迟）。
        recordClipLatency(Date.now() - latencyStartMs);
        if (!isRuntimeRequestCurrent(context) || generation !== state.requestGeneration) throw runtimeAbortError();
        var result = payload.translated;
        var out = {
          key: key,
          cues: clip.cues,
          segments: result && result.segments ? result.segments : [],
          units: result && result.units ? result.units : [],
          fromCache: false,
        };
        if (!isClipTranslationComplete(clip, out.units)) throw new Error("incomplete clip translation coverage");
        out.units = verifiedClipUnits(clip, out, identity);
        await writeCache(key, { segments: out.segments }, generation);
        if (!isRuntimeRequestCurrent(context) || generation !== state.requestGeneration) throw runtimeAbortError();
        return out;
      } finally {
        // 回执属于共享请求，不属于等待者或译文。覆盖校验失败也结算，由提交处拒绝旧代和取消。
        commitPendingUsage(context, pendingUsage);
        endRuntimeRequest(context);
      }
    })();

    state.translationInflight[key] = task;
    try {
      return await task;
    } finally {
      if (state.translationInflight[key] === task) delete state.translationInflight[key];
    }
  }

  // 仅在完整 cue 集合准备好时切换。递增 epoch 使旧分段的翻译请求自然失效。
  function installCueTimeline(cues, mode, prepared) {
    if (!cues || !cues.length) return false;

    // Prepare the complete candidate before changing epoch, mode, or any live timeline state.
    // In particular, model-derived seed construction may throw. A failure must leave the working
    // fallback timeline intact so the caller can enable fallback translation safely.
    var nextTimeline = prepared && prepared.sourceTimeline
      ? prepared.sourceTimeline
      : (state.sourceTimeline || Core.buildCanonicalTokenTimeline(cues));
    var nextSourceUnits;
    var nextSnapshot;
    var canonicalCues;
    try {
      nextSourceUnits = Core.buildCueTokenSpanUnits(nextTimeline, cues);
      nextSnapshot = Core.createTimelineSnapshot({
        revision: state.timelineSnapshot ? state.timelineSnapshot.revision + 1 : 0,
        videoId: state.videoId,
        trackCode: state.activeTrack && (state.activeTrack.code || state.activeTrack.languageCode) || "",
        timeline: nextTimeline,
        units: nextSourceUnits,
      });
      canonicalCues = Core.cuesFromTimelineSnapshot(nextSnapshot);
    } catch (snapshotError) {
      console.warn("[dualsub] reject invalid timeline snapshot", snapshotError && snapshotError.message);
      return false;
    }
    var nextClips = sliceTimelineClips(canonicalCues);
    var nextCueMap = Core.cueClipIndexMap(nextClips);
    // 原文侧去重叠 —— 必须在分块之后。
    //
    // canonicalCues 是「译文未到 / 翻译失败时只显示原文」实际上屏的数据，也就是视频
    // 刚开始那几秒用户看到的东西。滚动窗口 ASR 轨上实测 51/56 个单元互相重叠、最大
    // 7920ms，两屏原文同时上屏。缺陷自 v0.8.2 起一直存在：历次验证只测译文侧
    // renderUnits，没测过原文侧。
    //
    // 位置有两个约束：
    //   · 不能放在 resegmentCues 产物上 —— 单元时间取自 token 跨度，上游改 end 会被
    //     buildCueTokenSpanUnits 按 token 重算覆盖（实测改前改后同为 51/56）。
    //   · 必须在 sliceTimelineClips 之后 —— sliceClipsByCue 按 cue.end - startMs 算
    //     跨度，先去重叠会连带改变翻译分块（实测块内 cue 数 3,8,9,6,9,7,9,6 →
    //     4,10,8,7,10,3,10,5）。去重叠是显示层的事，不该动翻译分块。
    //
    // 同一条红线：只截 end，不动 start。
    //
    // 已知例外（不是漏修）：当前屏 end 已被截到 BLOCK_MIN_DISPLAY_MS=300ms 下限、而
    // 后屏 start 仍更早时，两条约束冲突 —— 宁可留 19~527ms 重叠，也不把屏压到不可读
    // 或挪动 start。22 条真实轨里仅一条日语轨出现 5 处（625 单元中的 5 个）。
    Core.enforceDisplayMonotonicity(canonicalCues, Core.BLOCK_MIN_DISPLAY_MS, {
      startKey: "start", endKey: "end",
    });
    // 换代继承：YouTube 会二次投递同一 manifest（实测每片 2-3 次）。旧代已译的块若
    // 与新代分块指纹一致（startMs + cue 指纹相同），直接继承 units 与 done 态——不发
    // 重复请求。指纹不一致的块（重分段/轨切换）照旧清空重翻。继承只搬数据不搬在飞：
    // clipInflight 由 invalidateRuntimeRequests 统一作废，新代重发时靠缓存命中秒回。
    var prevClipUnits = state.clipUnits || {};
    var prevClipState = state.clipState || {};
    var prevClips = state.clips || [];
    var fingerprint = function (c) { return c ? c.startMs + "|" + clipCueFingerprint(c) : ""; };
    var prevByFp = {};
    for (var pi = 0; pi < prevClips.length; pi++) {
      var fpk = fingerprint(prevClips[pi]);
      if (fpk && prevClipState[pi] === "done" && prevClipUnits[pi] && prevClipUnits[pi].length) {
        prevByFp[fpk] = prevClipUnits[pi];
      }
    }
    var nextClipUnits = {};
    var nextClipState = {};
    var inheritedCount = 0;
    for (var ni = 0; ni < nextClips.length; ni++) {
      var nfp = fingerprint(nextClips[ni]);
      if (nfp && isClipTranslationComplete(nextClips[ni], prevByFp[nfp])) {
        nextClipUnits[ni] = prevByFp[nfp];
        nextClipState[ni] = "done";
        inheritedCount++;
      }
    }


    invalidateRuntimeRequests();
    state.timelineEpoch++;

    state.segmentationMode = mode;
    state.sourceTimeline = nextSnapshot.timeline;
    state.timelineSnapshot = nextSnapshot;
    state.cues = canonicalCues;
    state.clips = nextClips;
    state.cueMap = nextCueMap;
    state.clipUnits = nextClipUnits;
    state.renderUnits = [];
    state.clipState = nextClipState;
    state.clipBackoff = {};
    state.clipRevived = {};
    state.clipInflight = {};
    state.lastHitCueIdx = -1;
    sendToPeer("manifest-ack", { videoId: state.videoId }); // 让 main.js 停止重发
    rebuildRenderTimeline();
    ensureRenderer();
    bindVideo();
    state.waitGateClipIdx = clipIdxAt(currentTimeMs());
    if (config.waitForFirstTranslation) maybePauseForFirstTranslation(state.waitGateClipIdx);
    prefetchAround(currentTimeMs(), true);
    requestRender();
    return true;
  }

  /* =====================================================
   * 翻译编排：预取 + 缓存
   * ===================================================== */

  /** 当前语音块或静音后即将播放的块；复用同一个间隙判据，seek 不回头预取首块。 */
  function clipIdxAt(ms) {
    return clipIdxAtIn(state.clips, ms);
  }

  /**
   * 预取策略（带节流）：进入某 clip 立即翻当前 clip + 滑动窗口预取后续若干 clip。
   * force=true 时跳过节流（拖动进度条 / 刚加载）。
   * 用 Core.planPrefetch 算出 [idx, idx+1, idx+2...]（已裁越界）；每个下标各自
   * 独立发起 translateClip——"下下个"不被"下一个还 pending"阻塞。窗口由全局信号量
   * (ensureGate)封顶，避免多 clip 并发冲垮网关。
   * 已翻 / 正在翻 / 退避中的 clip 由 translateClip 内部跳过。
   * block 模式：一个连续源块一次请求，模型可自由合并并返回任意数量目标语言屏。
   */

  function clearWaitTimer() {
    if (state.waitTimer != null) { clearTimeout(state.waitTimer); state.waitTimer = null; }
  }

  function resumeOwnedWaitVideo() {
    var v = state.waitPausedByUs ? state.waitPausedVideo : null;
    state.waitPausedByUs = false;
    state.waitPausedVideo = null;
    // Detached/replaced video must not transfer its resume permission to the new element.
    if (!v || v !== videoEl() || !v.paused) return;
    try {
      var p = v.play();
      if (p && p.catch) p.catch(function (e) { console.warn("[dualsub] waiting playback resume failed", e); });
    } catch (e) { console.warn("[dualsub] waiting playback resume failed", e); }
  }

  function releaseWaitPause(opts) {
    clearWaitTimer();
    state.waitPausedAt = null;
    state.firstClipReady = true;
    removeWaitPauseGuard();
    // cap 强制放行 ≠ 翻译完成：后台退避重试还在跑。给 renderer 打上标记，
    // 渲染循环看到「当前块未 done + 标记在」就在译文行尾部画一个小角标，
    // 用户知道不是坏了、是还在补。译文落地后 unit 状态自然覆盖，标记随之失效。
    if (opts && opts.retrying && state.renderer) {
      state.renderer.dataset.capRetrying = "1";
    }
    resumeOwnedWaitVideo();
    requestRender();
  }

  function removeWaitPauseGuard() {
    if (state.waitPauseHoldTimer != null) clearInterval(state.waitPauseHoldTimer);
    state.waitPauseHoldTimer = null;
    state.userPlayIntentAt = null;
  }

  // 只记录当前视频在首译等待期间的手势。实际 play 到达后再交还播放权。
  function markUserPlayIntent() {
    if (state.waitPausedAt != null && !state.firstClipReady) state.userPlayIntentAt = Date.now();
  }
  function acceptUserPlay(el) {
    if (!el || el.paused || el !== videoEl() || state.userPlayIntentAt == null ||
        Date.now() - state.userPlayIntentAt > 1000) return false;
    releaseWaitPause({ retrying: true });
    return true;
  }

  function holdWaitPause() {
    var el = videoEl();
    if (state.waitPausedVideo !== el) {
      state.waitPausedByUs = false;
      state.waitPausedVideo = null;
    }
    if (!el || el.paused || acceptUserPlay(el)) return;
    try {
      el.pause();
      if (el.paused) { state.waitPausedByUs = true; state.waitPausedVideo = el; }
      // 占位也走当前帧的时间轴。拖动中留空，段内跳转不闪现段首句。
      requestRender();
    } catch (e) { console.warn("[dualsub] wait guard pause failed", e); }
  }

  function installWaitPauseGuard() {
    if (state.waitPauseHoldTimer != null) return;
    var guard = state.waitPauseHoldTimer = setInterval(function () {
      if (guard !== state.waitPauseHoldTimer) return;
      if (config.enabled === false || !config.waitForFirstTranslation || state.firstClipReady) {
        releaseWaitPause();
        return;
      }
      holdWaitPause();
    }, 250);
  }

  function waitGateReady(gate) {
    var units = state.clipUnits[gate], next = gate + 1;
    if (!units?.length) return false;
    if (next >= state.clips.length || state.clipUnits[next]?.length) return true;

    // 只有本次确实暂停的播放才能借余量提前恢复。手动暂停、换播放器、拖动仍等双块。
    var v = state.waitPausedVideo;
    if (!state.waitPausedByUs || !v || v !== state.videoEl || v !== videoEl() || !v.paused ||
        v.seeking || state.seeking || v.ended || state.accessError || state.clipState[gate] !== "done" ||
        state.clipState[next] !== "pending" || !state.clipInflight[next]) return false;
    var backoff = getBackoff(next);
    if (backoff.stopped || backoff.fails || backoff.revives) return false;
    var request = state.requestControllers.find(function (ctx) {
      return ctx.waitClip === state.clips[next] && isRuntimeRequestCurrent(ctx);
    });
    if (!request) return false;

    var ms = currentTimeMs(), rate = v.playbackRate, latency = state.clipLatencyEwma;
    if (!Number.isFinite(ms) || ms < 0 || clipIdxAt(ms) !== gate || !Number.isFinite(rate) || rate <= 0 ||
        !Number.isFinite(latency) || latency <= 0) return false;
    // 以最早可能缺字幕的位置为界，不把整块时长、重叠或下一块前的空白算进来。
    var end = Math.min(state.clips[gate].endMs, units[units.length - 1].endMs, state.clips[next].startMs);
    // 与预取的 15s 短余量、1.5 倍延迟安全量一致；已耗时是慢请求的延迟下界，不能扣掉。
    var age = Date.now() - request.waitTranslateAt;
    var required = Math.max(15000, 1.5 * Math.max(latency, age));
    return age >= 0 && (end - ms) / rate >= required && isClipTranslationComplete(state.clips[gate], units);
  }

  function scheduleWaitDeadline() {
    var ms = Number(config.waitForFirstTranslationCheckMs);
    if (!Number.isFinite(ms) || ms <= 0) ms = 2000;
    // 最后一次检查精确排到上限，重试和拖动都不重置起点。
    var remaining = FIRST_WAIT_HARD_CAP_MS - (Date.now() - state.waitPausedAt);
    var timer = state.waitTimer = setTimeout(function () {
      if (state.waitTimer !== timer) return;
      state.waitTimer = null;
      if (state.firstClipReady) return;
      if (Date.now() - state.waitPausedAt >= FIRST_WAIT_HARD_CAP_MS) {
        releaseWaitPause({ retrying: true });
        return;
      }
      if (state.seeking) { scheduleWaitDeadline(); return; }
      var gate = state.waitGateClipIdx;
      if (gate < 0) { scheduleWaitDeadline(); return; }
      if (waitGateReady(gate)) {
        maybeResumeAfterFirstTranslation(gate);
        if (state.firstClipReady) return; // 复核时余量不足仍要保留截止时间
      }
      var deadEnd = !config.apiBaseUrl || !config.apiModel || !config.apiKey ||
        state.clipState[gate] === "failed" || state.clipState[gate + 1] === "failed" ||
        getBackoff(gate).stopped || (gate + 1 < state.clips.length && getBackoff(gate + 1).stopped);
      if (deadEnd) { releaseWaitPause(); return; }
      scheduleWaitDeadline();
    }, Math.min(ms, Math.max(0, remaining)));
  }

  function maybePauseForFirstTranslation(clipIdx) {
    if (config.enabled === false || state.accessError || !config.waitForFirstTranslation ||
        state.firstClipReady || clipIdx < 0 || clipIdx >= state.clips.length) return;
    state.waitGateClipIdx = clipIdx;
    if (!state.seeking && waitGateReady(clipIdx)) {
      maybeResumeAfterFirstTranslation(clipIdx);
      if (state.firstClipReady) return;
    }
    beginWait(clipIdx);
  }

  function beginWait(clipIdx) {
    state.waitGateClipIdx = clipIdx;
    if (state.waitPausedAt == null) state.waitPausedAt = Date.now();
    if (state.waitTimer == null) scheduleWaitDeadline();
    installWaitPauseGuard();
    holdWaitPause();
  }

  function maybeResumeAfterFirstTranslation(clipIdx) {
    var gate = state.waitGateClipIdx;
    if (state.firstClipReady || state.seeking || (clipIdx !== gate && clipIdx !== gate + 1)) return;
    if (!waitGateReady(gate)) return;
    // 缓存命中可能延迟重建。先更新字幕，再释放自己持有的暂停。
    rebuildRenderTimeline();
    releaseWaitPause();
  }
  function prefetchWindowIncomplete(plan) {
    return plan.some(function (idx) {
      var st = state.clipState[idx];
      return st !== "done" && st !== "failed";
    });
  }

  function prefetchAround(ms, force, seekRevive) {
    if (!config.enabled || !state.clips.length || state.segmentationMode === "fallback") return;
    var plan = playbackPlan(ms);
    if (!plan.length) return;
    var idx = plan[0];
    var sameClip = state.currentClipIdx === idx;
    state.currentClipIdx = idx;
    state.activePrefetchWindow = plan;
    if (!force && !prefetchWindowIncomplete(plan)) {
      if (state.videoEl && state.videoEl.paused) stopPrefetchLoop();
      if (sameClip && Math.abs(ms - state.lastPrefetchMs) < 1000) return;
    }
    state.lastPrefetchMs = ms;

    // force（刚加载/seek）时：先只踢当前段，下一 macrotask 再铺后续预取，
    // 让首包请求更早离开浏览器、更少与同批预取抢模型算力。
    // v0.11.17：下一块恒定 priority 60。旧版绑定当前块剩余<15s，暂停时
    // 剩余时间不推进，failed 下一块永远没有复活资格。
    // force（seek/加载）时取消不在新窗口内的排队请求，避免远端块占并发槽；
    // 用户 seek 触发的这一轮允许 failed 块立即复活（计入总次数上限）。
    if (force) {
      state.prefetchBatch = plan;
      var windowSet = {};
      plan.forEach(function (p) { windowSet[p] = true; });
      var job = state.srtJob;
      if (job && job.status === "running" && job.waitingClip != null) windowSet[job.waitingClip] = true;
      ensureGate().cancelQueued(function (tag) { return !!windowSet[tag]; }, function (tag) {
        // 向后跳时原来的当前块可能仍在窗口内。保留请求，按新位置重排优先级。
        return tag === idx ? 100 : tag === idx + 1 ? 60 : plan.indexOf(tag) >= 0 ? 10 : 1;
      });
    }
    if (force && plan.length > 1) {
      translateClip(plan[0], 100, seekRevive);
      var rest = plan.slice(1);
      var scheduledEpoch = state.timelineEpoch;
      var scheduledGeneration = state.requestGeneration;
      setTimeout(function () {
        if (scheduledEpoch !== state.timelineEpoch || scheduledGeneration !== state.requestGeneration ||
            state.seeking || state.prefetchBatch !== plan || state.currentClipIdx !== idx) return;
        for (var j = 0; j < rest.length; j++) translateClip(rest[j], j === 0 ? 60 : 10);
      }, 0);
    } else {
      for (var i = 0; i < plan.length; i++) {
        translateClip(plan[i], plan[i] === idx ? 100 : (plan[i] === idx + 1 ? 60 : 10), seekRevive);
      }
    }
  }

  var playbackStats = new WeakMap();
  function playbackPlan(ms) {
    var idx = clipIdxAt(ms);
    if (idx < 0) return [];

    // 当前段剩余播放时间（段末 endMs - 当前播放位置）。接近段尾时 planPrefetch 自动多预取一段，
    // 追平被网关限速拖慢的窗口。endMs 取不到时用 clip 末条 cue 的 end 兜算。
    var curClip = state.clips[idx];
    var endMs = curClip
      ? (curClip.endMs != null
          ? curClip.endMs
          : (curClip.cues && curClip.cues.length ? curClip.cues[curClip.cues.length - 1].end : ms))
      : ms;
    var remainMsInCurrent = endMs - ms;

    // 滑动窗口下标列表（含当前段）。每段整段一起翻。
    // 调度判据收敛到 Core.planTranslationWindow（单一权威 + 可被门禁覆盖）。
    // 所有 block 统一由 planTranslationWindow 决定当前与后续预取，不在调用点旁路。
    // 平均 clip 播放时长 + 实测请求延迟喂给自适应深度：延迟高的模型自动加深窗口。
    // 每次换轨/切段都安装新的 clips 数组，稳态复用起点与平均值，不保留历史轨道。
    var stats = playbackStats.get(state.clips);
    if (!stats) {
      var validDurs = 0, durSum = 0;
      var starts = state.clips.map(function (c) {
        if (!c) return NaN;
        var end = c.endMs != null ? c.endMs : (c.cues && c.cues.length ? c.cues[c.cues.length - 1].end : NaN);
        if (Number.isFinite(end) && Number.isFinite(c.startMs) && end > c.startMs) {
          durSum += end - c.startMs;
          validDurs++;
        }
        return c.startMs;
      });
      stats = { starts: starts, average: validDurs ? Math.round(durSum / validDurs) : null };
      playbackStats.set(state.clips, stats);
    }
    return Core.planTranslationWindow({
      currentIdx: idx,
      clipCount: state.clips.length,
      remainMsInCurrent: remainMsInCurrent,
      avgClipDurationMs: stats.average,
      requestLatencyMs: currentClipLatencyMs(),
      semanticReadyUntilMs: null,
      playbackMs: ms,
      playbackRate: state.videoEl && state.videoEl.playbackRate,
      clipStartMs: stats.starts,
    }).plan;
  }

  function getBackoff(idx) {
    // maxFails 6 / base 2s / max 30s：失败 clip 由后台调度器(startRetryScheduler)按此退避反复重翻，
    // 达 maxFails 才真正放弃(clipState=failed 终态，UI 可见标「翻译失败」)。
    if (!state.clipBackoff[idx]) state.clipBackoff[idx] = Core.makeBackoff({ maxFails: 6, baseMs: 2000, maxMs: 30000 });
    return state.clipBackoff[idx];
  }

  async function translateClip(idx, priority, seekRevive) {
    var timelineEpoch = state.timelineEpoch;
    var segmentationModeAtStart = state.segmentationMode;
    var requestGeneration = state.requestGeneration;
    var clip = state.clips[idx];
    if (!clip || state.clipState[idx] === "done" || state.clipInflight[idx]) return;

    // failed 是「后台调度器放弃」，不该是「永久拒绝」。
    //
    // 退避预算 maxFails=6 / 2s→30s：6 次全超时要 10.5 分钟才耗尽（合理），但 6 次
    // 快速失败（网关 429 立即返回、网络瞬断）只要 90 秒就把整块打成 failed 终态。
    // 原先 failed 在入口直接 return，那 32 秒字幕就永久没了 —— 用户重新播到那里也
    // 不会重试，只能改配置（config 变更处会清 error/failed 态）才恢复。
    //
    // priority 100 = 当前播放位置，60 = 下一块（播放马上追上）。这两档就是最明确的
    // 「再试一次」信号：只等播到当前块才复活已经太晚，观众会先看到一整块「翻译失败」。
    // 远端预取（10/30）仍尊重 failed 终态，不拿失败块反复冲击网关。
    //
    // 但机会必须限次：预取循环每 1.5s 就跑一轮，无条件重置会变成不受退避约束的
    // 无限重试 —— 正是「更深的窗口必须配合并发上限，否则 429 → 退避 → 更卡」要
    // 避免的。v0.11.15 起由 backoff.tryRevive 把关：最多 3 次、间隔 45s 起翻倍、
    // 每次只返还 2 次尝试额度。旧版每块只给一次且全量 reset，接口抖动稍久就
    // 永久留洞（2026-12-18 实测：前段正常、1:22 后持续「翻译中/翻译失败」）。
    // clipRevived 保留记账（次数），与 clipBackoff 同生命周期。
    if (state.clipState[idx] === "failed") {
      if (state.accessError || !(priority >= 60)) return;
      // API 未配全时复活无意义，避免无效重试 spam 警告；配齐 config 后 set-config 会清态并自动重试
      if (!config.apiBaseUrl || !config.apiModel || !config.apiKey) return;
      if (!getBackoff(idx).tryRevive(null, seekRevive ? { immediate: true } : null)) {
        if (getBackoff(idx).canRevive) ensureRetryScheduler();
        return;
      }
      state.clipRevived[idx] = (state.clipRevived[idx] || 0) + 1;
      state.clipState[idx] = undefined;
    }

    var backoff = getBackoff(idx);
    if (!backoff.shouldTry()) return;
    var inflight = state.clipInflight;
    state.clipInflight[idx] = true;
    try {
      state.clipState[idx] = "pending";
      if (idx === (state.waitGateClipIdx || 0)) { maybePauseForFirstTranslation(idx); }
      var result = await loadOrTranslateClip(clip, segmentationModeAtStart, priority);
      if (requestGeneration !== state.requestGeneration || timelineEpoch !== state.timelineEpoch || segmentationModeAtStart !== state.segmentationMode) return;
      applyBlockUnits(idx, clip, result.key, result.units, { skipCacheWrite: true });
    } catch (e) {
      var stale = requestGeneration !== state.requestGeneration || timelineEpoch !== state.timelineEpoch || segmentationModeAtStart !== state.segmentationMode;
      var aborted = e && (e.name === "AbortError" || /aborted|superseded/i.test(String(e.message || "")));
      // stale：整轨/身份已换代，这个 clip 的状态属于旧世代，交给 resetTrackState 处理，
      // 这里不写状态（写了会污染新世代）。
      if (stale) return;
      // 跳转淘汰的排队任务恢复为未请求。只由后续窗口派发，保留原有退避预算。
      if (e && e.code === "PREFETCH_EVICTED") {
        delete state.clipState[idx];
        return;
      }
      // abort：当代请求被中止。此前直接 return，clipState
      // 停在 "pending"、clipInflight 停在 true —— 重试调度器只捡 "error"，预取窗口只向前
      // 不回头，于是这个 clip 永久没人再碰。真实后果：西语轨 E4HGfagANiQ 块3 全空而块4
      // 已译（144.1s→208.1s 无译文），中间留洞。中止不是失败，不计入 maxFails，但必须
      // 回到可重翻状态。
      if (aborted) {
        state.clipState[idx] = "error";
        ensureRetryScheduler();
        return;
      }
      if (Core.isAccessDenied(e)) {
        state.clipState[idx] = "failed";
        requestRender();
        return;
      }
      if (/configuration missing/i.test(String(e && e.message || ""))) {
        console.warn("[dualsub] clip", idx, "API 未配全（base/key/model），跳过翻译；请在弹窗 settings 中补全");
        state.clipState[idx] = "failed";
        delete state.clipUnits[idx];
        rebuildRenderTimeline();
        requestRender();
        return;
      }
      var kind = Core.errorKind(e);
      ensureGate().reportError(kind);
      console.warn("[dualsub] clip", idx, "翻译失败：", e && e.message, "→ 退避重试");
      state.clipState[idx] = "error";
      backoff.fail(Date.now(), kind); // 429 退最久、timeout 次之，避免限流期反复冲击
      ensureRetryScheduler();
    } finally {
      // invalidateRuntimeRequests already releases old locks. Never clear a new
      // generation's in-flight flag from an old asynchronous finally callback.
      if (inflight === state.clipInflight) state.clipInflight[idx] = false;
      if (requestGeneration !== state.requestGeneration || timelineEpoch !== state.timelineEpoch || segmentationModeAtStart !== state.segmentationMode) return;
      if (state.clipState[idx] === "pending") {
        state.clipState[idx] = "error";
        getBackoff(idx).fail();
        ensureRetryScheduler();
      }
      // 暂停时渲染循环已停止，不能等下一帧才把「翻译中」切到「重试中」。
      if (state.clipState[idx] === "error" && state.videoEl && state.videoEl.paused) requestRender();
    }
  }

  /**
   * 处理 translateContextBlock 已验证并物化的目标语言单元。
   *  - units 非空：直接存入双语渲染时间轴；
   *  - units 空：error + 退避，交后台调度器重试；
   *    渲染层此时对该 clip 回退显原文（rebuildRenderTimeline 用 cue 铺空译文单元）。
   * 不再有「部分接受 / 缺口逐行补翻」—— 模型一步到位直接分行，代码只配时间轴。
   */
  function applyBlockUnits(idx, clip, key, units, opts) {
    opts = opts || {};
    var backoff = getBackoff(idx);
    var valid = isClipTranslationComplete(clip, units);
    if (valid) {
      state.clipUnits[idx] = units;
      state.clipState[idx] = "done";
      // 译文回来了，cap 角标使命结束（渲染循环按 unit 状态走，标记只是冗余保险）
      if (state.renderer && idx === state.waitGateClipIdx) delete state.renderer.dataset.capRetrying;
      // 邻居落也可能凑齐放行门槛（clip0 先到但 clip1 未好时在等 clip1）
      maybeResumeAfterFirstTranslation(idx);
      backoff.reset();
      if (!opts.skipCacheWrite) console.warn("[dualsub] block units without normalized segments are not cached");
      if (!opts.deferRender) {
        rebuildRenderTimeline();
        requestRender();
      }
    } else {
      // 模型空响应：无译文 → 退避重试（不写缓存，避免把空结果固化）。
      console.warn("[dualsub] clip", idx, "模型空响应（无 block units）→ 退避重试");
      delete state.clipUnits[idx];
      state.clipState[idx] = "error";
      backoff.fail();
      rebuildRenderTimeline();
      requestRender();
      ensureRetryScheduler();
    }
    return valid;
  }

  function usageSnapshot() {
    return JSON.parse(JSON.stringify(state.apiUsage));
  }

  function usageDelta(start, now) {
    start = start || {};
    now = now || state.apiUsage;
    var delta = {};
    Object.keys(now).forEach(function (key) {
      if (typeof now[key] === "number") delta[key] = now[key] - (start[key] || 0);
      else if (key === "cacheTokens") {
        delta[key] = {};
        Object.keys(now[key]).forEach(function (field) {
          var counter = usageDelta((start[key] || {})[field], now[key][field]);
          if (counter.requests) delta[key][field] = counter;
        });
      } else delta[key] = usageDelta(start[key], now[key]);
    });
    return delta;
  }

  function fullSrtStatus() {
    var job = state.srtJob;
    if (!job) return { status: "idle", totalUnits: state.cues.length, completedUnits: 0 };
    return {
      id: job.id,
      status: job.status,
      totalUnits: job.totalUnits,
      completedUnits: job.completedUnits,
      completedBatches: job.completedBatches,
      totalBatches: job.totalBatches,
      error: job.error || "",
      usage: usageDelta(job.usageStart),
    };
  }

  async function translateFullSrtBatch(batch, job, identity, mode) {
    if (!batch || batch.length !== 1) throw new Error("full SRT block batch must contain exactly one clip");
    var item = batch[0];
    var clip = item.clip;
    // 完整 SRT 与前台播放/seek 必须共享同一 keyed in-flight Promise。
    // 取消 full-SRT 只停止这个等待者；不能 abort 可能同时被前台使用的请求。
    // 导出按块串行。标记正在等待的那一个块，即使它最初由播放预取入队也要保留。
    job.waitingClip = item.idx;
    try {
      var result = await loadOrTranslateClip(clip, mode, 1);
    } finally {
      job.waitingClip = null;
    }
    if (job.cancelRequested || job.generation !== state.requestGeneration || !config.enabled) throw runtimeAbortError();
    if (!applyBlockUnits(item.idx, clip, result.key, result.units, { skipCacheWrite: true, deferRender: true })) {
      throw new Error("incomplete clip translation coverage");
    }
    job.completedUnits += clip.cues.length;
    job.completedBatches++;
    rebuildRenderTimeline();
    requestRender();
  }

  async function runFullSrtPreparation(job) {
    var identity = translationIdentitySnapshot();
    var mode = state.segmentationMode;
    try {
      var missing = [];
      for (var idx = 0; idx < state.clips.length; idx++) {
        if (job.cancelRequested || job.generation !== state.requestGeneration) throw runtimeAbortError();
        var clip = state.clips[idx];
        if (state.clipState[idx] === "done" && isClipTranslationComplete(clip, state.clipUnits[idx])) {
          job.completedUnits += clip.cues.length;
          continue;
        }
        var cached = await readVerifiedClipCache(clip, mode, identity, job.generation);
        if (job.cancelRequested || job.generation !== state.requestGeneration || !config.enabled) throw runtimeAbortError();
        if (cached && applyBlockUnits(idx, clip, cached.key, cached.units, { skipCacheWrite: true, deferRender: true })) {
          job.completedUnits += clip.cues.length;
        } else {
          missing.push({ idx: idx, clip: clip, cues: clip.cues });
        }
      }
      rebuildRenderTimeline();
      requestRender();
      var batches = missing.map(function (item) { return [item]; });
      job.totalBatches = batches.length;
      for (var bi = 0; bi < batches.length; bi++) {
        if (job.cancelRequested) {
          job.status = "cancelled";
          return;
        }
        if (job.generation !== state.requestGeneration || !config.enabled) throw runtimeAbortError();
        await translateFullSrtBatch(batches[bi], job, identity, mode);
      }
      job.status = "completed";
    } catch (e) {
      if (job.cancelRequested || (e && e.name === "AbortError")) {
        job.status = "cancelled";
      } else {
        job.status = "failed";
        job.error = String(e && e.message || e);
      }
    }
  }

  function startFullSrtPreparation() {
    if (state.srtJob && (state.srtJob.status === "running" || state.srtJob.status === "cancelling")) return state.srtJob;
    var job = {
      id: "srt-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8),
      status: "running",
      generation: state.requestGeneration,
      cancelRequested: false,
      totalUnits: state.cues.length,
      completedUnits: 0,
      completedBatches: 0,
      totalBatches: 0,
      usageStart: usageSnapshot(),
      error: "",
      activeContext: null,
    };
    state.srtJob = job;
    runFullSrtPreparation(job);
    return job;
  }

  /* =====================================================
   * 第2层：失败 clip 后台重试调度器
   * =====================================================
   * clipState==="error" 的 clip 不能永久停摆。一个低频循环按 backoff 时间反复重翻，
   * 直到成功(done)或达 maxFails(failed 终态)。只在有 error clip 时活跃，全 done 时停。
   */
  function retryTick() {
    if (state.accessError || !config.enabled) { stopRetryScheduler(); return; }
    if (state.seeking) return;
    // 先收集候选再按「距当前播放位置」排序：当前/下一块的重试必须排在远端
    // 预取失败块前面入 gate 队列，否则并发额度被远处块占满，播放追上时
    // 当前块还在排队（观众看到的正是持续「翻译中…」）。
    var candidates = [];
    for (var ci in state.clipState) {
      var st = state.clipState[ci];
      if (st !== "error" && st !== "failed") continue;
      var idx = parseInt(ci, 10);
      // 没配 API 的 error 不是瞬态错误，不重试也不让调度器为它空转
      if (!config.apiBaseUrl || !config.apiModel || !config.apiKey) continue;
      // 拖走后的在途请求可能随后才失败。保留退避记录，回到窗口时恢复；
      // 不把远处的错误重新派给模型。用户确认的整轨导出有自己的调度器。
      if (state.activePrefetchWindow && state.activePrefetchWindow.indexOf(idx) < 0) continue;
      var priority = Core.retryPriority(idx, state.currentClipIdx || 0);
      // failed 只在播放接近（当前/下一块）时才有复活资格，远端保持终态；
      // 复活次数耗尽的也不再进候选，否则调度器为它永久空转。
      var backoff = getBackoff(idx);
      if (st === "error" && backoff.stopped) {
        st = state.clipState[idx] = "failed";
        rebuildRenderTimeline();
        requestRender();
      }
      // 本轮刚转为 failed 的最后一块仍可能需要等待冷却。
      if (st === "failed" && (priority < 60 || !backoff.canRevive)) continue;
      candidates.push({ idx: idx, priority: priority });
    }
    candidates.sort(function (a, b) { return b.priority - a.priority || a.idx - b.idx; });
    for (var i = 0; i < candidates.length; i++) {
      var c = candidates[i];
      if (!state.clipInflight[c.idx] && (state.clipState[c.idx] === "failed" || getBackoff(c.idx).shouldTry())) {
        // failed 的复活限次/冷却在 translateClip 入口由 tryRevive 把关；
        // 未到复活冷却时它直接 return，下一 tick 再评估，不产生请求。
        translateClip(c.idx, c.priority); // 异步，不 await；重入由 clipInflight 互斥
      }
    }
    if (!candidates.length) stopRetryScheduler(); // 没有可重试的 error clip → 停循环省 CPU
  }

  function ensureRetryScheduler() {
    if (state.retryTimer != null) return;
    if (!config.enabled) return;
    state.retryTimer = setInterval(retryTick, RETRY_INTERVAL_MS);
  }
  function stopRetryScheduler() {
    if (state.retryTimer != null) {
      clearInterval(state.retryTimer);
      state.retryTimer = null;
    }
  }

  /**
   * 重建全局渲染时间轴 state.renderUnits（v0.4.0：clip 渲染单元优先、原文兜底）。
   * 按 clip 顺序遍历，每个 clip：
   *  - 已翻好(clipUnits[idx]) → 使用已配对的原文、译文和显示时间窗；
   *  - 未翻好 → 逐条 cue 铺一个单元，原文用 cue.content、译文留空（未到时显原文 / 转「翻译中…」）。
   * 产出按 start 升序的单元数组，渲染 tick 用 findCueIndexAt 在其上二分查当前行。
   * 每个单元：{ start, end, originalText, translation, clipIdx }。
   */
  function rebuildRenderTimeline() {
    if (!state.timelineSnapshot) {
      state.renderUnits = [];
      state.lastHitCueIdx = -1;
      updateNativeCaptionVisibility();
      return;
    }
    var render = [];
    for (var ci = 0; ci < state.clips.length; ci++) {
      var clip = state.clips[ci];
      var translated = state.clipState[ci] === "done" ? state.clipUnits[ci] : null;
      if (clip && translated && translated.length) {
        for (var ti = 0; ti < translated.length; ti++) {
          var unit = translated[ti];
          render.push({
            unitId: "block:" + ci + ":" + ti,
            sourceFingerprint: state.timelineSnapshot.sourceFingerprint || "",
            tokenStart: null,
            tokenEnd: null,
            start: unit.startMs,
            end: unit.endMs,
            originalText: unit.originalText,
            translation: unit.translation,
            clipIdx: ci,
          });
        }
      } else if (clip) {
        for (var fi = 0; fi < clip.cues.length; fi++) {
          var cue = clip.cues[fi];
          render.push({
            unitId: cue.unitId || "source:" + ci + ":" + fi,
            sourceFingerprint: cue.sourceFingerprint || clipCueFingerprint(clip),
            tokenStart: Number.isInteger(cue.tokenStart) ? cue.tokenStart : null,
            tokenEnd: Number.isInteger(cue.tokenEnd) ? cue.tokenEnd : null,
            start: cue.start,
            end: cue.end,
            originalText: cue.content,
            translation: null,
            clipIdx: ci,
          });
        }
      }
    }
    render.sort(function (a, b) { return a.start - b.start || a.end - b.end; });
    // 去重叠必须在这里做 —— 整条时间线只有汇合后才完整。
    //
    // materializeReadableSemanticUnits 里的去重叠只看得见**单个块**，块与块之间没人管；
    // 而滚动窗口 ASR 轨（YouTube 自动字幕）相邻 cue 天然大幅交叉（实测 DGdsIrAjp3k
    // 188/202 条重叠），块边界两侧的屏于是重叠上屏，播放器同时命中两屏 —— 用户看到
    // 的现象是「译文和原文错位、串行」。
    //
    // 只截 end、不动 start：出现时刻是唯一必须精确贴合音轨的量（红线）。
    Core.enforceDisplayMonotonicity(render, Core.BLOCK_MIN_DISPLAY_MS, {
      startKey: "start", endKey: "end",
    });
    state.renderUnits = render;
    updateNativeCaptionVisibility();
    state.lastHitCueIdx = -1;
  }

  /* =====================================================
   * 渲染叠加层
   * ===================================================== */

  function playerEl() {
    return document.querySelector(SITE.playerSelector);
  }

  function videoEl() {
    return document.querySelector(SITE.videoSelector);
  }

  function currentTimeMs() {
    var v = state.videoEl || videoEl();
    return v ? Math.floor(v.currentTime * 1000) : 0;
  }

  /** 确保叠加层 DOM 存在并挂到当前播放器上（全屏/影院/SPA 换播放器时重挂） */
  function ensureRenderer() {
    var player = playerEl();
    if (!player) return;
    // 已存在且仍挂在当前播放器下 → 只刷新样式
    if (state.renderer && state.renderer.parentNode === player) {
      applyStyleVars();
      return;
    }
    // 渲染器还在但挂错了父节点（播放器被换/重建）→ 迁移到当前播放器
    if (state.renderer) {
      try {
        player.appendChild(state.renderer);
      } catch (e) {}
      applyStyleVars();
      return;
    }
    var r = document.createElement("div");
    r.className = "dualsub-renderer";
    var trans = document.createElement("div");
    trans.className = "dualsub-subtitle dualsub-trans";
    var orig = document.createElement("div");
    orig.className = "dualsub-subtitle dualsub-orig";
    // 译文在上 / 原文在上 由 transOnTop 决定
    if (config.transOnTop) {
      r.appendChild(trans);
      r.appendChild(orig);
    } else {
      r.appendChild(orig);
      r.appendChild(trans);
    }
    r._trans = trans;
    r._orig = orig;
    player.appendChild(r);
    state.renderer = r;
    injectStyleOnce();
    applyStyleVars();
  }

  function clearRenderer() {
    restoreNativeCaptions();
    teardownFontObserver();
    if (state.renderer && state.renderer.parentNode) {
      state.renderer.parentNode.removeChild(state.renderer);
    }
    state.renderer = null;
  }

  var STYLE_ID = "dualsub-style";
  function injectStyleOnce() {
    if (document.getElementById(STYLE_ID)) return;
    var css = [
      ".dualsub-renderer{",
      "  position:absolute; inset:0; direction:ltr;",
      "  z-index:60; text-align:center; pointer-events:none;",
      "  display:flex; flex-direction:column; align-items:center; gap:2px;",
      "  padding:0 2%; box-sizing:border-box;",
      "}",
      SITE.id === "youtube" ? ".html5-video-player:not(.ytp-autohide) > .dualsub-renderer{ --ds-controls:76px; }" : "",
      SITE.id === "youtube" ? ".html5-video-player.ytp-fullscreen:not(.ytp-autohide) > .dualsub-renderer{ --ds-controls:96px; }" : "",
      ".dualsub-subtitle{",
      "  display:inline-block; max-width:100%; line-height:1.25; box-sizing:border-box;",
      "  font-size:calc(var(--ds-fontsize,22px) * var(--ds-fit-scale,1));",
      "  color:var(--ds-color,#fff);",
      "  font-family:var(--ds-fontfamily,'YouTube Noto',Roboto,Arial,sans-serif);",
      "  font-weight:var(--ds-fontweight,500);",
      "  white-space:nowrap; overflow:visible;",
      "  -webkit-text-stroke:var(--ds-stroke-width,0);",
      "  paint-order:stroke fill;",
      "  text-shadow:none;",
      "}",
      ".dualsub-trans.dualsub-pending{ opacity:0.55; font-style:italic; }",
      ".dualsub-trans.dualsub-capretry{ opacity:0.5; font-size:0.85em; }",
      ".dualsub-trans.dualsub-failed{ opacity:0.6; font-style:italic; color:#ff8a8a; }",
      ".dualsub-hidden{ display:none !important; }",
      // 原生字幕容器的选择器来自站点适配器（YouTube 与 Netflix 结构不同）
      // 不点击 CC、不切轨，不写入网站偏好。播放器重建或换字幕节点时规则自动重新匹配。
      ".dualsub-hide-native-captions " + SITE.nativeCaptionSelector + "{ display:none !important; opacity:0 !important; pointer-events:none !important; }",
      SITE.id === "youtube" ? ".dualsub-hide-native-captions video.html5-main-video::-webkit-media-text-track-container{ display:none !important; }" : "",
    ].join("\n");
    var styleEl = document.createElement("style");
    styleEl.id = STYLE_ID;
    styleEl.textContent = css;
    document.documentElement.appendChild(styleEl);
  }

  /** 播放器与预览共用 Core.subtitleStyles；两行各自的字体/字号/颜色互不覆盖。 */
  function applyStyleVars() {
    var r = state.renderer;
    if (!r) return;
    var player = playerEl();
    var st = Core.subtitleStyles(config, player ? player.clientHeight : 480);
    // 侧距由外层承担，让原有 fitSubtitleRows 直接量到扣除侧距后的宽度。
    Object.assign(r.style, st.container);
    r.style.marginInline = st.sideInset;
    r.classList.remove("dualsub-bg");
    [[r._orig, st.orig], [r._trans, st.trans]].forEach(function (pair) {
      var row = pair[0], style = pair[1];
      if (!row) return;
      var inline = Object.assign({}, style);
      delete inline.fontSize;
      delete inline.color;
      row.style.cssText = "";
      Object.assign(row.style, inline);
      row.style.setProperty("--ds-fontsize", style.fontSize);
      row.style.setProperty("--ds-color", style.color);
    });
    fitSubtitleRows();
    setupFontObserver(player);
    // 重排译文/原文顺序；顺序切换只换节点，不重建播放器或重新取译文。
    if (r._trans && r._orig) {
      if (config.transOnTop && r.firstChild !== r._trans) {
        r.insertBefore(r._trans, r._orig);
      } else if (!config.transOnTop && r.firstChild !== r._orig) {
        r.insertBefore(r._orig, r._trans);
      }
    }
  }

  function updateNativeCaptionVisibility() {
    var player = playerEl();
    if (state.captionOwner && state.captionOwner !== player) restoreNativeCaptions();
    if (!player) return;
    if (!config.enabled || !state.renderer || config.hideNativeCaptions === false || state.renderer.parentNode !== player) {
      player.classList.remove("dualsub-hide-native-captions");
      state.captionOwner = null;
      return;
    }
    var domHasDualsubText = state.renderer && (
      String(state.renderer._orig && state.renderer._orig.textContent || "").trim() !== "" ||
      String(state.renderer._trans && state.renderer._trans.textContent || "").trim() !== ""
    );
    var timelineHasDualsubText = state.renderUnits.some(function (u) {
      return u && (String(u.originalText || "").trim() !== "" || String(u.translation || "").trim() !== "");
    });
    var active = !!(domHasDualsubText || timelineHasDualsubText);
    player.classList.toggle("dualsub-hide-native-captions", active);
    state.captionOwner = active ? player : null;
  }

  function restoreNativeCaptions() {
    var player = state.captionOwner || playerEl();
    if (player) player.classList.remove("dualsub-hide-native-captions");
    state.captionOwner = null;
  }

  /**
   * 按当前播放器高度算实际字号写 CSS 变量（全屏放大、退出缩小）。
   * fontSize 配置语义为"基准高度(480)下的字号"，Core.computeFontPx 同比缩放并 clamp。
   * 取不到高度（加载早期）时回落基准字号。每次调用顺带确保 ResizeObserver 已挂在当前播放器。
   */
  function fitSubtitleRows() {
    var r = state.renderer;
    if (!r) return;
    // 先一起复位，再一起测量，不能在读取第二行前写回第一行、再次强制布局。
    var rows = [r._orig, r._trans].filter(Boolean);
    rows.forEach(function (row) { row.style.setProperty("--ds-fit-scale", "1"); });
    var available = Math.max(1, r.clientWidth * 0.96);
    var widths = rows.map(function (row) { return row.scrollWidth; });
    rows.forEach(function (row, i) {
      var natural = widths[i];
      // 字号只做小幅安全调整；0.85 以下属于分段失败，必须显式标记，不能用小字掩盖。
      var scale = natural > available ? Math.max(0.85, available / natural) : 1;
      row.style.setProperty("--ds-fit-scale", String(Math.round(scale * 1000) / 1000));
      row.classList.toggle("dualsub-overflow", natural * scale > available + 1);
    });
  }

  /**
   * 在播放器上挂 ResizeObserver：尺寸变化（全屏/影院/窗口缩放）时重算字号。
   * 幂等：已观察当前播放器则跳过；播放器换了先 disconnect 旧的再观察新的。
   * 环境无 ResizeObserver 时静默降级（仍有 applyFontSize 在样式刷新/重挂时兜底）。
   */
  function setupFontObserver(player) {
    if (typeof ResizeObserver === "undefined") return;
    if (!player) return;
    if (state.fontObserver) {
      if (state.fontObserver._target === player) return; // 已在观察当前播放器
      teardownFontObserver(); // 播放器换了 → 解绑旧的
    }
    var ro = new ResizeObserver(function () {
      if (!state.renderer) return;
      applyStyleVars();
    });
    try {
      ro.observe(player);
      ro._target = player;
      state.fontObserver = ro;
    } catch (e) {}
  }

  function teardownFontObserver() {
    if (state.fontObserver) {
      try {
        state.fontObserver.disconnect();
      } catch (e) {}
      state.fontObserver = null;
    }
  }

  /* =====================================================
   * 运行循环 + 生命周期（低配机占用优化）
   * -----------------------------------------------------
   * 原实现：timeupdate 监听 + setInterval(250) 双触发，每次都线性扫 cue +
   * 无条件 prefetch，即使字幕没变也每秒约 4 次全量计算；定时器/监听器还泄漏。
   * 现实现：
   *  - 单一节流渲染循环（250ms）。cue 未变化 → 提前 return，零 DOM/查找工作。
   *  - 预取与渲染解耦：单独 1.5s 一次的低频循环。
   *  - 二分查找 + 上次命中下标提示（Core.findCueIndexAt），大多数 tick O(1)。
   *  - 完整生命周期：所有 timer id / listener 引用都存下，切视频 / 禁用 /
   *    video 更换 / 标签页隐藏 / 暂停时彻底停循环、解绑，空闲零开销。
   *  - seek 防抖：拖动进度条停稳后才翻目标 clip。
   * ===================================================== */

  /** 注册监听器并记账，便于 teardown 统一解绑（杜绝泄漏） */
  function addListener(target, type, fn, opts) {
    if (!target) return;
    target.addEventListener(type, fn, opts);
    state.listeners.push({ target: target, type: type, fn: fn, opts: opts });
  }

  function removeAllListeners() {
    for (var i = 0; i < state.listeners.length; i++) {
      var l = state.listeners[i];
      try {
        l.target.removeEventListener(l.type, l.fn, l.opts);
      } catch (e) { console.warn("[dualsub] listener cleanup failed", l.type, e); }
    }
    state.listeners = [];
  }

  /**
   * 启动渲染循环(幂等)。仅在启用 + 有字幕时跑。
   *
   * 双驱动,缺一不可:
   *  1) 帧回调(requestVideoFrameCallback,无则 rAF)—— 提供精度。字幕出现时刻
   *     必须跟随视频时间,而非一个与视频无关的定时器。原先仅 250ms setInterval
   *     使每条字幕平均晚 127ms、最坏晚 248ms(449 单元中 17.8% 晚于 200ms),
   *     且时长不足一个 tick 的短单元被整条跳过(实测 5 条 <250ms)。
   *  2) 定时器保底 —— 提供活性。rVFC **只在真正合成新视频帧时**触发:无媒体源、
   *     缓冲、暂停、隐藏标签页都不产帧,单靠它会完全停摆(CI headless replay
   *     即因此漏掉两个语义单元没画出来)。保底节拍确保任何情况下都在推进。
   *
   * 两者都调用同一个 onRenderTick,后者按 lastRenderedKey 去重,重复调用无副作用。
   * 低配机上帧回调随浏览器降帧自动降频,页面隐藏时浏览器暂停回调,占用不高于原方案。
   */
  function startRenderLoop() {
    if (state.renderTimer != null || state.renderFrameHandle != null) return;
    if (!config.enabled || !state.cues.length) return;

    // 保底节拍:始终存在,与帧回调并存(onRenderTick 幂等,不会重复画)
    state.renderTimer = setInterval(onRenderTick, RENDER_FALLBACK_INTERVAL_MS);

    var v = state.videoEl;
    if (v && typeof v.requestVideoFrameCallback === "function") {
      state.renderDriver = "vfc";
      var stepVfc = function () {
        state.renderFrameHandle = null;
        if (state.renderDriver !== "vfc") return;
        onRenderTick();
        var vid = state.videoEl;
        if (vid && typeof vid.requestVideoFrameCallback === "function") {
          state.renderFrameHandle = vid.requestVideoFrameCallback(stepVfc);
        }
      };
      state.renderFrameHandle = v.requestVideoFrameCallback(stepVfc);
      return;
    }

    if (typeof requestAnimationFrame === "function") {
      state.renderDriver = "raf";
      var stepRaf = function () {
        state.renderFrameHandle = null;
        if (state.renderDriver !== "raf") return;
        onRenderTick();
        state.renderFrameHandle = requestAnimationFrame(stepRaf);
      };
      state.renderFrameHandle = requestAnimationFrame(stepRaf);
      return;
    }

    state.renderDriver = "interval"; // 只有保底节拍
  }
  function stopRenderLoop() {
    var driver = state.renderDriver;
    var handle = state.renderFrameHandle;
    state.renderDriver = null;
    state.renderFrameHandle = null;
    if (handle != null) {
      try {
        if (driver === "vfc" && state.videoEl && typeof state.videoEl.cancelVideoFrameCallback === "function") {
          state.videoEl.cancelVideoFrameCallback(handle);
        } else if (driver === "raf" && typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(handle);
        }
      } catch (e) { console.warn("[dualsub] render frame cancellation failed", driver, e); }
    }
    if (state.renderTimer != null) {
      clearInterval(state.renderTimer);
      state.renderTimer = null;
    }
  }

  /** 启动预取循环（幂等、低频，与渲染解耦） */
  function startPrefetchLoop() {
    if (state.prefetchTimer != null) return;
    if (!config.enabled || !state.clips.length) return;
    state.prefetchTimer = setInterval(function () {
      if (state.seeking) return; // 拖动中不预取（防抖统一在 seeked 后处理）
      prefetchAround(currentTimeMs(), false);
    }, PREFETCH_INTERVAL_MS);
  }
  function stopPrefetchLoop() {
    if (state.prefetchTimer != null) {
      clearInterval(state.prefetchTimer);
      state.prefetchTimer = null;
    }
  }

  /** 视频在播放且页面可见时才需要渲染循环；否则停掉省占用 */
  function loopsShouldRun() {
    if (!config.enabled || !state.cues.length) return false;
    if (document.hidden) return false;
    var v = state.videoEl;
    if (!v) return false;
    return !v.paused && !v.ended;
  }

  /** 按当前状态决定起停循环（播放/暂停/可见性变化时调用） */
  function syncLoops() {
    if (loopsShouldRun()) {
      startRenderLoop();
      startPrefetchLoop();
    } else {
      stopRenderLoop();
      // v0.11.17：暂停保留预取。用户暂停等预翻译是明确意图，旧版暂停即停
      // 预取循环，等待只等 seek 瞬间已发出的请求。窗口全部 done/failed 后
      // 预取轮次自然无事可做；页面隐藏/禁用/结束仍停。
      var v = state.videoEl;
      if (config.enabled && state.cues.length && !document.hidden && v && !v.ended &&
          state.segmentationMode !== "fallback" && prefetchWindowIncomplete(playbackPlan(currentTimeMs()))) {
        startPrefetchLoop();
      } else {
        stopPrefetchLoop();
      }
    }
  }

  /**
   * 绑定 video 的生命周期事件，建立单一渲染循环。
   * 每次调用先彻底 teardown 旧绑定（切 video / SPA 换视频时防泄漏）。
   */
  function bindVideo() {
    var v = videoEl();
    if (!v) return;
    // 同一 video 已绑定：只确保循环状态正确即可
    if (state.videoEl === v && state.listeners.length) {
      syncLoops();
      return;
    }
    // 换了 video（或首次）：清掉旧的一切
    var continueWait = config.enabled && config.waitForFirstTranslation && !state.firstClipReady && state.waitPausedAt != null;
    var waitStartedAt = state.waitPausedAt;
    teardownRuntime(false);
    state.videoEl = v;

    // 暂停时只保留未完成的预取，结束时停掉循环。
    addListener(v, "play", function () { acceptUserPlay(v); syncLoops(); });
    addListener(document, "pointerdown", function (e) {
      if (!e.isTrusted || e.button !== 0 || !v.paused || state.waitPausedAt == null) return;
      var t = e.target;
      if (t === v || t?.closest?.(".ytp-play-button, .ytp-large-play-button, [data-uia='control-play-pause']")) markUserPlayIntent();
    }, true);
    addListener(document, "keydown", function (e) {
      if (!e.isTrusted || e.repeat || e.altKey || e.ctrlKey || e.metaKey || e.isComposing ||
          !v.paused || state.waitPausedAt == null || ![" ", "k", "K"].includes(e.key)) return;
      var t = e.target;
      if (!t || t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) ||
          t.closest?.('[role="textbox"], [role="searchbox"], [role="combobox"]')) return;
      if (t === v || t === document.body || t === document.documentElement ||
          (t.closest?.(".html5-video-player, .watch-video")?.contains(v) &&
           (!t.closest?.('button, [role="button"]') || t.closest?.(".ytp-play-button")))) markUserPlayIntent();
    }, true);
    addListener(v, "playing", syncLoops);
    addListener(v, "pause", function () {
      onRenderTick(); // 暂停瞬间补刷一帧，保证停在正确字幕
      syncLoops();
    });
    addListener(v, "ended", function () {
      setRendererText("", "", false);
      syncLoops();
    });
    // seek：拖动进度条防抖，停稳后才翻目标 clip
    addListener(v, "seeking", onSeeking);
    addListener(v, "seeked", onSeeked);
    // 标签页切到后台 → 停循环；切回来恢复
    addListener(document, "visibilitychange", function () {
      syncLoops();
      if (!document.hidden) onRenderTick();
    });

    if (continueWait) {
      state.waitPausedAt = waitStartedAt;
      if (!state.clips.length) beginWait(-1);
      else maybePauseForFirstTranslation(clipIdxAt(currentTimeMs()));
    }
    syncLoops();
    onRenderTick(); // 立即渲染一帧（暂停在某处加载时也能先显原文）
  }

  function onSeeking() {
    state.seeking = true;
    if (state.seekTimer != null) clearTimeout(state.seekTimer);
    state.seekTimer = null;
    // v0.11.18：seek 开始立即清旧渲染，防暂停期间旧句与落点句交替闪现。
    lastRenderedKey = "";
    state.lastHitCueIdx = -1;
    if (typeof setRendererText === "function") setRendererText("", "", false);
  }
  function playerShowingAd(player) {
    var classes = (player || state.renderer?.parentElement)?.classList;
    return classes && (classes.contains("ad-showing") || classes.contains("ad-interrupting"));
  }
  function onSeeked() {
    if (state.seekTimer != null) clearTimeout(state.seekTimer);
    // 等待期间手动播放或到达上限后，不让同一次拖动的延迟回调重新夺回播放权。
    var newLanding = state.seeking && state.firstClipReady && state.waitPausedAt == null;
    // 只防抖等待门和预取。seeked 已有落点时钟，已译屏不必等这个定时器。
    var timer = state.seekTimer = setTimeout(function () {
      if (state.seekTimer !== timer) return;
      state.seekTimer = null;
      state.seeking = false;
      var ms = currentTimeMs();
      var idx = clipIdxAt(ms), v = state.videoEl;
      // 只为播放中跨段跳到未翻译的内容重用首译等待。命中落点就播，不等后段。
      if (newLanding && state.firstClipReady && config.enabled && config.waitForFirstTranslation &&
          v && !v.paused && !v.ended && !document.hidden && !playerShowingAd() &&
          state.segmentationMode !== "fallback" && !state.accessError && config.apiBaseUrl && config.apiModel && config.apiKey &&
          idx >= 0 && idx !== state.currentClipIdx && ms < state.clips[idx].endMs &&
          !state.clipUnits[idx]?.length && state.clipState[idx] !== "failed") {
        state.firstClipReady = false;
        maybePauseForFirstTranslation(idx);
      } else if (!state.firstClipReady && state.waitPausedAt != null) maybePauseForFirstTranslation(idx);
      prefetchAround(ms, true, true); // 仅目标块有一次跳过冷却的机会
      requestRender();
      syncLoops();
    }, SEEK_SETTLE_MS);
    requestRender(); // 暂停时没有帧回调，也同步补刷落点
  }

  /** 强制下一帧重渲染（清缓存键），并在循环没跑时（暂停/隐藏）补刷一帧 */
  function requestRender() {
    lastRenderedKey = "";
    if (config.enabled && state.renderer) onRenderTick();
  }

  var lastRenderedKey = "";
  /**
   * 单一渲染 tick：找当前 cue，未变化则提前 return（idle 零工作）。
   * 不在这里做预取（预取已解耦到独立低频循环）。
   */
  function onRenderTick() {
    if (!config.enabled || !state.renderer || !state.renderUnits.length) return;

    // SPA 换片自检：URL 的 videoId 一变，上一部片的渲染立刻作废。
    //
    // 不能等新 manifest 到达再清 —— manifest 由 main.js 3 秒轮询产出，且要过
    // 「播放器就绪 / 已开播 / 轨道挂上 / pot 签名齐备」四道关，慢时远超一轮。
    // 这段窗口里 renderUnits 还是上一部片的，字幕就挂在新片画面上。
    // browser-replay 的 spa-switch-stale 场景复现了它：去掉本段后，切换 URL
    // 900ms 之后仍有 9 帧上一部片的双语字幕留在新片上。
    // main.js 的 checkRoute 只清它自己的 lastSignature，管不到本层渲染。
    //
    // 放在渲染 tick 里而不是另起定时器：这个 tick 本来就在跑（250ms 兜底 +
    // 帧回调），且上面那行 `!state.renderUnits.length` 已经把「无字幕可残留」
    // 的情况挡在门外 —— 正是不需要检查的时候它才不检查。另起 setInterval 会
    // 在没有字幕、甚至没在看视频时也持续唤醒页面，低配设备上是白烧电。
    // 判据取 location.href 而非 MAIN world 传来的值：换片这件事页面 URL 自己
    // 就是权威信号。YouTube 与 Netflix 共用 Core.pageVideoId 的站点适配表。
    var pageId = currentPageVideoId();
    if (pageId && state.videoId && pageId !== state.videoId) {
      // 清空 videoId 与轨道身份，让随后到达的 manifest 走 changedVideo 分支，
      // 避免新旧 id 相同时（同片重进）漏掉轨道身份重锁。
      state.videoId = null;
      state.manifestIdentity = null;
      resetForNewVideo();
      return;
    }

    if (state.seeking && state.seekTimer == null) return; // 仍在拖动，尚未收到 seeked
    // 渲染器被播放器重建踢出 DOM（全屏/影院/SPA）→ 重挂（isConnected 是 O(1)）
    if (!state.renderer.isConnected) {
      ensureRenderer();
      lastRenderedKey = "";
    }
    var ms = currentTimeMs();

    // 二分 + 上次命中提示：在渲染时间轴(renderUnits)上查当前行，大多数相邻 tick O(1)
    var ad = playerShowingAd();
    var unitIdx = ad ? -1 : Core.findCueIndexAt(state.renderUnits, ms, state.lastHitCueIdx);
    // 防抖中只显示当前时钟命中的已译屏；越过屏尾进入冷区时也要清屏。
    if (state.seeking && unitIdx !== -1 && !state.renderUnits[unitIdx].translation) unitIdx = -1;

    if (unitIdx === -1) {
      // 落在间隙/越界：仅当之前有字幕时才清一次（避免每 tick 重复写 DOM）。
      // 还要覆盖 wait-pause 占位的残留：占位由 maybePause/hold 直接 setRendererText
      // 写入，绕过了渲染循环 —— lastRenderedKey 此刻为空，旧条件永假，占位会一直
      // 挂到 ct 走进首个 clip（实测 27s 的片头空窗，用户全程看「翻译中…」）。
      // 判据补上「DOM 里还挂着 pending 标记」就清。
      var pendingStuck = state.renderer && state.renderer.querySelector(".dualsub-pending");
      if (state.lastHitCueIdx !== -1 || lastRenderedKey !== "" || pendingStuck || state.renderer.dataset.unitId) {
        state.lastHitCueIdx = -1;
        setRendererText("", "", false);
        lastRenderedKey = "";
      }
      return;
    }
    state.lastHitCueIdx = unitIdx;

    var unit = state.renderUnits[unitIdx];
    var trans = unit.translation;
    // cap 强制放行后的后台重试指示：当前块还没译出来时，用户在原文后面看到
    // 一个小角标，知道扩展没坏、正在补。不占独立行、不加动画（低配设备友好）。
    var capRetrying = state.renderer && state.renderer.dataset.capRetrying === "1" &&
      state.clipState[unit.clipIdx] !== "done";
    // 译文跨 cue 或在 cue 内换屏时，原文跟随同一屏。未翻好的单元已按源 cue 铺好。
    var sourceText = unit.originalText || "";
    var st = state.accessError && !trans ? "failed" : state.clipState[unit.clipIdx];
    // 高帧率下同屏不构造临时字符串和显示状态对象。不能只比较下标：
    // 缓存回填、错误恢复和同片重切可能在原位置替换文字、时间轴或身份。
    if (lastRenderedKey && lastRenderedKey.id === unit.unitId &&
        lastRenderedKey.fingerprint === unit.sourceFingerprint &&
        lastRenderedKey.start === unit.tokenStart && lastRenderedKey.end === unit.tokenEnd &&
        lastRenderedKey.source === sourceText && lastRenderedKey.trans === trans &&
        lastRenderedKey.status === st && lastRenderedKey.cap === capRetrying &&
        lastRenderedKey.mode === state.segmentationMode) return;
    // 未翻好时的指示标记（纯函数，见 core.clipDisplayFlags，便于单测）：
    //  - 有译文 → 都 false。
    //  - 无译文 + failed(达 maxFails) → 显「翻译失败」。
    //  - 无译文 + 未结案(undefined=未翻 / pending=在翻) → 显「翻译中…」。
    //  - error 显示重试提示。done 但该行无译文时只显示原文。
    // fallback 尚在等待完整语义边界，译文层保持空白；只有 semantic 走真实翻译状态。
    var flags = state.segmentationMode !== "fallback" ? Core.clipDisplayFlags(trans, st) : {
      failed: false,
      pending: false,
      retrying: false,
    };
    var failed = flags.failed;
    var pending = flags.pending;
    var retrying = !!flags.retrying;

    lastRenderedKey = { id: unit.unitId, fingerprint: unit.sourceFingerprint,
      start: unit.tokenStart, end: unit.tokenEnd, source: sourceText, trans: trans,
      status: st, cap: capRetrying, mode: state.segmentationMode };
    state.renderer.dataset.unitId = unit.unitId || "";
    state.renderer.dataset.tokenStart = String(unit.tokenStart);
    state.renderer.dataset.tokenEnd = String(unit.tokenEnd);
    state.renderer.dataset.sourceFingerprint = unit.sourceFingerprint || "";
    setRendererText(sourceText, trans, pending, failed, capRetrying, retrying);
  }

  /**
   * 写字幕文本。
   *  - orig/trans 为当前 cue 的原文/译文。
   *  - pending=true 且无译文时，按配置显示轻量"翻译中…"指示（不闪烁）。
   *  - failed=true 且无译文时，显示「翻译失败」标记（不静默当原文）。
   */
  function setRendererText(orig, trans, pending, failed, capRetrying, retrying) {
    var r = state.renderer;
    if (!r) return;
    if (!orig && !trans) {
      delete r.dataset.unitId;
      delete r.dataset.tokenStart;
      delete r.dataset.tokenEnd;
      delete r.dataset.sourceFingerprint;
    }
    // 原文行
    r._orig.textContent = config.showOriginal ? orig || "" : "";
    r._orig.classList.toggle("dualsub-hidden", !config.showOriginal || !orig);
    // 译文行：有译文显译文；翻译中显「翻译中…」；失败显「翻译失败」；
    // cap 强制放行后后台重试中显「↻ 后台补译中」（原文照常显示，角标弱提示）
    if (trans) {
      r._trans.textContent = trans;
      r._trans.classList.remove("dualsub-hidden", "dualsub-pending", "dualsub-failed", "dualsub-capretry");
    } else if (pending && !capRetrying && config.showLoading && orig) {
      r._trans.textContent = "翻译中…";
      r._trans.classList.remove("dualsub-hidden", "dualsub-failed", "dualsub-capretry");
      r._trans.classList.add("dualsub-pending");
    } else if (failed && config.showLoading && orig) {
      r._trans.textContent = state.accessError ? "翻译接口拒绝访问（" + state.accessError.code + "）" : "翻译失败";
      r._trans.classList.remove("dualsub-hidden", "dualsub-pending", "dualsub-capretry");
      r._trans.classList.add("dualsub-failed");
    } else if (retrying && config.showLoading && orig) {
      // v0.11.17：error 退避重试中显「重试中…」，不再整行隐藏
      r._trans.textContent = "重试中…";
      r._trans.classList.remove("dualsub-hidden", "dualsub-failed", "dualsub-capretry");
      r._trans.classList.add("dualsub-pending");
    } else if (capRetrying && config.showLoading && orig) {
      r._trans.textContent = "↻ 后台补译中";
      r._trans.classList.remove("dualsub-hidden", "dualsub-pending", "dualsub-failed");
      r._trans.classList.add("dualsub-capretry");
    } else {
      r._trans.textContent = "";
      r._trans.classList.add("dualsub-hidden");
      r._trans.classList.remove("dualsub-pending", "dualsub-failed", "dualsub-capretry");
    }
    updateNativeCaptionVisibility();
    fitSubtitleRows();
  }

  /**
   * 彻底清理运行时（定时器 + 监听器 + seek 防抖）。
   * full=true 时连 renderer 也移除（禁用扩展）；false 仅清循环/监听（换 video）。
   */
  function teardownRuntime(full) {
    clearWaitTimer();
    removeWaitPauseGuard(); // 必须先撤 guard，再释放本方暂停，否则禁用后会再被按停
    state.waitPausedAt = null;
    stopRenderLoop();
    stopPrefetchLoop();
    stopRetryScheduler();
    clearTrackRetryTimer();
    if (state.seekTimer != null) {
      clearTimeout(state.seekTimer);
      state.seekTimer = null;
    }
    removeAllListeners();
    resumeOwnedWaitVideo(); // 解绑后续播，避免同步 play/playing 事件重启已拆除的循环
    state.seeking = false;
    state.videoEl = null;
    state.lastHitCueIdx = -1;
    if (full) {
      state.pendingTrackWait = false;
      clearRenderer();
      restoreNativeCaptions();
      lastRenderedKey = "";
    }
  }

  /* =====================================================
   * 与 popup 通信（chrome.runtime.onMessage）
   * ===================================================== */
  function notifyPopupTracks() {
    try {
      chrome.runtime.sendMessage({
        type: "tracks-updated",
        origin: location.origin,
        videoId: state.videoId,
        tracks: state.tracks.map(function (t) {
          return { code: t.code, name: t.name, languageCode: t.languageCode, kind: t.kind, pending: !!t.pending };
        }),
      });
    } catch (e) {
      // fail-soft-ok: popup 是可选接收者，关闭时通知可丢弃；再次打开会用 get-state 拉取当前轨道。
    }
  }

  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (!msg || !msg.type) return;

    if (msg.type === "get-state") {
      sendResponse({
        config: config,
        tracks: state.tracks.map(function (t) {
          return { code: t.code, name: t.name, languageCode: t.languageCode, kind: t.kind, pending: !!t.pending };
        }),
        videoId: state.videoId,
        segmentationMode: state.segmentationMode,
        playbackStatus: !config.enabled ? "已关闭" : state.accessError ? state.accessError.message + "。保存设置后重试" : state.trackFailure ? "源字幕加载失败" : !state.videoId ? "等待播放器提供字幕" :
          !state.tracks.length ? "等待源字幕" : !state.activeTrack ? (state.tracks.some(function (t) { return t.pending; }) ? "等待所选语言的源字幕" : "当前没有需要翻译的源字幕") :
          !state.cues.length ? "正在读取源字幕" : !config.apiBaseUrl || !config.apiKey || !config.apiModel ? "请配置翻译 API" :
          state.waitPausedAt != null ? "正在等待首段译文" :
          state.clipState[clipIdxAt(currentTimeMs())] === "done" ? "双语字幕已就绪" : "后台补译中",
        apiUsage: Object.assign({}, usageSnapshot()),
      });
      return true;
    }

    if (msg.type === "set-config") {
      if (msg.config && msg.config.targetLang != null && !Core.normalizeTargetLang(msg.config.targetLang)) {
        sendResponse({ ok: false, error: "当前版本仅支持简体中文译文（zh-Hans）" });
        return true;
      }
      var prevSource = config.sourceLang;
      var prevEnabled = config.enabled;
      var prevModel = config.apiModel;
      var prevTarget = config.targetLang;
      var prevBase = config.apiBaseUrl;
      var prevMode = config.apiMode;
      var prevKey = config.apiKey;
      var prevPrompt = config.systemPrompt;
      var prevReasoning = config.reasoningEffort;
      var prevMaxLineChars = config.maxLineChars;
      config = Core.migrateConfig(Object.assign({}, config, msg.config || {}));
      if (config.enabled && !config.waitForFirstTranslation && state.waitPausedAt != null) releaseWaitPause();
      saveConfig();
      // 样式即时生效
      applyStyleVars();
      // 用户改了 API/语言/模型 → 视为手动重试：清退避，让停掉的 clip 能重翻
      var apiChanged =
        config.apiBaseUrl !== prevBase || config.apiMode !== prevMode ||
        config.apiKey !== prevKey ||
        config.apiModel !== prevModel ||
        config.targetLang !== prevTarget ||
        config.systemPrompt !== prevPrompt ||
        config.reasoningEffort !== prevReasoning ||
        config.maxLineChars !== prevMaxLineChars;
      var translationIdentityChanged =
        config.apiBaseUrl !== prevBase || config.apiMode !== prevMode ||
        config.apiModel !== prevModel ||
        config.targetLang !== prevTarget ||
        config.systemPrompt !== prevPrompt ||
        config.reasoningEffort !== prevReasoning ||
        config.maxLineChars !== prevMaxLineChars;
      if (state.accessError) {
        state.accessError = null;
        apiChanged = true;
      }
      if (apiChanged) {
        invalidateRuntimeRequests();
        state.clipBackoff = {};
        // 配置变了（换 key/base/model 等）就是一次全新尝试：复活记账一并清掉，
        // 否则上一轮用掉机会的块在新配置下也拿不到重试。
        state.clipRevived = {};
        state.clipInflight = {};
        // model/语言变了，旧译文已不适用 → 丢内存缓存重翻（持久缓存按新 key 自然不命中）
        if (translationIdentityChanged) {
          state.clipUnits = {};
          state.renderUnits = [];
          state.clipState = {};
          if (state.timelineSnapshot) {
            state.timelineSnapshot = Core.createTimelineSnapshot({
              revision: state.timelineSnapshot.revision + 1,
              videoId: state.timelineSnapshot.videoId,
              trackCode: state.timelineSnapshot.trackCode,
              timeline: state.timelineSnapshot.timeline,
              units: state.timelineSnapshot.units,
            });
          }
        } else {
          // 仅 base/key 变：把 error/failed 态清掉以便重试，已成功的保留
          for (var ci in state.clipState) {
            if (state.clipState[ci] === "error" || state.clipState[ci] === "failed") state.clipState[ci] = undefined;
          }
        }
      }
      if (!config.enabled) {
        // 禁用先失效代际并主动取消，再拆循环/DOM；任何迟到 continuation 都无法提交。
        invalidateRuntimeRequests();
        state.timelineEpoch++;
                teardownRuntime(true);
      } else {
        ensureRenderer();
        // 源语言变了 → 重新选轨并重载
        if (config.sourceLang !== prevSource || !prevEnabled) {
          var track = pickTrack(state.tracks, config.sourceLang);
          // 与 onManifest 同一判据：已判定为中文源的轨当作无可用轨。
          // 不在这里短路的话，用户切到这条轨会白拉一次整轨再被 loadTrack 拦下 ——
          // 结果一样但多一次请求，且让「中文源不介入」有了两套判断。
          if (track && state.skippedChineseTracks[trackIdentity(track)]) track = null;
          if (track) {
            switchTrack(track); // 单一 transition：先取消旧轨，再加载新轨
          } else {
            // 选不到轨（无此语言，或源轨是中文 → 本扩展不介入）。必须走
            // 和 onManifest 无可用轨分支同一条清理路径：bindVideo() 只重绑
            // 播放循环，不清 renderUnits、不摘 dualsub-hide-native-captions，
            // 于是上一条轨的字幕会一直挂在画面上，同时原生字幕仍被隐藏 ——
            // 用户从英文切到中文源就会两头都没有正确字幕。
            // 顺序：先 reset 再 bindVideo。reset 里的 clearRenderer() 会把
            // state.renderer 置 null，而 bindVideo 不依赖 renderer 存在 ——
            // 它只绑 <video> 事件并 syncLoops()，其中 onRenderTick 首行
            // `!state.renderer` 早返回、setRendererText 首行 `if (!r) return`。
            // renderer 保持 null 正是本扩展「不介入」的状态：
            // updateNativeCaptionVisibility 见 !state.renderer 就摘掉
            // hide-native-captions，原生字幕因此可见。用户再切回外语源时，
            // 本分支上游的 ensureRenderer() 会重新建好 renderer。
            resetForNewVideo();
            bindVideo();
          }
        } else if (apiChanged || !prevEnabled) {
          // 配置变了但轨道没变：重绑循环、立即按当前播放位置重新预取并刷新
          bindVideo();
          prefetchAround(currentTimeMs(), true);
          requestRender();
        } else {
          // 仅样式/显示项变化：刷新一帧即可
          requestRender();
        }
      }
      sendResponse({ ok: true });
      return true;
    }

    if (msg.type === "prepare-full-srt") {
      if (msg.confirmed !== true) {
        sendResponse({ ok: false, error: "需要明确确认全轨翻译费用" });
        return true;
      }
      if (!config.enabled || !state.clips.length || !config.apiBaseUrl || !config.apiModel) {
        sendResponse({ ok: false, error: "当前轨道或翻译配置尚未就绪" });
        return true;
      }
      var startedJob = startFullSrtPreparation();
      sendResponse(Object.assign({ ok: true }, fullSrtStatus(), { id: startedJob.id }));
      return true;
    }

    if (msg.type === "cancel-full-srt") {
      if (state.srtJob && state.srtJob.status === "running") {
        state.srtJob.cancelRequested = true;
        state.srtJob.status = "cancelling";
      }
      sendResponse(Object.assign({ ok: true }, fullSrtStatus()));
      return true;
    }

    if (msg.type === "full-srt-status") {
      sendResponse(Object.assign({ ok: true }, fullSrtStatus()));
      return true;
    }

    if (msg.type === "export-srt") {
      // popup 请求导出当前视频双语 SRT：返回已翻译的渲染单元（clip 渲染单元优先、原文兜底）+ 元信息。
      // 时间轴重建一次确保最新；renderUnits 内部用 start/end，转成 startMs/endMs 供 Core.buildSrt。
      rebuildRenderTimeline();
      var exportSnapshot = state.timelineSnapshot;
      var realUnits = state.renderUnits.filter(function (u) {
        return u && String(u.originalText || "").trim() !== "";
      });
      var allTranslated = realUnits.length > 0 && realUnits.every(function (u) {
        return String(u.translation || "").trim() !== "";
      }) && state.clips.length > 0 && state.clips.every(function (clip, idx) {
        return state.clipState[idx] === "done" && isClipTranslationComplete(clip, state.clipUnits[idx]);
      });
      sendResponse({
        ok: allTranslated,
        videoId: state.videoId,
        targetLang: config.targetLang,
        sourceFingerprint: exportSnapshot ? exportSnapshot.sourceFingerprint : "",
        snapshotRevision: state.timelineEpoch,
        missingUnits: realUnits.filter(function (u) { return !String(u.translation || "").trim(); }).length,
        preparation: fullSrtStatus(),
        units: state.renderUnits.map(function (u) {
          return {
            unitId: u.unitId,
            tokenStart: u.tokenStart,
            tokenEnd: u.tokenEnd,
            startMs: u.start,
            endMs: u.end,
            originalText: u.originalText,
            translation: u.translation,
          };
        }),
      });
      return true;
    }

  });

  /* =====================================================
   * 启动
   * ===================================================== */
  loadConfig().then(function () {
    // 配置就绪。轨道由 main.js 的 RPC 推来后触发 onManifest。
    if (config.enabled) {
      // 播放器可能已就绪，尝试挂渲染器（轨道来了才会真正显示）
      ensureRenderer();
    }
  });
})();

