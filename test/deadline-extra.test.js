// Regression: chatCompletion 的一个逻辑 opts.timeoutMs 必须同时覆盖
// reasoning_effort 兼容性重试与响应解码——慢 400 之后的重试不得重置计时，
// 截止后不得再发起新请求（哪怕解码不理会 abort 信号）。
// 全部离线：合成 fetchImpl，不涉及真实字幕/模型。
'use strict';
const assert = require('assert');
const Core = require('../core.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function jsonResponse(ok, status, obj) {
  return {
    ok, status,
    headers: { get: () => 'application/json' },
    json: async () => obj,
    text: async () => JSON.stringify(obj),
  };
}

// 等待 ms；若 signal 先 abort 则按 AbortError 拒绝（模拟会被打断的传输）。
function abortableWait(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    };
    if (signal && signal.aborted) onAbort();
    else if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

let passed = 0;
const failures = [];
async function caseTest(name, fn) {
  try {
    await fn();
    passed++;
    console.log('PASS ' + name);
  } catch (e) {
    failures.push(name);
    console.error('FAIL ' + name + '\n  ' + (e && e.stack ? e.stack : e));
  }
}

(async () => {
  await caseTest('预算内的快速兼容重试照常成功，且只去掉 reasoning_effort', async () => {
    let calls = 0;
    const seen = [];
    const start = performance.now();
    const content = await Core.chatCompletion({
      apiBaseUrl: 'https://deadline-fast.test/v1', apiKey: 'synthetic-key', apiModel: 'fast-model',
      reasoningEffort: 'medium', timeoutMs: 500, systemContent: 'sys', userContent: 'usr',
      fetchImpl: async (url, opts) => {
        calls++;
        const body = JSON.parse(opts.body);
        seen.push({ url, headers: opts.headers, body });
        if (calls === 1) {
          assert.ok('reasoning_effort' in body, '首次请求应携带 reasoning_effort');
          await sleep(20);
          return jsonResponse(false, 400, { error: { message: 'Unsupported parameter: reasoning_effort' } });
        }
        assert.ok(!('reasoning_effort' in body), '重试请求不得再携带 reasoning_effort');
        return jsonResponse(true, 200, { choices: [{ message: { content: 'recovered' } }] });
      },
    });
    assert.strictEqual(content, 'recovered');
    assert.strictEqual(calls, 2, '快速重试必须保留：预算内必须真的重发一次');
    assert.ok(performance.now() - start < 480, '快速路径不得被拖慢');
    // 端点/模型/头/请求体（除被去掉的字段外）必须保持不变。
    assert.strictEqual(seen[1].url, seen[0].url);
    assert.deepStrictEqual(seen[1].headers, seen[0].headers);
    assert.strictEqual(seen[1].body.model, seen[0].body.model);
    assert.strictEqual(seen[1].body.temperature, seen[0].body.temperature);
    assert.deepStrictEqual(seen[1].body.messages, seen[0].body.messages);
  });

  await caseTest('慢 400 之后的重试不得重置计时：整体必须按超时失败', async () => {
    let calls = 0;
    const start = performance.now();
    let error = null;
    try {
      await Core.chatCompletion({
        apiBaseUrl: 'https://deadline-slow.test/v1', apiKey: 'synthetic-key', apiModel: 'slow-model',
        reasoningEffort: 'low', timeoutMs: 200, systemContent: 'sys', userContent: 'usr',
        fetchImpl: async (_url, opts) => {
          calls++;
          await abortableWait(120, opts.signal);
          return calls === 1
            ? jsonResponse(false, 400, { error: { message: 'Unrecognized request argument supplied: reasoning_effort' } })
            : jsonResponse(true, 200, { choices: [{ message: { content: 'should not arrive' } }] });
        },
      });
    } catch (e) { error = e; }
    assert.ok(error && /translate timeout/i.test(error.message), '慢 400 + 重试必须整体超时，实际: ' + (error && error.message));
    assert.strictEqual(calls, 2, '兼容性重试应已发起（第二段在剩余预算内被 abort）');
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 255, '重试不得获得新的整段超时预算，实际耗时 ' + elapsed.toFixed(1) + 'ms');
  });

  await caseTest('解码无视 abort 拖过截止：不得用迟到的 400 发起新请求', async () => {
    let calls = 0;
    const start = performance.now();
    let error = null;
    try {
      await Core.chatCompletion({
        apiBaseUrl: 'https://deadline-decode.test/v1', apiKey: 'synthetic-key', apiModel: 'decode-model',
        reasoningEffort: 'low', timeoutMs: 150, systemContent: 'sys', userContent: 'usr',
        fetchImpl: async () => {
          calls++;
          // 立刻给出 headers，但响应体解码不理会 abort，拖过整个截止时间。
          return {
            ok: false, status: 400,
            headers: { get: () => 'application/json' },
            text: async () => {
              await sleep(400); // 无视 signal
              return JSON.stringify({ error: { message: 'Unsupported parameter: reasoning_effort' } });
            },
          };
        },
      });
    } catch (e) { error = e; }
    assert.ok(error && /translate timeout/i.test(error.message), '过期解码必须按超时处理，实际: ' + (error && error.message));
    assert.strictEqual(calls, 1, '截止已过，绝不能再发起兼容性重试请求');
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 1000, '必须在解码迟交后立刻失败而不是继续等');
  });

  await caseTest('解码无视 abort 的迟到成功同样按超时处理，usage 不计入', async () => {
    let calls = 0;
    let usageCalls = 0;
    let error = null;
    try {
      await Core.chatCompletion({
        apiBaseUrl: 'https://deadline-late.test/v1', apiKey: 'synthetic-key', apiModel: 'late-model',
        timeoutMs: 150, systemContent: 'sys', userContent: 'usr',
        onUsage: () => { usageCalls++; },
        fetchImpl: async () => {
          calls++;
          return {
            ok: true, status: 200,
            headers: { get: () => 'application/json' },
            text: async () => {
              await sleep(400); // 无视 signal
              return JSON.stringify({ choices: [{ message: { content: 'late result' } }], usage: { total_tokens: 1 } });
            },
          };
        },
      });
    } catch (e) { error = e; }
    assert.ok(error && /translate timeout/i.test(error.message), '迟到结果不得当成功返回，实际: ' + (error && error.message));
    assert.strictEqual(calls, 1);
    assert.strictEqual(usageCalls, 0, '超时迟到响应不得计入 usage');
  });

  await caseTest('外部主动取消的分类不受影响（区别于超时）', async () => {
    const controller = new AbortController();
    const work = Core.chatCompletion({
      apiBaseUrl: 'https://deadline-cancel.test/v1', apiKey: 'synthetic-key', apiModel: 'cancel-model',
      timeoutMs: 1000, signal: controller.signal, systemContent: 'sys', userContent: 'usr',
      fetchImpl: async (_url, opts) => {
        await abortableWait(5000, opts.signal);
        return jsonResponse(true, 200, { choices: [{ message: { content: 'no' } }] });
      },
    });
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(work, /translate aborted/i);
  });

  await caseTest('普通成功 / HTTP 错误行为保持不变', async () => {
    const content = await Core.chatCompletion({
      apiBaseUrl: 'https://deadline-ok.test/v1', apiKey: 'synthetic-key', apiModel: 'ok-model',
      systemContent: 'sys', userContent: 'usr',
      fetchImpl: async () => jsonResponse(true, 200, { choices: [{ message: { content: 'plain ok' } }] }),
    });
    assert.strictEqual(content, 'plain ok');
    await assert.rejects(() => Core.chatCompletion({
      apiBaseUrl: 'https://deadline-err.test/v1', apiKey: 'synthetic-key', apiModel: 'err-model',
      systemContent: 'sys', userContent: 'usr',
      fetchImpl: async () => jsonResponse(false, 500, { error: { message: 'upstream boom' } }),
    }), (err) => /translate HTTP 500/.test(err.message) && err.code !== '429');
    await assert.rejects(() => Core.chatCompletion({
      apiBaseUrl: 'https://deadline-429.test/v1', apiKey: 'synthetic-key', apiModel: 'rate-model',
      systemContent: 'sys', userContent: 'usr',
      fetchImpl: async () => jsonResponse(false, 429, { error: { message: 'rate limited' } }),
    }), (err) => err.code === '429');
  });

  await caseTest('撞过 400 的端点被记住：后续逻辑请求不再携带 reasoning_effort', async () => {
    let calls = 0;
    const content = await Core.chatCompletion({
      apiBaseUrl: 'https://deadline-slow.test/v1', apiKey: 'synthetic-key', apiModel: 'slow-model',
      reasoningEffort: 'low', timeoutMs: 500, systemContent: 'sys', userContent: 'usr',
      fetchImpl: async (_url, opts) => {
        calls++;
        assert.ok(!('reasoning_effort' in JSON.parse(opts.body)), '已记住的端点不得再携带该字段');
        return jsonResponse(true, 200, { choices: [{ message: { content: 'cached compat' } }] });
      },
    });
    assert.strictEqual(content, 'cached compat');
    assert.strictEqual(calls, 1);
  });

  console.log('\n========================================');
  console.log('  deadline-extra: 通过 ' + passed + '  失败 ' + failures.length);
  console.log('========================================');
  if (failures.length) process.exit(1);
})().catch((e) => { console.error(e && e.stack ? e.stack : e); process.exit(1); });
