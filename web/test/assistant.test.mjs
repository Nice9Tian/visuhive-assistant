// AI Desk Assistant 全链路服务端测试：
// 覆盖 Vault 零明文加密、多租户严格隔离、401/CSRF 403 拦截、Runner 长轮询唤醒、
// SSE 实时流式增量、路由切换、态势板持久化、上下文压缩/清空与中途取消/兜底超时。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assistantSessionKey, assistantShareboardKey, assistantSysctxKey, ASSISTANT_AGENTS_KEY,
  ASSISTANT_BOARD_KEY,
  ASSISTANT_SCHEDULES_KEY,
  ASSISTANT_SESSION_KEY,
  DEFAULT_ASSISTANT_ROUTE,
  DEFAULT_ASSISTANT_ROUTES, LEGACY_ASSISTANT_ROUTES,
  MAX_ASSISTANT_AGENTS, MAX_ASSISTANT_MESSAGES, MAX_ASSISTANT_SYSCTX_CHARS,
  ASSISTANT_TOPICS, normalizeAssistantSessionDoc, projectSessionForRunner,
} from '../../assistant/src/protocol/index.ts';
import { MAX_ASSISTANT_AGENT_BUCKETS } from '../server/assistant-service.mjs';
import { createHash } from 'node:crypto';
import { makeSessionToken, startAiDeskWorld } from './helpers.mjs';

async function apiJson(origin, pathname, { method = 'GET', headers = {}, body } = {}) {
  const res = await fetch(`${origin}${pathname}`, {
    method,
    headers,
    body,
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    text,
    json: text ? JSON.parse(text) : null,
  };
}

function browserWriteHeaders(origin, sessionToken, csrfToken) {
  return {
    cookie: `vh_session=${sessionToken}`,
    origin,
    'sec-fetch-site': 'same-origin',
    'content-type': 'application/json',
    'x-csrf-token': csrfToken,
  };
}

function runnerHeaders(mcpKey) {
  return {
    authorization: `Bearer ${mcpKey}`,
    'content-type': 'application/json',
  };
}

/** 建立 SSE 连接并提供按事件名等待帧的工具函数。 */
async function openSseStream(origin, sessionToken, query = '') {
  const ac = new AbortController();
  const res = await fetch(`${origin}/api/ai-desk/assistant/stream${query}`,  {
    headers: { cookie: `vh_session=${sessionToken}`, accept: 'text/event-stream' },
    signal: ac.signal,
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /^text\/event-stream/i);
  assert.equal(res.headers.get('x-accel-buffering'), 'no');

  const events = [];
  const waiters = [];
  let buffer = '';

  const pump = (async () => {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let sepIdx;
        while ((sepIdx = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, sepIdx);
          buffer = buffer.slice(sepIdx + 2);
          if (!block.trim() || block.startsWith(':')) continue;
          let eventName = 'message';
          const dataLines = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length > 0) {
            const parsed = JSON.parse(dataLines.join('\n'));
            const evt = { event: eventName, data: parsed };
            events.push(evt);
            for (let i = waiters.length - 1; i >= 0; i--) {
              const w = waiters[i];
              if (w.pred(evt)) {
                waiters.splice(i, 1);
                clearTimeout(w.timer);
                w.resolve(evt);
              }
            }
          }
        }
      }
    } catch {
      // 关闭时中断属正常行为
    } finally {
      try { reader.releaseLock(); } catch {}
    }
  })();

  function waitForEvent(pred, timeoutMs = 4000) {
    const existing = events.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((w) => w.timer === timer);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`等待 SSE 事件超时（${timeoutMs}ms），已收到事件：${events.map((e) => e.event).join(',')}`));
      }, timeoutMs);
      waiters.push({ pred, resolve, timer });
    });
  }

  return {
    events,
    waitForEvent,
    async close() {
      ac.abort();
      await pump.catch(() => {});
    },
  };
}

test('Assistant 鉴权与 CSRF 防护：未登录 401、无效 Bearer 401、缺 CSRF 或跨 Origin 403', async () => {
  const world = await startAiDeskWorld({ seedDefault: false });
  try {
    // 浏览器接口无 Cookie -> 401
    const unauthState = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/state');
    assert.equal(unauthState.status, 401);
    assert.equal(unauthState.json.code, 'not-logged-in');

    const unauthStream = await fetch(`${world.bffOrigin}/api/ai-desk/assistant/stream`);
    assert.equal(unauthStream.status, 401);

    // Runner 接口无/假 Bearer -> 401
    for (const ep of ['runner/poll', 'runner/event', 'runner/complete']) {
      const badRunner = await apiJson(world.bffOrigin, `/api/ai-desk/assistant/${ep}`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer mcpk_invalid_key_1234567890',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ runId: 'run_x', type: 'ping', status: 'done' }),
      });
      assert.equal(badRunner.status, 401);
      assert.equal(badRunner.json.code, 'bad-key');
    }

    // 浏览器写接口缺 CSRF / 跨 Origin -> 403
    const boot = await apiJson(world.bffOrigin, '/api/ai-desk/bootstrap', {
      headers: { cookie: `vh_session=${world.sessionToken}` },
    });
    const csrfToken = boot.json.csrfToken;

    const badOrigin = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/messages', {
      method: 'POST',
      headers: {
        cookie: `vh_session=${world.sessionToken}`,
        origin: 'https://evil.example',
        'content-type': 'application/json',
        'x-csrf-token': csrfToken,
      },
      body: JSON.stringify({ content: 'hi' }),
    });
    assert.equal(badOrigin.status, 403);
    assert.equal(badOrigin.json.code, 'bad-origin');

    for (const [method, ep, payload] of [
      ['POST', '/api/ai-desk/assistant/messages', { content: 'hi' }],
      ['POST', '/api/ai-desk/assistant/cancel', {}],
      ['POST', '/api/ai-desk/assistant/route', { route: DEFAULT_ASSISTANT_ROUTE }],
      ['POST', '/api/ai-desk/assistant/compact', { clearMessages: true }],
      ['PUT', '/api/ai-desk/assistant/board', { content: 'board' }],
      ['POST', '/api/ai-desk/assistant/board/restore', { version: 1 }],
    ]) {
      const badCsrf = await apiJson(world.bffOrigin, ep, {
        method,
        headers: {
          cookie: `vh_session=${world.sessionToken}`,
          origin: world.bffOrigin,
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
          'x-csrf-token': 'wrong-csrf-token',
        },
        body: JSON.stringify(payload),
      });
      assert.equal(badCsrf.status, 403, `${method} ${ep} 应拦截错误 CSRF`);
      assert.equal(badCsrf.json.code, 'bad-csrf');
    }
  } finally {
    await world.close();
  }
});

test('Assistant 全链路：空态 404 兜底、长轮询秒级唤醒、SSE 增量、Vault 零明文加密、路由切换、态势板与持久化', async () => {
  const world = await startAiDeskWorld({ seedDefault: false });
  let sse;
  try {
    const cookie = `vh_session=${world.sessionToken}`;
    const boot = await apiJson(world.bffOrigin, '/api/ai-desk/bootstrap', { headers: { cookie } });
    const csrfToken = boot.json.csrfToken;
    const writeHdrs = browserWriteHeaders(world.bffOrigin, world.sessionToken, csrfToken);

    // 1. 首次读取空 Vault：返回空结构与默认路由，不提前写盘
    const initState = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/state', { headers: { cookie } });
    assert.equal(initState.status, 200);
    assert.equal(initState.json.session.selectedRoute, DEFAULT_ASSISTANT_ROUTE);
    assert.deepEqual(initState.json.session.messages, []);
    assert.equal(initState.json.board.content, '');
    assert.equal(initState.json.routes.length, DEFAULT_ASSISTANT_ROUTES.length);
    assert.equal(initState.json.runner.online, false);
    assert.equal(world.vault.getMeta(ASSISTANT_SESSION_KEY), null);
    assert.equal(world.vault.getMeta(ASSISTANT_BOARD_KEY), null);

    // 2. 打开浏览器 SSE 流，立即收到 init 事件
    sse = await openSseStream(world.bffOrigin, world.sessionToken);
    const initEvt = await sse.waitForEvent((e) => e.event === 'init');
    assert.equal(initEvt.data.runner.online, false);

    // 3. 启动 Runner 长轮询（挂起等待 15 秒），上报 Gemini 额度
    const pollPromise = apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/poll', {
      method: 'POST',
      headers: runnerHeaders(world.mcpKey),
      body: JSON.stringify({
        timeoutMs: 15_000,
        runnerInfo: {
          defaultRoute: DEFAULT_ASSISTANT_ROUTE,
          routes: [...DEFAULT_ASSISTANT_ROUTES, ...LEGACY_ASSISTANT_ROUTES.filter(r => r.cli === 'agy')],
          quotas: { gemini: { weeklyPct: 32, fiveHourPct: 72 } },
          activeRunId: null,
        },
      }),
    });

    // SSE 应立即收到 runner_status 在线推送
    const runnerOnlineEvt = await sse.waitForEvent(
      (e) => e.event === 'runner_status' && e.data.runner?.online === true,
    );
    assert.deepEqual(runnerOnlineEvt.data.runner.quotas, { gemini: { weeklyPct: 32, fiveHourPct: 72 } });

    // 4. 浏览器发送一条含机密短语的消息 -> 应毫秒级唤醒挂起中的 /runner/poll
    const secretPhrase = '绝密实验方案_ALPHA_987654';
    const t0 = Date.now();
    const postRes = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/messages', {
      method: 'POST',
      headers: writeHdrs,
      body: JSON.stringify({ content: `请帮我分析 ${secretPhrase}` }),
    });
    assert.equal(postRes.status, 201);
    const { runId, userMessage, assistantMessage } = postRes.json;
    assert.ok(runId.startsWith('run_'));
    assert.equal(userMessage.role, 'user');
    assert.equal(assistantMessage.role, 'assistant');
    assert.equal(assistantMessage.status, 'pending');

    // Runner 应在极短时间内收到刚入队的 turn 任务
    const pollRes = await pollPromise;
    assert.ok(Date.now() - t0 < 3000, '长轮询应被秒级唤醒');
    assert.equal(pollRes.status, 200);
    assert.equal(pollRes.json.ok, true);
    assert.equal(pollRes.json.job.kind, 'turn');
    assert.equal(pollRes.json.job.runId, runId);
    assert.equal(pollRes.json.job.assistantMessageId, assistantMessage.id);
    assert.equal(pollRes.json.job.route, DEFAULT_ASSISTANT_ROUTE);
    assert.equal(pollRes.json.job.forceNewSession, false);
    assert.equal(pollRes.json.job.userMessage.id, userMessage.id);
    assert.equal(pollRes.json.job.userMessage.content, `请帮我分析 ${secretPhrase}`);
    assert.equal(pollRes.json.job.session.selectedRoute, DEFAULT_ASSISTANT_ROUTE);
    assert.equal(pollRes.json.job.board.content, '');

    // 并发再发一条消息应返回 409 run-in-progress
    const dupRes = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/messages', {
      method: 'POST',
      headers: writeHdrs,
      body: JSON.stringify({ content: '并发测试消息' }),
    });
    assert.equal(dupRes.status, 409);
    assert.equal(dupRes.json.code, 'run-in-progress');

    // 5. Runner 推送 status + delta 流式块 -> 浏览器 SSE 实时收到
    const ev1 = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/event', {
      method: 'POST',
      headers: runnerHeaders(world.mcpKey),
      body: JSON.stringify({ runId, type: 'tool', detail: '正在检索个人记事本…' }),
    });
    assert.equal(ev1.status, 200);
    assert.deepEqual(ev1.json, { ok: true, cancelRequested: false });

    const ev2 = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/event', {
      method: 'POST',
      headers: runnerHeaders(world.mcpKey),
      body: JSON.stringify({ runId, type: 'delta', text: '分析结论：' }),
    });
    assert.equal(ev2.json.cancelRequested, false);

    await apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/event', {
      method: 'POST',
      headers: runnerHeaders(world.mcpKey),
      body: JSON.stringify({ runId, type: 'delta', text: '采用 $E=mc^2$ 模型。' }),
    });

    const deltaEvt = await sse.waitForEvent(
      (e) => e.event === 'delta' && e.data.content === '分析结论：采用 $E=mc^2$ 模型。',
    );
    assert.equal(deltaEvt.data.runId, runId);
    assert.equal(deltaEvt.data.assistantMessageId, assistantMessage.id);

    // 模拟手机锁屏刷新 GET /state：内存中流式文本实时叠加不丢失
    const midState = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/state', { headers: { cookie } });
    const midMsg = midState.json.session.messages.find((m) => m.id === assistantMessage.id);
    assert.equal(midMsg.status, 'running');
    assert.equal(midMsg.content, '分析结论：采用 $E=mc^2$ 模型。');
    assert.equal(midMsg.statusDetail, '正在检索个人记事本…');

    // 6. Runner 调 /runner/complete（含 cliSessionUpdate 与 boardUpdate）
    const boardSecret = '态势板机密目标_BOARD_778899';
    const compRes = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/complete', {
      method: 'POST',
      headers: runnerHeaders(world.mcpKey),
      body: JSON.stringify({
        runId,
        kind: 'turn',
        status: 'done',
        content: '分析结论：采用 $E=mc^2$ 模型，建议立即推进。',
        error: null,
        routeUsed: DEFAULT_ASSISTANT_ROUTE,
        routeLabel: 'DeepSeek V4 Flash (OpenCode)',
        cliSessionUpdate: {
          route: DEFAULT_ASSISTANT_ROUTE,
          sessionId: 'ses_deepseek_001',
          lastActiveAt: '2026-12-26T00:10:00.000Z',
          turnCount: 1,
          lastSeenMessageId: assistantMessage.id,
        },
        boardUpdate: `## 当前态势\n- ${boardSecret}`,
        usage: { inputTokens: 120, outputTokens: 48 },
      }),
    });
    assert.equal(compRes.status, 200);
    assert.deepEqual(compRes.json, { ok: true });

    const completeEvt = await sse.waitForEvent((e) => e.event === 'complete' && e.data.runId === runId);
    assert.equal(completeEvt.data.status, 'done');
    assert.equal(completeEvt.data.board.content, `## 当前态势\n- ${boardSecret}`);

    // 7. Vault 零明文加密校验：Vault 中落盘密文绝不含任何聊天或态势板明文
    const rawSessionCipher = JSON.stringify(world.vault.getMeta(assistantSessionKey()).data);
    const rawBoardCipher = JSON.stringify(world.vault.getMeta(assistantShareboardKey()).data);
    assert.ok(!rawSessionCipher.includes(secretPhrase), 'assistant_session.json 密文不得泄露用户明文');
    assert.ok(!rawSessionCipher.includes('分析结论'), 'assistant_session.json 密文不得泄露助手回复明文');
    assert.ok(!rawBoardCipher.includes(boardSecret), 'assistant_board.json 密文不得泄露态势板明文');

    // 8. 路由切换（DeepSeek -> agy Neon -> Carbon -> Helium）与非法路由拦截
    for (const targetRoute of [
      'agy:gemini-4-neon-medium',
      'agy:gemini-4-carbon-high',
      'agy:gemini-helium-medium',
    ]) {
      const rSwitch = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/route', {
        method: 'POST',
        headers: writeHdrs,
        body: JSON.stringify({ route: targetRoute }),
      });
      assert.equal(rSwitch.status, 200);
      assert.deepEqual(rSwitch.json, { ok: true, selectedRoute: targetRoute });
    }

    const badRoute = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/route', {
      method: 'POST',
      headers: writeHdrs,
      body: JSON.stringify({ route: 'nonexistent:model' }),
    });
    assert.equal(badRoute.status, 400);
    assert.equal(badRoute.json.code, 'bad-route');

    // 9. 刷新 GET /state 验证全部持久化一致
    const refreshed = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/state', { headers: { cookie } });
    assert.equal(refreshed.json.session.selectedRoute, 'agy:gemini-helium-medium');
    assert.equal(refreshed.json.session.messages.length, 2);
    assert.equal(refreshed.json.session.messages[1].status, 'done');
    assert.equal(refreshed.json.session.cliSessions[DEFAULT_ASSISTANT_ROUTE].sessionId, 'ses_deepseek_001');
    assert.equal(refreshed.json.board.content, `## 当前态势\n- ${boardSecret}`);
  } finally {
    await sse?.close();
    await world.close();
  }
});

test('Assistant 取消生成（运行中毫秒级通知、pending 原地取消、离线 10s 兜底）与上下文压缩/清空保留态势板', async () => {
  const world = await startAiDeskWorld({
    seedDefault: false,
    bffOptions: { assistantCancelFallbackMs: 120 },
  });
  try {
    const cookie = `vh_session=${world.sessionToken}`;
    const boot = await apiJson(world.bffOrigin, '/api/ai-desk/bootstrap', { headers: { cookie } });
    const writeHdrs = browserWriteHeaders(world.bffOrigin, world.sessionToken, boot.json.csrfToken);

    // 场景 A：Runner 正在执行 -> 浏览器 cancel -> /runner/event 立即拿到 cancelRequested: true
    const m1 = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/messages', {
      method: 'POST',
      headers: writeHdrs,
      body: JSON.stringify({ content: '写一篇长文' }),
    });
    const run1 = m1.json.runId;
    const claim1 = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/poll', {
      method: 'POST',
      headers: runnerHeaders(world.mcpKey),
      body: JSON.stringify({ timeoutMs: 0 }),
    });
    assert.equal(claim1.json.job.runId, run1);

    await apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/event', {
      method: 'POST',
      headers: runnerHeaders(world.mcpKey),
      body: JSON.stringify({ runId: run1, type: 'delta', text: '已生成前半段内容…' }),
    });

    const cancel1 = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/cancel', {
      method: 'POST',
      headers: writeHdrs,
      body: JSON.stringify({ runId: run1 }),
    });
    assert.equal(cancel1.status, 200);
    assert.equal(cancel1.json.cancelRequested, true);

    // Runner 立即在 /runner/event 收到 cancelRequested: true
    const evAfterCancel = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/event', {
      method: 'POST',
      headers: runnerHeaders(world.mcpKey),
      body: JSON.stringify({ runId: run1, type: 'ping' }),
    });
    assert.equal(evAfterCancel.status, 200);
    assert.equal(evAfterCancel.json.cancelRequested, true);

    // Runner 杀掉子进程并回报 canceled（content 为空时自动保留已流式接收的部分文本）
    await apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/complete', {
      method: 'POST',
      headers: runnerHeaders(world.mcpKey),
      body: JSON.stringify({ runId: run1, kind: 'turn', status: 'canceled', content: '' }),
    });
    const st1 = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/state', { headers: { cookie } });
    const msg1 = st1.json.session.messages.find((m) => m.runId === run1 && m.role === 'assistant');
    assert.equal(msg1.status, 'canceled');
    assert.equal(msg1.content, '已生成前半段内容…');

    // 场景 B：尚在 pending 未被 Runner 取走 -> 直接原地置 canceled，后续 poll 返回 null
    const m2 = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/messages', {
      method: 'POST',
      headers: writeHdrs,
      body: JSON.stringify({ content: '待取走的提问' }),
    });
    const cancel2 = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/cancel', {
      method: 'POST',
      headers: writeHdrs,
      body: JSON.stringify({ runId: m2.json.runId }),
    });
    assert.equal(cancel2.json.status, 'canceled');
    const pollEmpty = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/poll', {
      method: 'POST',
      headers: runnerHeaders(world.mcpKey),
      body: JSON.stringify({ timeoutMs: 0 }),
    });
    assert.equal(pollEmpty.json.job, null);

    // 场景 C：Runner 认领后失联未调 /complete -> cancel 触发兜底超时自动置 canceled
    const m3 = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/messages', {
      method: 'POST',
      headers: writeHdrs,
      body: JSON.stringify({ content: '测试失联兜底' }),
    });
    await apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/poll', {
      method: 'POST',
      headers: runnerHeaders(world.mcpKey),
      body: JSON.stringify({ timeoutMs: 0 }),
    });
    await apiJson(world.bffOrigin, '/api/ai-desk/assistant/cancel', {
      method: 'POST',
      headers: writeHdrs,
      body: JSON.stringify({ runId: m3.json.runId }),
    });
    await new Promise((r) => setTimeout(r, 180));
    const st3 = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/state', { headers: { cookie } });
    const msg3 = st3.json.session.messages.find((m) => m.runId === m3.json.runId && m.role === 'assistant');
    assert.equal(msg3.status, 'canceled');

    // 场景 D：保存态势板 + 后台 compact 压缩（重置 cliSessions）+ 清空对话保留态势板
    const boardSave = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/board', {
      method: 'PUT',
      headers: writeHdrs,
      body: JSON.stringify({ content: '长期目标：完成多 CLI 桥接' }),
    });
    assert.equal(boardSave.status, 200);
    assert.equal(boardSave.json.board.content, '长期目标：完成多 CLI 桥接');

    // 超过 4000 字符拒绝
    const boardTooBig = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/board', {
      method: 'PUT',
      headers: writeHdrs,
      body: JSON.stringify({ content: 'a'.repeat(4001) }),
    });
    assert.equal(boardTooBig.status, 400);

    // 后台压缩
    const compactReq = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/compact', {
      method: 'POST',
      headers: writeHdrs,
      body: JSON.stringify({ clearMessages: false }),
    });
    assert.equal(compactReq.status, 200);
    assert.ok(compactReq.json.runId.startsWith('compact_'));

    const compactPoll = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/poll', {
      method: 'POST',
      headers: runnerHeaders(world.mcpKey),
      body: JSON.stringify({ timeoutMs: 0 }),
    });
    assert.equal(compactPoll.json.job.kind, 'compact');
    assert.equal(compactPoll.json.job.runId, compactReq.json.runId);

    await apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/complete', {
      method: 'POST',
      headers: runnerHeaders(world.mcpKey),
      body: JSON.stringify({
        runId: compactReq.json.runId,
        kind: 'compact',
        status: 'done',
        compactUpdate: {
          compactSummary: '已完成前期讨论与取消测试。',
          compactCursor: 6,
          resetCliSessions: true,
        },
      }),
    });

    const stAfterCompact = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/state', { headers: { cookie } });
    assert.equal(stAfterCompact.json.session.compactSummary, '已完成前期讨论与取消测试。');
    assert.equal(stAfterCompact.json.session.compactCursor, 6);
    assert.deepEqual(stAfterCompact.json.session.cliSessions, {});

    // 清空对话记录：保留 Board
    const clearRes = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/compact', {
      method: 'POST',
      headers: writeHdrs,
      body: JSON.stringify({ clearMessages: true }),
    });
    assert.equal(clearRes.status, 200);
    const stCleared = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/state', { headers: { cookie } });
    assert.deepEqual(stCleared.json.session.messages, []);
    assert.equal(stCleared.json.session.compactSummary, '');
    assert.equal(stCleared.json.session.compactCursor, 0);
    assert.equal(stCleared.json.board.content, '长期目标：完成多 CLI 桥接');
  } finally {
    await world.close();
  }
});

test('Assistant 多租户严格隔离：A/B 账号的轮询等待器、SSE 流、活跃任务与 Vault 互不干扰', async () => {
  const world = await startAiDeskWorld({ seedDefault: false });
  const bob = world.addAccount({ id: 'acc_tenant_b', name: 'Bob' });
  let sseA;
  let sseB;
  try {
    const bootA = await apiJson(world.bffOrigin, '/api/ai-desk/bootstrap', {
      headers: { cookie: `vh_session=${world.sessionToken}` },
    });
    const bootB = await apiJson(world.bffOrigin, '/api/ai-desk/bootstrap', {
      headers: { cookie: `vh_session=${bob.sessionToken}` },
    });
    const hdrsA = browserWriteHeaders(world.bffOrigin, world.sessionToken, bootA.json.csrfToken);
    const hdrsB = browserWriteHeaders(world.bffOrigin, bob.sessionToken, bootB.json.csrfToken);

    sseA = await openSseStream(world.bffOrigin, world.sessionToken);
    sseB = await openSseStream(world.bffOrigin, bob.sessionToken);
    await sseA.waitForEvent((e) => e.event === 'init');
    await sseB.waitForEvent((e) => e.event === 'init');

    // Bob 的 Runner 在长轮询；Alice 的消息绝不能唤醒 Bob 的 Runner！
    const bobPollPromise = apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/poll', {
      method: 'POST',
      headers: runnerHeaders(bob.mcpKey),
      body: JSON.stringify({ timeoutMs: 250 }),
    });

    // Alice 发送消息并保存态势板
    const aliceMsg = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/messages', {
      method: 'POST',
      headers: hdrsA,
      body: JSON.stringify({ content: 'Alice 私有消息' }),
    });
    const aliceRunId = aliceMsg.json.runId;
    await apiJson(world.bffOrigin, '/api/ai-desk/assistant/board', {
      method: 'PUT',
      headers: hdrsA,
      body: JSON.stringify({ content: 'Alice 私有态势板' }),
    });

    // Bob 的长轮询超时返回 null，不会拿到 Alice 的任务
    const bobPollRes = await bobPollPromise;
    assert.equal(bobPollRes.status, 200);
    assert.equal(bobPollRes.json.job, null);

    // Alice 的 Runner 领走 Alice 的任务并推 delta
    const aliceClaim = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/poll', {
      method: 'POST',
      headers: runnerHeaders(world.mcpKey),
      body: JSON.stringify({ timeoutMs: 0 }),
    });
    assert.equal(aliceClaim.json.job.runId, aliceRunId);

    // Bob 企图用 Alice 的 runId 取消 Alice 的任务：必须无效！
    await apiJson(world.bffOrigin, '/api/ai-desk/assistant/cancel', {
      method: 'POST',
      headers: hdrsB,
      body: JSON.stringify({ runId: aliceRunId }),
    });

    const aliceEv = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/event', {
      method: 'POST',
      headers: runnerHeaders(world.mcpKey),
      body: JSON.stringify({ runId: aliceRunId, type: 'delta', text: 'Alice 专属回复' }),
    });
    assert.equal(aliceEv.json.cancelRequested, false, 'Bob 绝不能取消 Alice 的运行任务');

    await sseA.waitForEvent((e) => e.event === 'delta' && e.data.content === 'Alice 专属回复');

    // Bob 的 SSE 中绝不含 Alice 的任何消息或 delta，Bob 的 /state 也是完全空白的
    assert.equal(
      sseB.events.some((e) => JSON.stringify(e).includes('Alice')),
      false,
      'Bob 的 SSE 流不得收到 Alice 的任何事件',
    );
    const bobState = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/state', {
      headers: { cookie: `vh_session=${bob.sessionToken}` },
    });
    assert.deepEqual(bobState.json.session.messages, []);
    assert.equal(bobState.json.board.content, '');
  } finally {
    await sseA?.close();
    await sseB?.close();
    await world.close();
  }
});

test('Assistant 消息分页：state/stream 默认分页、GET /messages 逐页上翻、边界 limit、未知 before 与 Runner 全量上下文', async () => {
  const world = await startAiDeskWorld({ seedDefault: false });
  let sseDefault;
  let sseCustom;
  try {
    const cookie = `vh_session=${world.sessionToken}`;
    const boot = await apiJson(world.bffOrigin, '/api/ai-desk/bootstrap', { headers: { cookie } });
    const writeHdrs = browserWriteHeaders(world.bffOrigin, world.sessionToken, boot.json.csrfToken);

    // 1. 未登录访问 GET /messages -> 401；不支持的方法 -> 405 + Allow: GET, POST
    const unauthMsgs = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/messages');
    assert.equal(unauthMsgs.status, 401);
    assert.equal(unauthMsgs.json.code, 'not-logged-in');

    const badMethod = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/messages', {
      method: 'DELETE',
      headers: { cookie },
    });
    assert.equal(badMethod.status, 405);
    assert.equal(badMethod.headers.get('allow'), 'GET, POST');

    // 2. 预置 50 条历史消息（25 轮）
    const seededMessages = [];
    const baseTs = Date.now() - 60 * 60_000;
    for (let i = 1; i <= 25; i += 1) {
      const runId = `run_page_${i}`;
      const userTs = new Date(baseTs + i * 20_000).toISOString();
      const asstTs = new Date(baseTs + i * 20_000 + 5_000).toISOString();
      seededMessages.push({
        id: `msg_u_${String(i).padStart(2, '0')}`,
        runId,
        role: 'user',
        content: `历史提问 #${i}`,
        route: DEFAULT_ASSISTANT_ROUTE,
        createdAt: userTs,
      });
      seededMessages.push({
        id: `msg_a_${String(i).padStart(2, '0')}`,
        runId,
        role: 'assistant',
        content: `历史回复 #${i}`,
        route: DEFAULT_ASSISTANT_ROUTE,
        routeLabel: 'DeepSeek V4 Flash (OpenCode)',
        status: 'done',
        statusDetail: '',
        error: null,
        usage: null,
        createdAt: asstTs,
        completedAt: asstTs,
      });
    }
    world.vault.seed(ASSISTANT_SESSION_KEY, {
      version: 1,
      updatedAt: new Date().toISOString(),
      selectedRoute: DEFAULT_ASSISTANT_ROUTE,
      compactSummary: '',
      compactCursor: 0,
      cliSessions: {},
      messages: seededMessages,
    });

    // 3. GET /state 默认仅返回最新 20 条（时间正序）与分页元数据
    const defaultState = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/state', {
      headers: { cookie },
    });
    assert.equal(defaultState.status, 200);
    assert.equal(defaultState.json.session.messages.length, 20);
    assert.equal(defaultState.json.session.messages[0].id, 'msg_u_16');
    assert.equal(defaultState.json.session.messages[19].id, 'msg_a_25');
    assert.deepEqual(defaultState.json.messagesPage, {
      hasMore: true,
      total: 50,
      oldestMessageId: 'msg_u_16',
      limit: 20,
    });
    assert.equal(defaultState.json.hasMoreMessages, true);
    assert.equal(defaultState.json.totalMessages, 50);
    assert.equal(defaultState.json.oldestMessageId, 'msg_u_16');

    // 4. GET /state 边界 limit 参数校验与夹紧（1..100，非数字回退默认 20）
    const limitZero = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/state?limit=0', {
      headers: { cookie },
    });
    assert.equal(limitZero.json.session.messages.length, 1);
    assert.equal(limitZero.json.messagesPage.limit, 1);
    assert.equal(limitZero.json.messagesPage.hasMore, true);

    const limitNeg = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/state?limit=-15', {
      headers: { cookie },
    });
    assert.equal(limitNeg.json.session.messages.length, 1);
    assert.equal(limitNeg.json.messagesPage.limit, 1);

    const limitOverMax = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/state?limit=500', {
      headers: { cookie },
    });
    assert.equal(limitOverMax.json.session.messages.length, 50);
    assert.equal(limitOverMax.json.messagesPage.limit, 100);
    assert.equal(limitOverMax.json.messagesPage.hasMore, false);

    const limitBad = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/state?limit=notanumber', {
      headers: { cookie },
    });
    assert.equal(limitBad.json.session.messages.length, 20);
    assert.equal(limitBad.json.messagesPage.limit, 20);

    // 5. SSE /stream init 事件默认分页与自定义 limit
    sseDefault = await openSseStream(world.bffOrigin, world.sessionToken);
    const initDefault = await sseDefault.waitForEvent((e) => e.event === 'init');
    assert.equal(initDefault.data.session.messages.length, 20);
    assert.equal(initDefault.data.session.messages[0].id, 'msg_u_16');
    assert.deepEqual(initDefault.data.messagesPage, {
      hasMore: true,
      total: 50,
      oldestMessageId: 'msg_u_16',
      limit: 20,
    });

    const acCustom = new AbortController();
    const resCustom = await fetch(`${world.bffOrigin}/api/ai-desk/assistant/stream?limit=6`, {
      headers: { cookie, accept: 'text/event-stream' },
      signal: acCustom.signal,
    });
    assert.equal(resCustom.status, 200);
    const reader = resCustom.body.getReader();
    const decoder = new TextDecoder();
    let sseBuf = '';
    while (!sseBuf.includes('\n\n')) {
      const { done, value } = await reader.read();
      if (done) break;
      sseBuf += decoder.decode(value, { stream: true });
    }
    acCustom.abort();
    const dataLine = sseBuf.split('\n').find((l) => l.startsWith('data:'));
    const initCustom = JSON.parse(dataLine.slice(5).trim());
    assert.equal(initCustom.session.messages.length, 6);
    assert.equal(initCustom.session.messages[0].id, 'msg_u_23');
    assert.equal(initCustom.messagesPage.limit, 6);
    assert.equal(initCustom.messagesPage.hasMore, true);
    sseCustom = { close: async () => {} };

    // 6. GET /messages 不传 before 返回最新一页；传 before 逐页向上翻页直到最早一条
    const latestPage = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/messages', {
      headers: { cookie },
    });
    assert.equal(latestPage.status, 200);
    assert.equal(latestPage.json.ok, true);
    assert.equal(latestPage.json.messages.length, 20);
    assert.equal(latestPage.json.messages[0].id, 'msg_u_16');
    assert.equal(latestPage.json.messages[19].id, 'msg_a_25');
    assert.equal(latestPage.json.hasMore, true);
    assert.equal(latestPage.json.total, 50);
    assert.equal(latestPage.json.oldestMessageId, 'msg_u_16');

    const prevPage1 = await apiJson(
      world.bffOrigin,
      `/api/ai-desk/assistant/messages?before=${encodeURIComponent(latestPage.json.oldestMessageId)}&limit=20`,
      { headers: { cookie } },
    );
    assert.equal(prevPage1.status, 200);
    assert.equal(prevPage1.json.messages.length, 20);
    assert.equal(prevPage1.json.messages[0].id, 'msg_u_06');
    assert.equal(prevPage1.json.messages[19].id, 'msg_a_15');
    assert.equal(prevPage1.json.hasMore, true);
    assert.equal(prevPage1.json.total, 50);
    assert.equal(prevPage1.json.oldestMessageId, 'msg_u_06');

    const prevPage2 = await apiJson(
      world.bffOrigin,
      `/api/ai-desk/assistant/messages?before=${encodeURIComponent(prevPage1.json.oldestMessageId)}&limit=20`,
      { headers: { cookie } },
    );
    assert.equal(prevPage2.status, 200);
    assert.equal(prevPage2.json.messages.length, 10);
    assert.equal(prevPage2.json.messages[0].id, 'msg_u_01');
    assert.equal(prevPage2.json.messages[9].id, 'msg_a_05');
    assert.equal(prevPage2.json.hasMore, false);
    assert.equal(prevPage2.json.total, 50);
    assert.equal(prevPage2.json.oldestMessageId, 'msg_u_01');

    // 再继续向 msg_u_01 之前翻页 -> 返回空数组，hasMore: false
    const beforeFirst = await apiJson(
      world.bffOrigin,
      '/api/ai-desk/assistant/messages?before=msg_u_01&limit=20',
      { headers: { cookie } },
    );
    assert.equal(beforeFirst.status, 200);
    assert.deepEqual(beforeFirst.json.messages, []);
    assert.equal(beforeFirst.json.hasMore, false);
    assert.equal(beforeFirst.json.oldestMessageId, null);

    // 7. 未知 before 游标（如历史已被裁剪）-> 200 空数组，不报 500
    const unknownBefore = await apiJson(
      world.bffOrigin,
      '/api/ai-desk/assistant/messages?before=msg_nonexistent_cursor&limit=20',
      { headers: { cookie } },
    );
    assert.equal(unknownBefore.status, 200);
    assert.deepEqual(unknownBefore.json.messages, []);
    assert.equal(unknownBefore.json.hasMore, false);
    assert.equal(unknownBefore.json.total, 50);
    assert.equal(unknownBefore.json.oldestMessageId, null);

    // 8. 绝对不影响 /runner/poll 给 Runner 下发完整历史上下文，同时 GET /messages 叠加实时流式增量
    const postRes = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/messages', {
      method: 'POST',
      headers: writeHdrs,
      body: JSON.stringify({ content: '第 26 轮新问题' }),
    });
    assert.equal(postRes.status, 201);
    const runId = postRes.json.runId;

    const pollRes = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/poll', {
      method: 'POST',
      headers: runnerHeaders(world.mcpKey),
      body: JSON.stringify({ timeoutMs: 0 }),
    });
    assert.equal(pollRes.status, 200);
    assert.equal(pollRes.json.job.runId, runId);
    assert.equal(
      pollRes.json.job.session.messages.length,
      52,
      'Runner poll 必须拿到完整的全部 52 条会话历史，不得被分页截断',
    );

    await apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/event', {
      method: 'POST',
      headers: runnerHeaders(world.mcpKey),
      body: JSON.stringify({ runId, type: 'delta', text: '正在流式输出的增量内容' }),
    });

    const latestWithLive = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/messages?limit=2', {
      headers: { cookie },
    });
    assert.equal(latestWithLive.status, 200);
    assert.equal(latestWithLive.json.messages.length, 2);
    assert.equal(latestWithLive.json.messages[1].status, 'running');
    assert.equal(latestWithLive.json.messages[1].content, '正在流式输出的增量内容');
  } finally {
    await sseDefault?.close();
    await sseCustom?.close();
    await world.close();
  }
});

test('计划任务 BFF 全链路：CRUD、零明文加密、长轮询唤醒同步、立即执行、Runner 定时触发防重入、完结回写与幂等导入', async () => {
  const world = await startAiDeskWorld({ seedDefault: false });
  let sse;
  try {
    const cookie = `vh_session=${world.sessionToken}`;
    const boot = await apiJson(world.bffOrigin, '/api/ai-desk/bootstrap', { headers: { cookie } });
    const csrfToken = boot.json.csrfToken;
    const writeHdrs = browserWriteHeaders(world.bffOrigin, world.sessionToken, csrfToken);

    // 1. 鉴权拦截：未登录 401，Runner 未授权 401
    const unauth = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/schedules');
    assert.equal(unauth.status, 401);
    const badTrigger = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/schedule/trigger', {
      method: 'POST',
      headers: runnerHeaders('mcpk_invalid_key_1234567890'),
      body: JSON.stringify({ scheduleId: 'sched_0001' }),
    });
    assert.equal(badTrigger.status, 401);

    // 2. 空态读取
    const list0 = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/schedules', { headers: { cookie } });
    assert.equal(list0.status, 200);
    assert.deepEqual(list0.json.schedules, []);
    assert.equal(world.vault.getMeta(ASSISTANT_SCHEDULES_KEY), null);

    // 3. 建立 SSE 并启动 Runner 长轮询挂起
    sse = await openSseStream(world.bffOrigin, world.sessionToken);
    await sse.waitForEvent((e) => e.event === 'init');

    const pollWaitPromise = apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/poll', {
      method: 'POST',
      headers: runnerHeaders(world.mcpKey),
      body: JSON.stringify({ timeoutMs: 15_000 }),
    });
    await sse.waitForEvent((e) => e.event === 'runner_status' && e.data.runner?.online === true);

    // 4. 新建一个 Cron 计划任务（含机密关键词验证零明文）-> 应立刻唤醒长轮询并推送 SSE schedules_updated
    const secretPrompt = '每日核对绝密指标_SCHED_XYZ999';
    const t0 = Date.now();
    const createRes = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/schedules', {
      method: 'POST',
      headers: writeHdrs,
      body: JSON.stringify({
        title: '每日晨报',
        triggerType: 'cron',
        cron: '0 9 * * *',
        tz: 'Asia/Tokyo',
        prompt: secretPrompt,
      }),
    });
    assert.equal(createRes.status, 201);
    const cronSched = createRes.json.schedule;
    assert.match(cronSched.id, /^sched_/);
    assert.equal(cronSched.source, 'user');
    assert.equal(cronSched.status, 'active');
    assert.ok(cronSched.nextRunAt);

    // 验证 Vault 落盘密文不含明文
    const rawVaultCipher = JSON.stringify(world.vault.getMeta(ASSISTANT_SCHEDULES_KEY).data);
    assert.ok(rawVaultCipher && !rawVaultCipher.includes(secretPrompt), 'Vault 密文中绝不能出现计划任务明文');

    // 验证挂起中的 Runner 长轮询被秒级唤醒并附带 active schedules
    const wokenPoll = await pollWaitPromise;
    assert.equal(wokenPoll.status, 200);
    assert.ok(Date.now() - t0 < 3000, '新建计划任务应立刻唤醒 Runner 长轮询');
    assert.equal(wokenPoll.json.job, null);
    assert.equal(wokenPoll.json.schedules.length, 1);
    assert.equal(wokenPoll.json.schedules[0].id, cronSched.id);

    const sseUpdated = await sse.waitForEvent(
      (e) => e.event === 'schedules_updated' && e.data.schedules?.length === 1,
    );
    assert.equal(sseUpdated.data.schedules[0].title, '每日晨报');

    // 5. Runner 侧定时触发（/runner/schedule/trigger）+ 防重入 + complete 回写
    const trig1 = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/schedule/trigger', {
      method: 'POST',
      headers: runnerHeaders(world.mcpKey),
      body: JSON.stringify({ scheduleId: cronSched.id }),
    });
    assert.equal(trig1.status, 200);
    assert.equal(trig1.json.skipped, undefined);
    assert.equal(trig1.json.job.triggerSource, 'schedule');
    assert.equal(trig1.json.job.scheduleId, cronSched.id);
    assert.equal(trig1.json.schedule.runCount, 1);
    assert.equal(trig1.json.schedule.status, 'active');
    assert.ok(trig1.json.schedule.nextRunAt);

    // 防重入：同一 scheduleId 正在运行中再次触发 -> skipped: true, reason: 'already_running'
    const trigDup = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/schedule/trigger', {
      method: 'POST',
      headers: runnerHeaders(world.mcpKey),
      body: JSON.stringify({ scheduleId: cronSched.id }),
    });
    assert.equal(trigDup.status, 200);
    assert.equal(trigDup.json.skipped, true);
    assert.equal(trigDup.json.reason, 'already_running');

    // Runner 完结：回写 lastStatus='done' 和截断至 500 字的 lastResult
    const longAnswer = '完成汇报：' + 'A'.repeat(600);
    const comp1 = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/complete', {
      method: 'POST',
      headers: runnerHeaders(world.mcpKey),
      body: JSON.stringify({
        runId: trig1.json.job.runId,
        status: 'done',
        content: longAnswer,
      }),
    });
    assert.equal(comp1.status, 200);

    const listAfterComplete = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/schedules', {
      headers: { cookie },
    });
    const updatedCron = listAfterComplete.json.schedules.find((s) => s.id === cronSched.id);
    assert.equal(updatedCron.lastStatus, 'done');
    assert.equal(updatedCron.lastResult.length, 500);
    assert.ok(updatedCron.lastResult.startsWith('完成汇报：'));

    // 6. 新建 once 任务并通过 /runner/schedule/trigger 触发 -> 自动转为 done 且 nextRunAt=null
    const createOnce = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/schedules', {
      method: 'POST',
      headers: writeHdrs,
      body: JSON.stringify({
        title: '一次性会议提醒',
        triggerType: 'once',
        at: '2026-12-27 14:00',
        tz: 'Asia/Tokyo',
        prompt: '提醒参会',
      }),
    });
    assert.equal(createOnce.status, 201);
    const onceSched = createOnce.json.schedule;

    const trigOnce = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/schedule/trigger', {
      method: 'POST',
      headers: runnerHeaders(world.mcpKey),
      body: JSON.stringify({ scheduleId: onceSched.id }),
    });
    assert.equal(trigOnce.status, 200);
    assert.equal(trigOnce.json.schedule.status, 'done');
    assert.equal(trigOnce.json.schedule.nextRunAt, null);
    assert.equal(trigOnce.json.schedule.runCount, 1);

    await apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/complete', {
      method: 'POST',
      headers: runnerHeaders(world.mcpKey),
      body: JSON.stringify({ runId: trigOnce.json.job.runId, status: 'done', content: '已提醒' }),
    });

    // 7. 用户点击「立即执行一次」POST /schedules/:id/run -> 创建带 [计划任务立即触发] 的回合并唤醒 Runner
    const runNowRes = await apiJson(
      world.bffOrigin,
      `/api/ai-desk/assistant/schedules/${encodeURIComponent(cronSched.id)}/run`,
      {
        method: 'POST',
        headers: {
          cookie: `vh_session=${world.sessionToken}`,
          origin: world.bffOrigin,
          'sec-fetch-site': 'same-origin',
          'x-csrf-token': csrfToken,
        },
      },
    );
    assert.equal(runNowRes.status, 201);
    assert.equal(runNowRes.json.userMessage.triggerSource, 'schedule');
    assert.equal(runNowRes.json.userMessage.scheduleId, cronSched.id);
    assert.match(runNowRes.json.userMessage.content, /^\[计划任务立即触发\] 每日晨报\n/);

    const claimRunNow = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/poll', {
      method: 'POST',
      headers: runnerHeaders(world.mcpKey),
      body: JSON.stringify({ timeoutMs: 0 }),
    });
    assert.equal(claimRunNow.status, 200);
    assert.equal(claimRunNow.json.job.runId, runNowRes.json.runId);
    assert.equal(claimRunNow.json.job.scheduleId, cronSched.id);
    // poll 只返回 active 的计划（once 已 done 不在 poll.schedules 中）
    assert.deepEqual(claimRunNow.json.schedules.map((s) => s.id), [cronSched.id]);

    await apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/complete', {
      method: 'POST',
      headers: runnerHeaders(world.mcpKey),
      body: JSON.stringify({ runId: runNowRes.json.runId, status: 'done', content: '立即执行成功' }),
    });

    // 8. PATCH 暂停 + DELETE 删除
    const patchRes = await apiJson(
      world.bffOrigin,
      `/api/ai-desk/assistant/schedules/${encodeURIComponent(cronSched.id)}`,
      {
        method: 'PATCH',
        headers: writeHdrs,
        body: JSON.stringify({ status: 'paused' }),
      },
    );
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.json.schedule.status, 'paused');
    assert.equal(patchRes.json.schedule.nextRunAt, null);

    // 9. Runner 幂等导入 /runner/schedules/import（按 sourceRef 跨状态去重）
    const importPayload = {
      items: [
        {
          title: 'OpenCode 迁移巡检',
          triggerType: 'interval',
          intervalMinutes: 60,
          tz: 'Asia/Tokyo',
          prompt: '巡检磁盘空间',
          source: 'migrated:opencode',
          sourceRef: 'oc-cron-001',
        },
        {
          title: 'AGY 迁移周报',
          triggerType: 'cron',
          cron: '0 18 * * 5',
          tz: 'Asia/Tokyo',
          prompt: '生成周报',
          source: 'migrated:agy',
          sourceRef: 'agy-sched-009',
        },
      ],
    };
    const imp1 = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/schedules/import', {
      method: 'POST',
      headers: runnerHeaders(world.mcpKey),
      body: JSON.stringify(importPayload),
    });
    assert.equal(imp1.status, 200);
    assert.equal(imp1.json.imported.length, 2);
    assert.equal(imp1.json.skipped.length, 0);

    // 将其中一个设为 cancelled 后再次导入相同批次 -> 仍然全部跳过不重复建
    const ocId = imp1.json.imported[0].id;
    await apiJson(world.bffOrigin, `/api/ai-desk/assistant/schedules/${encodeURIComponent(ocId)}`, {
      method: 'PATCH',
      headers: writeHdrs,
      body: JSON.stringify({ status: 'cancelled' }),
    });

    const imp2 = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/schedules/import', {
      method: 'POST',
      headers: runnerHeaders(world.mcpKey),
      body: JSON.stringify(importPayload),
    });
    assert.equal(imp2.status, 200);
    assert.equal(imp2.json.imported.length, 0);
    assert.equal(imp2.json.skipped.length, 2);
    assert.equal(imp2.json.skipped[0].reason, 'already_exists');

    // 删除测试
    const delRes = await apiJson(
      world.bffOrigin,
      `/api/ai-desk/assistant/schedules/${encodeURIComponent(cronSched.id)}`,
      {
        method: 'DELETE',
        headers: {
          cookie: `vh_session=${world.sessionToken}`,
          origin: world.bffOrigin,
          'sec-fetch-site': 'same-origin',
          'x-csrf-token': csrfToken,
        },
      },
    );
    assert.equal(delRes.status, 200);
    assert.equal(delRes.json.deleted, true);
    assert.equal(delRes.json.schedules.some((s) => s.id === cronSched.id), false);
  } finally {
    await sse?.close();
    await world.close();
  }
});

test('Assistant 消息附件：纯附件空文本发送、账号归属强校验、权威字段覆盖客户端伪造、Runner poll/state/messages 完整透传', async () => {
  const world = await startAiDeskWorld({ seedDefault: false });
  const bob = world.addAccount({ id: 'acc_attach_b', name: 'Bob' });
  try {
    const cookie = `vh_session=${world.sessionToken}`;
    const boot = await apiJson(world.bffOrigin, '/api/ai-desk/bootstrap', { headers: { cookie } });
    const hdrs = browserWriteHeaders(world.bffOrigin, world.sessionToken, boot.json.csrfToken);
    const bootB = await apiJson(world.bffOrigin, '/api/ai-desk/bootstrap', {
      headers: { cookie: `vh_session=${bob.sessionToken}` },
    });
    const hdrsB = browserWriteHeaders(world.bffOrigin, bob.sessionToken, bootB.json.csrfToken);

    const png = world.vault.seedFile({
      id: 'file_shotpng001',
      protected: true,
      title: '聊天截图',
      fileName: 'shot.png',
      mimeType: 'image/png',
      content: Buffer.from('fake-png-bytes'),
      group: 'temp',
    });
    const doc = world.vault.seedFile({
      id: 'file_reportdoc1',
      summary: '人工摘要',
      fileName: 'report.pdf',
      mimeType: 'application/pdf',
      content: Buffer.from('%PDF-fake'),
    });
    const postMsg = (headers, payload) =>
      apiJson(world.bffOrigin, '/api/ai-desk/assistant/messages', {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });

    // 1. 参数校验：空文本且无附件 400；attachments 非数组 400；缺 fileId 400；超过 10 个 400
    const empty = await postMsg(hdrs, { content: '   ' });
    assert.equal(empty.status, 400);
    assert.equal(empty.json.code, 'bad-content');
    const emptyArr = await postMsg(hdrs, { content: '', attachments: [] });
    assert.equal(emptyArr.status, 400);
    assert.equal(emptyArr.json.code, 'bad-content');
    const notArray = await postMsg(hdrs, { content: 'x', attachments: 'file_shotpng001' });
    assert.equal(notArray.status, 400);
    assert.equal(notArray.json.code, 'bad-attachments');
    const noFileId = await postMsg(hdrs, { content: 'x', attachments: [{ name: 'a' }] });
    assert.equal(noFileId.status, 400);
    assert.equal(noFileId.json.code, 'bad-attachments');
    const tooMany = await postMsg(hdrs, {
      content: 'x',
      attachments: Array.from({ length: 11 }, (_, i) => ({ fileId: `file_many${String(i).padStart(4, '0')}` })),
    });
    assert.equal(tooMany.status, 400);
    assert.equal(tooMany.json.code, 'too-many-attachments');

    // 2. 不存在的 fileId 与跨账号 fileId 一律 404 attachment-not-found，且不写入会话
    const ghost = await postMsg(hdrs, { content: '看图', attachments: [{ fileId: 'file_doesnotexist' }] });
    assert.equal(ghost.status, 404);
    assert.equal(ghost.json.code, 'attachment-not-found');
    const crossAccount = await postMsg(hdrsB, { content: '偷看', attachments: [{ fileId: png.id }] });
    assert.equal(crossAccount.status, 404);
    assert.equal(crossAccount.json.code, 'attachment-not-found');
    const partial = await postMsg(hdrs, {
      content: '一个对一个错',
      attachments: [{ fileId: png.id }, { fileId: 'file_doesnotexist' }],
    });
    assert.equal(partial.status, 404);
    const stateEmpty = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/state', { headers: { cookie } });
    assert.deepEqual(stateEmpty.json.session.messages, []);
    const bobState = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/state', {
      headers: { cookie: `vh_session=${bob.sessionToken}` },
    });
    assert.deepEqual(bobState.json.session.messages, []);

    // 3. 纯附件（空文本）发送成功；客户端伪造的元数据被服务端清单的权威字段覆盖；重复 fileId 去重
    const sent = await postMsg(hdrs, {
      content: '',
      attachments: [
        { fileId: png.id, fileName: 'evil.exe', mimeType: 'text/html', size: 1, group: 'hacked' },
        { fileId: png.id },
      ],
    });
    assert.equal(sent.status, 201, sent.text);
    assert.equal(sent.json.userMessage.content, '');
    assert.deepEqual(sent.json.userMessage.attachments, [
      {
        fileId: 'file_shotpng001',
        fileName: 'shot.png',
        title: '聊天截图',
        mimeType: 'image/png',
        size: png.size,
        group: 'temp',
      },
    ]);
    assert.equal(sent.json.assistantMessage.attachments, undefined);

    // 4. Runner 领单：job.userMessage 完整透传 attachments
    const poll = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/poll', {
      method: 'POST',
      headers: runnerHeaders(world.mcpKey),
      body: JSON.stringify({ timeoutMs: 0 }),
    });
    assert.equal(poll.status, 200);
    assert.equal(poll.json.job.runId, sent.json.runId);
    assert.equal(poll.json.job.userMessage.content, '');
    assert.deepEqual(poll.json.job.userMessage.attachments, sent.json.userMessage.attachments);

    // 5. 会话文档内只有文件引用（不含二进制/base64），/state 与 /messages 完整返回 attachments
    const stored = world.vault.readDecrypted(assistantSessionKey());
    const storedUser = stored.messages.find((m) => m.role === 'user');
    assert.deepEqual(storedUser.attachments, sent.json.userMessage.attachments);
    assert.equal(JSON.stringify(stored).includes(Buffer.from('fake-png-bytes').toString('base64')), false);

    await apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/complete', {
      method: 'POST',
      headers: runnerHeaders(world.mcpKey),
      body: JSON.stringify({ runId: sent.json.runId, kind: 'turn', status: 'done', content: '收到图片',
        fileSummaries: [{ fileId: doc.id, summary: '非本轮' }, { fileId: png.id, summary: ' 截图摘要 ' }],
      }),
    });

    const expected = [{ fileId: png.id, summary: '截图摘要' }];
    const files = () => world.vault.readDecrypted('files.json').files;
    assert.equal(files().find(f => f.id === png.id).summary, '截图摘要');
    assert.equal(files().find(f => f.id === png.id).protected, true);

    // 6. 文本 + 多附件第二条消息；附件顺序保持
    const second = await postMsg(hdrs, {
      content: '对比这两个文件',
      attachments: [{ fileId: doc.id }, { fileId: png.id }],
    });
    assert.equal(second.status, 201, second.text);
    assert.deepEqual(
      second.json.userMessage.attachments.map((a) => a.fileId),
      ['file_reportdoc1', 'file_shotpng001'],
    );
    assert.equal(second.json.userMessage.attachments[0].group, undefined);
    assert.equal(second.json.userMessage.attachments[0].title, 'report.pdf');

    const state = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/state', { headers: { cookie } });
    const userMsgs = state.json.session.messages.filter((m) => m.role === 'user');
    assert.equal(userMsgs.length, 2);
    assert.deepEqual(userMsgs[0].attachments, sent.json.userMessage.attachments);
    assert.deepEqual(userMsgs[1].attachments, second.json.userMessage.attachments);
    const asst = state.json.session.messages.filter((m) => m.role === 'assistant');
    assert.deepEqual(asst[0].fileSummaries, expected);
    assert.deepEqual(world.vault.readDecrypted(assistantSessionKey()).messages[1].fileSummaries, expected);
    assert.equal(asst.every((m) => m.attachments === undefined), true);

    const page = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/messages?limit=100', { headers: { cookie } });
    assert.equal(page.status, 200);
    const pageUsers = page.json.messages.filter((m) => m.role === 'user');
    assert.deepEqual(pageUsers.map((m) => m.attachments?.length), [1, 2]);
    assert.deepEqual(page.json.messages[1].fileSummaries, expected);
    assert.deepEqual(pageUsers[1].attachments, second.json.userMessage.attachments);

    // 7. 无附件的普通消息行为不变（不出现 attachments 字段）
    await apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/poll', {
      method: 'POST',
      headers: runnerHeaders(world.mcpKey),
      body: JSON.stringify({ timeoutMs: 0 }),
    });
    await apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/complete', {
      method: 'POST',
      headers: runnerHeaders(world.mcpKey),
      body: JSON.stringify({ runId: second.json.runId, kind: 'turn', status: 'done', content: 'ok',
        fileSummaries: [doc, png].map(f => ({ fileId: f.id, summary: '新摘要' })),
      }),
    });
    assert.equal(files().find(f => f.id === doc.id).summary, '人工摘要');
    assert.equal(files().find(f => f.id === png.id).summary, '截图摘要');
    const history = world.vault.readDecrypted(assistantSessionKey());
    assert.equal(history.messages[3].fileSummaries.length, 2);
    history.messages[3].secret = true;
    world.vault.seed(assistantSessionKey(), history);
    for (const path of ['state', 'messages']) {
      const res = await apiJson(world.bffOrigin, `/api/ai-desk/assistant/${path}`, { headers: { cookie } });
      assert.equal((res.json.session ?? res.json).messages[3].fileSummaries, undefined);
    }
    const plain = await postMsg(hdrs, { content: '纯文本' });
    assert.equal(plain.status, 201);
    assert.equal('attachments' in plain.json.userMessage, false);
    const plainPoll = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/poll', {
      method: 'POST',
      headers: runnerHeaders(world.mcpKey),
      body: JSON.stringify({ timeoutMs: 0 }),
    });
    assert.equal(plainPoll.json.job.session.messages[3].fileSummaries, undefined);
    assert.deepEqual(plainPoll.json.job.session.messages[1].fileSummaries, expected);
    const revealed = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/state?includeSecret=1', { headers: { cookie } });
    assert.equal(revealed.json.session.messages[3].fileSummaries.length, 2);
    assert.equal(plainPoll.json.job.userMessage.content, '纯文本');
    assert.equal('attachments' in plainPoll.json.job.userMessage, false);

    // An unreadable manifest after claim cannot undo the chat completion.
    const finish = runId => apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/complete', {
      method: 'POST', headers: runnerHeaders(world.mcpKey),
      body: JSON.stringify({ runId, status: 'done', content: 'OK', fileSummaries: expected }),
    });
    await finish(plain.json.runId);
    const last = await postMsg(hdrs, { content: '再看', attachments: [{ fileId: png.id }] });
    await apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/poll', {
      method: 'POST', headers: runnerHeaders(world.mcpKey), body: JSON.stringify({ timeoutMs: 0 }),
    });
    world.vault.seed('files.json', []);
    assert.equal((await finish(last.json.runId)).status, 200);
    const saved = world.vault.readDecrypted(assistantSessionKey()).messages;
    assert.equal(saved.at(-3).fileSummaries, undefined);
    assert.deepEqual(saved.at(-1).fileSummaries, expected);
  } finally {
    await world.close();
  }
});

async function agentFixture(t, bffOptions) {
  const world = await startAiDeskWorld({ seedDefault: false, bffOptions });
  t.after(() => world.close());
  const { bffOrigin, sessionToken, mcpKey } = world;
  const headers = { cookie: `vh_session=${sessionToken}` };
  const boot = await apiJson(bffOrigin, '/api/ai-desk/bootstrap', { headers });
  const browser = browserWriteHeaders(bffOrigin, sessionToken, boot.json.csrfToken);
  async function api(path, data, expected = 200, method) {
    const basePath = path.split('?')[0];
    const resolvedMethod = method ?? (!data ? 'GET' : (basePath === 'board' || basePath === 'sysctx') ? 'PUT' : 'POST');
    const result = await apiJson(bffOrigin, `/api/ai-desk/assistant/${path}`, {
      method: resolvedMethod,
      headers: path.startsWith('runner/') || path === 'history' ? runnerHeaders(mcpKey) : data ? browser : headers,
      body: data !== undefined ? JSON.stringify(data) : undefined,
    });
    assert.equal(result.status, expected, `${path}: ${result.text.slice(0, 200)}`);
    return result.json;
  }
  async function turn(agentId) {
    const { runId } = await api('messages', { agentId, content: 'hello' }, 201);
    const { job } = await api('runner/poll', { agentId, timeoutMs: 0 });
    assert.equal(job.runId, runId);
    assert.equal(job.agentId, agentId ?? 'cloud-main');
    return job;
  }
  return { vault: world.vault, api, turn, world };
}

test('多助手：迁移仅 cloud-main，旧密文不动、超长旧板不截断、初始 checkpoint 无误报', async t => {
  const { vault, api, turn } = await agentFixture(t);
  const content = '旧数据\n'.repeat(1800);
  const updatedAt = '2026-12-25T17:00:00Z';
  vault.seed(ASSISTANT_SESSION_KEY, {
    version: 1, updatedAt, compactSummary: 'summary', selectedRoute: 'claude:opus',
    messages: [{ id: 'm1', role: 'user', content: '保留旧消息', runId: 'r1', createdAt: updatedAt }],
  });
  vault.seed(ASSISTANT_BOARD_KEY, { version: 1, content, updatedAt });
  const backups = () => [ASSISTANT_SESSION_KEY, ASSISTANT_BOARD_KEY].map(key => vault.getMeta(key).data);
  const originals = structuredClone(backups());
  const isolated = await api('state?agentId=win-desktop');
  assert.equal(isolated.board.text, '');
  assert.equal(isolated.session.messages.length, 0);
  assert.equal(vault.getMeta(assistantSessionKey()), null);
  const states = await Promise.all([api('state'), api('state?agentId=cloud-main')]);
  for (const { session, board } of states) {
    assert.equal(session.messages[0].content, '保留旧消息');
    assert.equal(session.selectedRoute, 'claude:opus');
    assert.equal(session.agentId, 'cloud-main');
    assert.equal(session.lastSeenBoardVersion, 1);
    assert.equal(board.version, 1);
    assert.equal(board.updatedAt, updatedAt);
    assert.equal(board.text, content);
    assert.equal(board.content, content);
  }
  assert.equal(vault.readDecrypted(ASSISTANT_AGENTS_KEY).agents[0].agentId, 'cloud-main');
  const ledger = vault.readDecrypted('hist_assistant_shareboard_cloud-main');
  assert.equal(ledger.commits.length, 1);
  assert.equal(ledger.commits[0].mode, 'checkpoint');
  assert.equal(ledger.commits[0].snapshot.text, content);
  assert.equal((await turn()).boardExternalChanges, undefined);
  await api('board', { text: '新板', ifVersion: 1 });
  assert.deepEqual(backups(), originals);
  assert.equal((await api('state')).board.content, '新板');
});

test('多助手：非法 id、隔离、CAS/历史恢复、poll→complete 知情水位与并发 Web 修改', async t => {
  const { vault, api, turn } = await agentFixture(t);
  const agentId = 'win-desktop';
  const q = `?agentId=${agentId}`;
  await api('state?agentId=../foo', undefined, 400);
  await api('runner/poll', { agentId: 5, timeoutMs: 0 }, 400);
  await api('messages', { content: 'x', agentId: 'ab.json' }, 400);
  await api(`board${q}`, { text: 'x', agentId: 'cloud-main' }, 400);
  await api(`board${q}`, { text: 'first', summary: '开工', ifVersion: 0 });
  await api('board', { content: 'bad', agentId, ifVersion: 0 }, 409);
  await api('board', { content: 'second', agentId, ifVersion: 1, summary: '二改' });
  const job = await turn(agentId);
  await api('runner/complete', { runId: job.runId, status: 'done', boardUpdate: 'wrong agent',
    cliSessionUpdate: { route: 'claude:opus', sessionId: 'wrong-agent' } });
  assert.deepEqual((await api('state')).session.cliSessions, {});
  const finish = (job, fields) => api('runner/complete', { agentId, runId: job.runId, status: 'done', content: 'ok', ...fields });
  const changes = job.boardExternalChanges;
  assert.deepEqual(changes.commits.map(c => c.summary), ['开工', '二改']);
  assert.equal(changes.fromVersion, 0);
  assert.equal(changes.toVersion, 2);
  assert.equal(changes.latestText, 'second');
  assert.match(changes.commits[1].diff, /-first\n\+second/);
  await finish(job, { status: 'error' });
  const retry = await turn(agentId);
  assert.deepEqual(retry.boardExternalChanges, changes);
  await api(`runner/event${q}`, { runId: retry.runId, type: 'delta', text: 'aa' });
  await finish(retry, { boardUpdate: 'third', boardSummary: '助手更新' });
  const state = await api(`state${q}`);
  assert.equal(state.session.lastSeenBoardVersion, 3);
  assert.equal(state.board.lastSummary, '助手更新');
  const history = await api(`board/history${q}`);
  const commit = history.ledger.commits.at(-1);
  assert.deepEqual(commit.writer, { kind: 'assistant', agentId });
  assert.deepEqual(commit.sourceRef, { agentId, runId: retry.runId, messageId: retry.assistantMessageId });
  const next = await turn(agentId);
  assert.equal(next.boardExternalChanges, undefined);
  await api(`board/restore${q}`, { version: 1, ifVersion: 2 }, 409);
  const restored = await api(`board/restore${q}`, { version: 1, ifVersion: 3 });
  assert.equal(restored.board.version, 4);
  assert.equal(restored.board.text, 'first');
  assert.equal((await finish(next, { boardUpdate: 'stale' })).boardSkipped, 'board-conflict');
  assert.equal((await api(`board${q}`)).board.text, 'first');
  const after = await turn(agentId);
  assert.equal(after.boardExternalChanges.fromVersion, 3);
  assert.equal(after.boardExternalChanges.toVersion, 4);
  await finish(after);
  assert.equal(vault.readDecrypted(assistantSessionKey(agentId)).lastSeenBoardVersion, 4);
  assert.equal((await api('state')).session.messages.length, 0);
  assert.equal((await api('board')).board.text, '');
  assert.equal((await api('runner/poll', { timeoutMs: 0 })).job, null);
});

test('按账号限制临时助手桶，保留默认助手、过期回收空闲桶但不丢待执行压缩', async t => {
  const { api, world } = await agentFixture(t);
  const compact = await api('compact', { agentId: 'keep' });
  for (let i = 0; i < MAX_ASSISTANT_AGENT_BUCKETS - 2; i++) {
    await api(`messages?agentId=temp-${i}`);
  }
  assert.equal((await api('messages?agentId=overflow', undefined, 429)).code, 'too-many-agents');
  assert.equal((await api('state')).session.agentId, 'cloud-main');
  const bob = world.addAccount({ id: 'acc_bucket_b', name: 'Bob' });
  const other = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/messages?agentId=overflow', {
    headers: { cookie: `vh_session=${bob.sessionToken}` },
  });
  assert.equal(other.status, 200);
  world.setClock(() => Date.now() + 11 * 60_000);
  await api('messages?agentId=overflow');
  const { job } = await api('runner/poll', { agentId: 'keep', timeoutMs: 0 });
  assert.equal(job.runId, compact.runId);
});

test('板读取失败不发布虚假 running：普通回合、压缩及定时触发可立即重试', async t => {
  const { api, vault } = await agentFixture(t);
  const failBoard = () => vault.seed(assistantShareboardKey(), { text: 42 });
  const repair = async () => {
    vault.seed(assistantShareboardKey(), { text: 'ok' });
    const state = await api('state');
    assert.equal(state.runner.activeRunId, null);
    assert.ok(!state.session.messages.some(m => m.status === 'running'));
  };
  for (const kind of ['turn', 'compact']) {
    const { runId } = kind === 'turn' ? await api('messages', { content: 'hello' }, 201) : await api('compact', {});
    failBoard();
    await api('runner/poll', { timeoutMs: 0 }, 422);
    await repair();
    const { job } = await api('runner/poll', { timeoutMs: 0 });
    assert.equal(job.runId, runId);
    assert.equal(job.kind, kind);
    await api('runner/complete', { runId, kind, status: 'done' });
  }
  const { schedule } = await api('schedules', {
    title: 'single', prompt: 'run once', triggerType: 'once', tz: 'UTC', at: '2020-01-01 00:00',
  }, 201);
  failBoard();
  await api('runner/schedule/trigger', { scheduleId: schedule.id }, 422);
  await repair();
    const retry = await api('runner/schedule/trigger', { scheduleId: schedule.id });
  assert.equal(retry.job.scheduleId, schedule.id);
  assert.equal(retry.schedule.runCount, 1);
});

test('toolCalls: 截断上限 <= 30、live overlay、保密模式(#24)严格剥离', async t => {
  const { api, vault } = await agentFixture(t);
  // 1. 普通回合：工具增量事件 -> live overlay -> complete 截断至 30 条
  const turn = await api('messages', { content: '检查状态' }, 201);
  const { job } = await api('runner/poll', { timeoutMs: 0 });
  assert.equal(job.runId, turn.runId);
  await api('runner/event', {
    runId: turn.runId,
    type: 'tool',
    detail: '调用工具：read_file',
    toolCalls: [
      { id: 'c1', name: 'read_file', summary: 'README.md' },
      { id: 'c1', name: 'read_file', status: 'ok', durationMs: 42 },
    ],
  });
  const liveState = await api('state');
  const liveMsg = liveState.session.messages.find(m => m.runId === turn.runId && m.role === 'assistant');
  assert.equal(liveMsg.toolCalls.length, 1);
  assert.equal(liveMsg.toolCalls[0].status, 'ok');
  assert.equal(liveMsg.toolCalls[0].durationMs, 42);
  assert.equal(liveMsg.toolCalls[0].summary, 'README.md');

  const manyTools = Array.from({ length: 35 }, (_, i) => ({
    id: `t${i}`,
    name: `tool_${i}`,
    status: i === 2 ? 'error' : 'ok',
    durationMs: i * 10,
    summary: `sum_${i}_${'x'.repeat(400)}`,
  }));
  await api('runner/complete', {
    runId: turn.runId,
    status: 'done',
    content: '已完成',
    toolCalls: manyTools,
  });
  const doneState = await api('state');
  const doneMsg = doneState.session.messages.find(m => m.runId === turn.runId && m.role === 'assistant');
  assert.equal(doneMsg.toolCalls.length, 30);
  assert.equal(doneMsg.toolCalls[0].summary.length, 300);
  assert.equal(doneMsg.toolCalls[29].name, '…（已截断）');
  assert.match(doneMsg.toolCalls[29].summary, /共省略 6 条后续工具调用/);

  // 2. 保密回合(#24)：普通视图（state / messages）与 runner/poll 剥离 toolCalls，includeSecret=1 保留
  const secretTurn = await api('messages', { content: '保密问题' }, 201);
  await api('runner/poll', { timeoutMs: 0 });
  await api('runner/complete', {
    runId: secretTurn.runId,
    status: 'done',
    content: '保密答复',
    toolCalls: [{ id: 'sec1', name: 'vault_search', status: 'ok', summary: '绝密关键词' }],
  });
  const stored = vault.readDecrypted(assistantSessionKey());
  const storedSec = stored.messages.find(m => m.runId === secretTurn.runId && m.role === 'assistant');
  storedSec.secret = true;
  vault.seed(assistantSessionKey(), stored);

  const normalView = await api('state');
  const normalSec = normalView.session.messages.find(m => m.runId === secretTurn.runId && m.role === 'assistant');
  assert.equal(normalSec.toolCalls, undefined);

  const normalPage = await api('messages');
  const normalPageSec = normalPage.messages.find(m => m.runId === secretTurn.runId && m.role === 'assistant');
  assert.equal(normalPageSec.toolCalls, undefined);

  const secretView = await api('state?includeSecret=1');
  const revealedSec = secretView.session.messages.find(m => m.runId === secretTurn.runId && m.role === 'assistant');
  assert.equal(revealedSec.toolCalls?.length, 1);
  assert.equal(revealedSec.toolCalls[0].name, 'vault_search');
});


test('P4 双 SSE / HTTP / poll 全出口隔离；保密当轮一次性 CLI；先脱敏后回查', async t => {
  const { api, world, vault } = await agentFixture(t);
  world.mcpSecrets.get(world.mcpKey).keyTier = 'internal';
  const streams = await Promise.all(['', '?includeSecret=1'].map(q => openSseStream(world.bffOrigin, world.sessionToken, q)));
  const [normal, privateView] = streams;
  t.after(() => Promise.all(streams.map(s => s.close())));
  const safe = obj => assert.doesNotMatch(JSON.stringify(obj), /PII|attachments|fileSummaries|toolCalls/);
  const file = vault.seedFile({ id: 'file_priv1234', group: 'temp', fileName: 'PII.png',
    content: Buffer.from('fake image'), mimeType: 'image/png' });
  const { runId, userMessage } = await api('messages', {
    secret: true, content: 'PII-question', attachments: [{ fileId: file.id }],
  }, 201);
  safe(userMessage);
  assert.equal(vault.readDecrypted('files.json').files[0].access, 'secret');
  const poll = () => api('runner/poll', { timeoutMs: 0, runnerInfo: { cacheLedger: true } });
  const { job } = await poll();
  assert.equal(job.userMessage.content, 'PII-question');
  assert.equal(job.secret, true);
  const filesHeaders = { cookie: `vh_session=${world.sessionToken}` };
  const list = await apiJson(world.bffOrigin, '/api/ai-desk/files', { headers: filesHeaders });
  assert.equal(list.status, 200);
  assert.doesNotMatch(list.text, /PII/);
  const url = `${world.bffOrigin}/api/ai-desk/files/${file.id}/content`;
  assert.equal((await fetch(url, { headers: filesHeaders })).status, 404);
  assert.equal(await (await fetch(`${url}?includeSecret=1`, { headers: filesHeaders })).text(), 'fake image');
  const chunk = (grant = '') => fetch(`${world.bffOrigin}/api/ai-desk/mcp-blobs/files/${file.id}/chunk/0`, {
    headers: { ...runnerHeaders(world.mcpKey), 'x-assistant-attachment': grant },
  });
  assert.equal((await chunk()).status, 404);
  assert.equal((await chunk('invalid')).status, 404);
  assert.equal(await (await chunk(job.attachmentGrant)).text(), 'fake image');
  assert.equal(job.forceNewSession, true);
  assert.deepEqual(job.session.cliSessions, {});
  assert.equal(job.session.messages.find(m => m.runId === runId && m.role === 'user')?.content, 'PII-question');
  assert.ok(job.secretBoard);
  await api('messages/secret', { runId, secret: true }, 409);
  await api('runner/event', { runId, type: 'delta', text: 'PII-delta' });
  await api('runner/event', { runId, type: 'tool', detail: 'PII-live', toolCall: { name: 'PII-name' } });
  await privateView.waitForEvent(e => e.data.delta === 'PII-delta');
  safe(await api('state'));
  safe(await api('messages'));
  assert.match(JSON.stringify(await api('state?includeSecret=1')), /PII-live/);
  await api('runner/complete', { runId, runGrant: job.runGrant, status: 'done', content: 'PII-answer', error: 'PII-error',
    cliSessionUpdate: { route: job.route, sessionId: 'PII-cli' }, secretBoardUpdate: 'PII-board',
    fileSummaries: [{ fileId: file.id, summary: 'PII-summary' }], toolCalls: [{ name: 'PII-tool' }] });
  await normal.waitForEvent(e => e.event === 'complete');
  const secretStateAfter = await api('state?includeSecret=1');
  assert.equal(secretStateAfter.secretBoard?.content, 'PII-board');
  assert.equal((await api('state')).secretBoard, undefined);
  assert.equal((await chunk(job.attachmentGrant)).status, 404);
  const privatePage = await api('messages?includeSecret=1');
  assert.equal(privatePage.messages[1].toolCalls[0].name, 'PII-tool');
  assert.equal(privatePage.messages[1].fileSummaries[0].summary, 'PII-summary');
  assert.deepEqual(vault.readDecrypted(assistantSessionKey()).cliSessions, {});
  safe(await api('state'));
  safe(await api('messages'));
  const { runId: nextId } = await api('messages', { content: 'ordinary' }, 201);
  const { job: d, cacheSync } = await poll();
  assert.equal(d.kind, 'desensitize');
  assert.equal(d.targetMessages[0].content, 'PII-question');
  assert.doesNotMatch(JSON.stringify(d), /PII-answer|PII-tool|PII-summary|cliSessions|board|session|attachments|schedules/);
  assert.deepEqual(cacheSync.active, []);
  assert.equal((await poll()).job, null);
  await api('runner/complete', { runId: d.runId, kind: d.kind, targetRunId: runId, status: 'done',
    desensitizeUpdate: { items: [
      { id: d.targetIds[0], redactedContent: '咨询医疗建议' },
      { id: d.targetIds[1], redactedContent: '北京王某123456超长私人信息' },
    ] } });
  await normal.waitForEvent(e => e.event === 'messages_secret_changed');
  safe(normal.events);
  const { job: next } = await poll();
  assert.equal(next.runId, nextId);
  assert.deepEqual(next.session.cliSessions, {});
  safe(next);
  assert.deepEqual(next.session.messages.slice(0, 2).map(m => [m.content, m.desensitizeStatus]), [
    ['[保密提问：咨询医疗建议]', 'done'], ['[保密回复]', 'error'],
  ]);
  assert.equal((await api('history', { query: 'PII', includeSecret: true })).total, 0);
  await api('runner/complete', { runId: nextId, status: 'done' });
  await api('messages/secret', { runId, secret: false }, 403);
  await api('messages/secret', { runId, secret: false, includeSecret: true });
  assert.equal((await api('messages')).messages[0].content, 'PII-question');
  assert.equal(vault.readDecrypted('files.json').files[0].access, 'normal');
});

test('P4 单条解除保密：HTTP 与双 SSE 按整轮投影，不泄露关联摘要或解开兄弟附件锁', async t => {
  const { api, world, vault } = await agentFixture(t);
  const file = vault.seedFile({ group: 'temp', fileName: 'private.txt', content: 'private' });
  vault.seed(assistantSessionKey(), { messages: [
    { id: 'u', runId: 'r', role: 'user', content: 'private-question',
      attachments: [{ fileId: file.id, fileName: file.fileName, group: 'temp', size: file.size }] },
    { id: 'a', runId: 'r', role: 'assistant', content: 'released reply',
      fileSummaries: [{ fileId: file.id, summary: 'private-summary' }], toolCalls: [{ name: 'private-tool' }] },
    { id: 'other', runId: 'other', role: 'user', content: 'unrelated' },
  ] });
  await api('messages/secret', { runId: 'r', secret: true });
  const streams = await Promise.all(['', '?includeSecret=1'].map(q => openSseStream(world.bffOrigin, world.sessionToken, q)));
  t.after(() => Promise.all(streams.map(s => s.close())));
  const unlocked = await api('messages/secret', { messageIds: ['a'], secret: false, includeSecret: true });
  const [normal, revealed] = await Promise.all(streams.map(s => s.waitForEvent(e => e.event === 'messages_secret_changed')));
  assert.doesNotMatch(JSON.stringify(normal.data), /private|attachments|fileSummaries|toolCalls|unrelated/);
  assert.deepEqual(normal.data.messages, (await api('messages')).messages.slice(0, 2));
  assert.equal(normal.data.messages[0].content, '[保密提问]');
  assert.equal(normal.data.messages[1].content, 'released reply');
  assert.deepEqual(unlocked.messages, revealed.data.messages);
  assert.deepEqual(unlocked.messages, (await api('messages?includeSecret=1')).messages.slice(0, 2));
  assert.equal(unlocked.messages[0].attachments[0].fileName, 'private.txt');
  assert.equal(unlocked.messages[1].fileSummaries[0].summary, 'private-summary');
  assert.equal(unlocked.messages[1].toolCalls[0].name, 'private-tool');
  assert.deepEqual(vault.readDecrypted('files.json').files[0].assistantLocks, ['cloud-main:u']);
  // No-op updates still need the sibling for a consistent response, without another write.
  const version = vault.getMeta(assistantSessionKey()).version;
  const retry = await api('messages/secret', { messageIds: ['u'], secret: true });
  assert.deepEqual(retry.messages, normal.data.messages);
  assert.equal(vault.getMeta(assistantSessionKey()).version, version);

  // Once the final restriction is removed the public sibling's details must be restored too.
  await api('messages/secret', { messageIds: ['u'], secret: false, includeSecret: true });
  const restored = await streams[0].waitForEvent(e => e.event === 'messages_secret_changed' && !e.data.messages[0].secret);
  assert.deepEqual(restored.data.messages, (await api('messages')).messages.slice(0, 2));
  assert.equal(restored.data.messages[1].fileSummaries[0].summary, 'private-summary');
  assert.equal(vault.readDecrypted('files.json').files[0].assistantLocks, undefined);
});

test('P4 仅保密此条：跨轮选择只修改目标，普通 HTTP 与 SSE 替换完整受影响轮次', async t => {
  const { api, world, vault } = await agentFixture(t);
  vault.seed(assistantSessionKey(), { messages: [
    { id: 'u1', runId: 'r1', role: 'user', content: 'private-question' },
    { id: 'a1', runId: 'r1', role: 'assistant', content: 'answer', toolCalls: [{ name: 'private-tool' }] },
    { id: 'other', runId: 'other', role: 'user', content: 'unrelated' },
    { id: 'u2', runId: 'r2', role: 'user', content: 'question',
      attachments: [{ fileId: 'file_abcd', fileName: 'private.txt', size: 7 }] },
    { id: 'a2', runId: 'r2', role: 'assistant', content: 'private-answer' },
  ] });
  const stream = await openSseStream(world.bffOrigin, world.sessionToken);
  t.after(() => stream.close());
  const locked = await api('messages/secret', { messageIds: ['a2', 'u1'], secret: true });
  const event = await stream.waitForEvent(e => e.event === 'messages_secret_changed');
  assert.deepEqual(locked.messages.map(m => m.id), ['u1', 'a1', 'u2', 'a2']);
  assert.deepEqual(locked.messages.map(m => m.content), ['[保密提问]', 'answer', 'question', '[保密回复]']);
  assert.deepEqual(event.data.messages, locked.messages);
  assert.doesNotMatch(JSON.stringify(locked), /private|unrelated|attachments|toolCalls/);
  const stored = vault.readDecrypted(assistantSessionKey()).messages;
  assert.deepEqual(stored.filter(m => m.secret).map(m => m.id), ['u1', 'a2']);
  assert.equal(stored[1].toolCalls[0].name, 'private-tool');
  assert.equal(stored[3].attachments[0].fileName, 'private.txt');
});

test('P4 旧轮上锁：孤儿认领、解锁与迟到回写、清空热缓存与压缩底座', async t => {
  const { api, world, turn, vault } = await agentFixture(t);
  world.mcpSecrets.get(world.mcpKey).keyTier = 'internal';
  const { runId, route } = await turn();
  await api('runner/complete', { runId, status: 'done', content: 'private-reply', cliSessionUpdate: { route, sessionId: 'old' } });
  const session = vault.readDecrypted(assistantSessionKey());
  assert.equal(session.cliSessions[route].sessionId, 'old');
  session.compactSummary = 'private-summary';
  session.compactCursor = 2;
  session.pendingBase = { summary: 'private-base', snapshotMsgId: session.messages[1].id, createdAt: session.updatedAt };
  vault.seed(assistantSessionKey(), session);
  await api('messages/secret', { runId, messageIds: ['bogus'], secret: true }, 400);
  await api('messages/secret', { messageIds: [session.messages[0].id, 'bogus'], secret: true }, 404);
  const locked = await api('messages/secret', { messageId: session.messages[0].id, secret: true });
  assert.equal(locked.messages.length, 2);
  const stored = vault.readDecrypted(assistantSessionKey());
  assert.deepEqual(stored.cliSessions, {});
  assert.equal(stored.pendingBase, null);
  assert.equal(stored.compactSummary, '');
  const poll = async () => (await api('runner/poll', { timeoutMs: 0 })).job;
  const first = await poll();
  world.setClock(() => Date.now() + 100_000);
  const again = await poll();
  assert.notEqual(again.runId, first.runId);
  const complete = d => api('runner/complete', { runId: d.runId, kind: d.kind, status: 'done', targetRunId: runId,
    desensitizeUpdate: { items: d.targetIds.map(id => ({ id, redactedContent: '一般信息咨询' })) } });
  await complete(first);
  assert.equal((await api('messages')).messages[0].desensitizeStatus, 'pending');
  await complete(again);
  const compact = await poll();
  assert.equal(compact.kind, 'compact');
  assert.doesNotMatch(JSON.stringify(compact), /private-|hello/);
  await api('messages/secret', { runId, secret: true, regenerate: true });
  await api('runner/complete', { runId: compact.runId, kind: 'compact', status: 'done', compactUpdate: { compactSummary: 'stale' } });
  const retry = await poll();
  await api('messages/secret', { runId, secret: false, includeSecret: true });
  await complete(retry);
  const state = (await api('state')).session;
  assert.equal(state.compactSummary, '');
  assert.equal(state.messages[1].content, 'private-reply');
  assert.equal(state.messages[1].desensitizeStatus, undefined);
});

test('P4 保密发送遇到并发轮次：回滚未提交的锁，保留文件原权限和其他助手引用', async t => {
  const { vault, api } = await agentFixture(t);
  const files = ['normal', 'secret', 'normal'].map((access, i) => vault.seedFile({
    group: 'temp', fileName: `file-${i}.txt`, content: 'sample', access,
  }));
  await api('messages', { secret: true, agentId: 'win-pc', attachments: [{ fileId: files[2].id }] }, 201);
  const manifest = () => vault.readDecrypted('files.json').files;
  const before = manifest();
  let locked;
  vault.beforePut = key => {
    if (key !== assistantSessionKey()) return;
    locked = manifest();
    vault.seed(key, { messages: [{ id: 'winner', role: 'assistant', runId: 'schedule', status: 'running' }] });
  };
  const response = await api('messages', {
    secret: true, attachments: files.map(f => ({ fileId: f.id })),
  }, 409);
  assert.equal(response.code, 'run-in-progress');
  assert.deepEqual(locked.map(f => f.assistantLocks.length), [1, 1, 2]);
  assert.deepEqual(manifest(), before);
  assert.deepEqual(vault.readDecrypted(assistantSessionKey()).messages.map(m => m.id), ['winner']);
});

test('P4 保密发送连续 CAS 冲突后可重发，成功重试只保留一次锁', async t => {
  const { vault, api } = await agentFixture(t);
  const file = vault.seedFile({ group: 'temp', fileName: 'retry.txt', content: 'test', mimeType: 'text/plain' });
  const body = { secret: true, attachments: [{ fileId: file.id }] };
  const manifest = () => vault.readDecrypted('files.json').files[0];
  let conflicts = 5;
  vault.beforePut = key => {
    if (key === assistantSessionKey() && conflicts > 0) {
      conflicts--;
      vault.seed(key, { messages: [] });
    }
  };
  assert.equal((await api('messages', body, 409)).code, 'conflict');
  assert.deepEqual(manifest(), file);
  const { userMessage } = await api('messages', body, 201);
  assert.equal(conflicts, 0);
  assert.deepEqual(manifest().assistantLocks, [`cloud-main:${userMessage.id}`]);
});

test('P4 保密发送 Vault 异常：仅撤销未提交的锁，已落盘但丢失响应仍保密', async t => {
  let commit = false;
  const { vault, api } = await agentFixture(t, { async fetchImpl(url, init) {
    if (init.method === 'PUT' && url.pathname.endsWith(`/${assistantSessionKey()}`)) {
      if (commit) await (await fetch(url, init)).json();
      throw new Error('lost session response');
    }
    return fetch(url, init);
  } });
  const file = vault.seedFile({ group: 'temp', fileName: 'retry.txt', content: 'test', mimeType: 'text/plain' });
  const body = { secret: true, attachments: [{ fileId: file.id }] };
  const manifest = () => vault.readDecrypted('files.json').files[0];
  await api('messages', body, 502);
  assert.deepEqual(manifest(), file);
  commit = true;
  await api('messages', body, 502);
  const [user] = vault.readDecrypted(assistantSessionKey()).messages;
  assert.equal(user.secret, true);
  assert.equal(manifest().access, 'secret');
  assert.deepEqual(manifest().assistantLocks, [`cloud-main:${user.id}`]);
});

test('P4 保密发送文件锁已写入但响应丢失，回滚也冲突时下次会话读取重试', async t => {
  let dropResponse = true;
  const { vault, api } = await agentFixture(t, { async fetchImpl(url, init) {
    const response = await fetch(url, init);
    if (dropResponse && init.method === 'PUT' && url.pathname.endsWith('/files.json')) {
      dropResponse = false;
      await response.json();
      throw new Error('lost manifest response');
    }
    return response;
  } });
  const file = vault.seedFile({ group: 'temp', fileName: 'retry.txt', content: 'test', mimeType: 'text/plain' });
  vault.beforePut = key => {
    if (!dropResponse && key === 'files.json') vault.seed(key, vault.readDecrypted(key));
  };
  await api('messages', { secret: true, attachments: [{ fileId: file.id }] }, 502);
  const [locked] = vault.readDecrypted('files.json').files;
  assert.equal(locked.assistantLocks.length, 1);
  assert.equal(locked.access, 'secret');
  vault.beforePut = null;
  await api('messages?agentId=win-pc');
  assert.deepEqual(vault.readDecrypted('files.json').files, [locked]);
  const state = await api('messages');
  assert.deepEqual(state.messages, []);
  assert.doesNotMatch(JSON.stringify(state), /retry.txt|assistantLocks|pendingPostRollbacks/);
  assert.deepEqual(vault.readDecrypted('files.json').files, [file]);
});

test('P4 清空仅移除本助手的临时附件引用；共享文件保持保密，文件页可管理', async t => {
  const { vault, api, world } = await agentFixture(t);
  const file = vault.seedFile({ group: 'temp', fileName: 'private.txt', content: 'private' });
  const manifest = () => vault.readDecrypted('files.json').files[0];
  const files = async () => (await apiJson(world.bffOrigin, '/api/ai-desk/files', {
    headers: { cookie: `vh_session=${world.sessionToken}` },
  })).json.files;
  const send = async agentId => {
    const { runId, userMessage } = await api('messages', {
      agentId, secret: true, content: 'secret input', attachments: [{ fileId: file.id }],
    }, 201);
    await api('compact', { agentId, clearMessages: true }, 409);
    await api('cancel', { agentId, runId });
    return userMessage.id;
  };
  const mainId = await send('cloud-main');
  const otherId = await send('win-pc');
  assert.deepEqual(manifest().assistantLocks, [`cloud-main:${mainId}`, `win-pc:${otherId}`]);
  // A losing session CAS must not release even one reference.
  vault.beforePut = key => {
    if (key === assistantSessionKey()) vault.seed(key, vault.readDecrypted(key));
  };
  await api('compact', { clearMessages: true }, 409);
  assert.equal(manifest().assistantLocks.length, 2);
  vault.beforePut = null;
  const cleared = await api('compact', { clearMessages: true });
  assert.deepEqual(cleared.session.messages, []);
  assert.doesNotMatch(JSON.stringify(cleared), /private|secret input|assistantLocks/);
  assert.deepEqual(manifest().assistantLocks, [`win-pc:${otherId}`]);
  assert.equal(manifest().assistantRestoreNormal, undefined);
  assert.equal(manifest().access, 'secret');
  assert.deepEqual(await files(), []);
  await api('compact', { agentId: 'win-pc', clearMessages: true });
  assert.equal(manifest().assistantLocks, undefined);
  assert.equal(manifest().assistantRestoreNormal, undefined);
  assert.equal(manifest().access, 'secret');
  assert.deepEqual((await files()).map(f => f.id), [file.id]);
});

test('P4 清空后文件清单 CAS 冲突可恢复；重试不会降级原有保密文件', async t => {
  const { vault, api } = await agentFixture(t);
  const file = vault.seedFile({ group: 'temp', fileName: 'private.txt', content: 'private', access: 'secret' });
  const { runId, userMessage } = await api('messages', {
    secret: true, content: 'secret input', attachments: [{ fileId: file.id }],
  }, 201);
  await api('cancel', { runId });
  vault.beforePut = key => {
    if (key === 'files.json') vault.seed(key, vault.readDecrypted(key));
  };
  const cleared = await api('compact', { clearMessages: true });
  assert.equal(JSON.stringify(cleared).includes(userMessage.id), false);
  assert.equal(vault.readDecrypted('files.json').files[0].assistantLocks.length, 1);
  vault.beforePut = null;
  const state = await api('state');
  assert.deepEqual(state.session.messages, []);
  assert.equal(JSON.stringify(state).includes(userMessage.id), false);
  assert.equal(vault.readDecrypted(assistantSessionKey()).pendingAttachmentReleases, undefined);
  const restored = vault.readDecrypted('files.json').files[0];
  assert.equal(restored.assistantLocks, undefined);
  assert.equal(restored.assistantRestoreNormal, undefined);
  assert.equal(restored.access, 'secret');
});

test('P4 达到消息上限自动淘汰保密轮也不会遗留文件锁', async t => {
  const { vault, api } = await agentFixture(t);
  const file = vault.seedFile({ group: 'temp', fileName: 'private.txt', content: 'private' });
  const { runId } = await api('messages', {
    secret: true, content: 'secret input', attachments: [{ fileId: file.id }],
  }, 201);
  await api('cancel', { runId });
  const session = vault.readDecrypted(assistantSessionKey());
  for (let i = session.messages.length; i < MAX_ASSISTANT_MESSAGES; i++) {
    session.messages.push({ id: `m${i}`, role: 'user', runId: `r${i}`, content: 'public' });
  }
  vault.seed(assistantSessionKey(), session);
  await api('messages', { content: 'next' }, 201);
  assert.equal(vault.readDecrypted(assistantSessionKey()).messages[0].id, 'm2');
  const restored = vault.readDecrypted('files.json').files[0];
  assert.equal(restored.assistantLocks, undefined);
  assert.equal(restored.access, 'secret');
});

test('P4 独立 MCP 历史投影与 Runner 协议一致：主题白名单、路由、附件与混合保密轮', async t => {
  const { vault, api } = await agentFixture(t);
  const ref = { fileId: 'file_abcd', fileName: 'public.pdf', size: 7, mimeType: 'application/pdf',
    title: 'public title', group: 'temp', unknown: 'hidden-extra' };
  const summary = { fileId: ref.fileId, summary: 'public\nreport', unknown: 'hidden-extra' };
  const messages = [
    ...ASSISTANT_TOPICS.map((topic, i) => ({
      role: i % 2 ? 'assistant' : 'user', secret: true, content: 'hidden-body',
      redactedContent: i % 2 ? `[保密回复：${topic}]` : topic, routeLabel: 'hidden-label',
      attachments: [ref], fileSummaries: [summary], toolCalls: [{ name: 'hidden-tool' }],
    })),
    ...[...DEFAULT_ASSISTANT_ROUTES, ...LEGACY_ASSISTANT_ROUTES].map(({ id }) => ({ role: 'assistant', route: id, content: 'ok' })),
    { role: 'assistant', attachments: [null, ref, ref], fileSummaries: [summary, summary] },
    { role: 'user', runId: 'mixed', content: 'shown', attachments: [{ ...ref, fileName: 'hidden-file' }] },
    { role: 'assistant', runId: 'mixed', secret: true, redactedContent: '[保密回复：张三住址]' },
  ].map((m, i) => ({ id: `m${i}`, runId: `r${i}`, createdAt: new Date(i * 1000).toISOString(), ...m }));
  const doc = { messages, compactCursor: '8', compactSummary: 'hidden-summary' };
  vault.seed(assistantSessionKey(), doc);
  const expected = projectSessionForRunner(normalizeAssistantSessionDoc(doc));
  const result = await api('history', { limit: 50, includeSecret: true });
  assert.equal(result.compactCursor, expected.compactCursor);
  assert.deepEqual(result.messages, expected.messages.map((m, i) => {
    const { id, runId, role, createdAt, route, content } = m;
    const row = { sequence: i + 1, id, runId, role, createdAt, route, content };
    for (const key of ['secret', 'routeLabel', 'attachments', 'fileSummaries']) {
      if (m[key] !== undefined) row[key] = m[key];
    }
    return row;
  }));
  assert.doesNotMatch(JSON.stringify(result), /hidden|张三住址/);
  assert.equal((await api('history', { query: 'hidden', before: messages.at(-1).id })).total, 0);
  assert.equal((await api('history', { query: 'PUBLIC.PDF' })).total, 1);
});

// P5: exercise the public routes and the encrypted session (not just the pure
// transitions). Concurrent pollers must never consume the same work twice.
async function poolFixture(t, options) {
  const { vault, api, world } = await agentFixture(t, options);
  world.mcpSecrets.get(world.mcpKey).keyTier = 'internal';
  const session = () => vault.readDecrypted(assistantSessionKey());
  const post = content => api('messages', { content }, 201);
  const poll = async () => (await api('runner/poll', { timeoutMs: 0,
    runnerInfo: { concurrent: true, cacheLedger: true } })).job;
  const claim = async text => {
    const { runId } = await post(text);
    const job = await poll();
    assert.equal(job.runId, runId);
    return job;
  };
  const identity = ({ runId, runGrant }) => ({ runId, runGrant });
  const event = (job, type = 'ping', text) => api('runner/event', { ...identity(job), type, text,
    ...(type === 'tool' ? { toolCall: { id: 't1', name: 'lookup' } } : {}) });
  const complete = (job, content, extra) => api('runner/complete', { ...identity(job), kind: job.kind,
    status: 'done', content, ...extra });
  const steer = (bgId, message, mode = 'followup') => api('bg_steer', { bgId, message, mode });
  const compact = async () => {
    const { runId } = await api('compact', {});
    const job = await poll();
    assert.equal(job.kind, 'compact');
    assert.equal(job.runId, runId);
    return job;
  };
  return { world, api, session, vault, post, poll, claim, event, complete, steer, compact, identity };
}

test('P5 M0..M5: merge pending + unproductive claim, fence stale deltas/completion, overflow queues once', async t => {
  const { api, session, post, poll, event, complete } = await poolFixture(t, { assistantBackgroundLimit: 1 });
  const { runId } = await post('M0');
  for (const text of ['M1', 'M2']) assert.equal((await post(text)).runId, runId);
  const first = await poll();
  assert.equal(first.userMessage.content, 'M0\n\nM1\n\nM2');
  await event(first, 'status', 'starting');
  await post('M3');
  await post('M4');
  await post('M5');
  assert.ok((await event(first, 'delta', 'obsolete')).cancelRequested);
  await complete(first, 'obsolete', { boardUpdate: 'bad' });
  const jobs = (await Promise.all([poll(), poll(), poll()])).filter(Boolean);
  assert.equal(jobs.length, 1);
  const [job] = jobs;
  assert.equal(job.assistantMessageId, first.assistantMessageId);
  assert.notEqual(job.runId, runId);
  assert.equal(job.userMessage.content, ['M0','M1','M2','M3','M4','M5'].join('\n\n'));
  assert.equal(session().activeBackgrounds.length, 0);
  assert.equal(session().messages.length, 7);
  assert.equal((await api('board')).board.content, '');
  await event(job, 'tool');
  const { bgId } = await api('bg_spawn', { instruction: 'busy' });
  await api('bg_spawn', { instruction: 'overflow' }, 409);
  const next = await post('queued1');
  assert.equal((await post('queued2')).runId, next.runId);
  assert.equal((await poll()).bgId, bgId);
  assert.equal(await poll(), null);
  await complete(job, 'first');
  assert.equal((await poll()).userMessage.content, 'queued1\n\nqueued2');
  assert.equal(session().interactEpoch, 1);
});

test('P5 tool-only demotion, followup FIFO, interrupt + resume, busy Inbox, already_completed before delivery', async t => {
  const { api, world, session, claim, poll, complete, event, steer, identity } = await poolFixture(t);
  const stream = await openSseStream(world.bffOrigin, world.sessionToken);
  t.after(() => stream.close());
  const old = await claim('research');
  await event(old, 'tool');
  const current = await claim('also check X');
  const [bg] = current.session.activeBackgrounds;
  assert.equal(bg.kind, 'demoted');
  assert.equal(bg.toolSteps, 1);
  assert.equal(current.interactEpoch, 2);
  assert.ok(!session().messages.some(m => m.id === old.assistantMessageId));
  await api('runner/bg_list', identity(old), 403);
  await api('runner/bg_list', { ...identity(current), runGrant: 'wrong' }, 403);
  await api('runner/bg_steer', { ...identity(current), bgId: bg.bgId, message: 'one', mode: 'followup' });
  await steer(bg.bgId, 'two');
  assert.equal((await event(old)).cancelRequested, false);
  const cliSessionUpdate = { route: old.route, sessionId: 'work' };
  await complete(old, 'draft', { boardUpdate: 'wrong', cliSessionUpdate });
  await complete(old, 'duplicate', { boardUpdate: 'also wrong' });
  const step = await poll();
  assert.equal(step.userMessage.content, 'one\n\ntwo');
  assert.equal(step.session.cliSessions[old.route].sessionId, 'work');
  assert.equal(step.session.messages.length, 0);
  await steer(bg.bgId, 'change direction', 'interrupt');
  assert.ok((await event(step)).cancelRequested);
  await complete(step, 'unfinished', { status: 'canceled', cliSessionUpdate });
  const redo = await poll();
  assert.equal(redo.userMessage.content, 'change direction');
  assert.equal(redo.session.cliSessions[old.route].sessionId, 'work');
  await event(current, 'delta', 'speaking');
  await complete(redo, 'final\n<board_update>bad</board_update>', { boardUpdate: 'bad', cliSessionUpdate });
  assert.equal(session().handoffInbox[0].message.content, 'final');
  assert.equal(session().messages.at(-1).runId, current.runId);
  assert.equal(session().messages.at(-1).status, 'running');
  assert.equal(await poll(), null);
  const late = await steer(bg.bgId, 'late');
  assert.equal(late.status, 'already_completed');
  assert.equal(late.finalOutput, 'final');
  assert.equal((await api('board')).board.content, '');
  await complete(current, 'forwarded', { boardUpdate: 'allowed' });
  const final = session().messages.at(-1);
  assert.equal(final.id, late.messageId);
  assert.equal(final.content, 'final');
  assert.equal(final.triggerSource, 'handoff');
  assert.equal(final.handoffFromBgId, bg.bgId);
  assert.equal(session().messages.length, 4);
  assert.deepEqual(session().cliSessions, {});
  assert.deepEqual(session().handoffInbox, []);
  assert.deepEqual(session().pendingContextSync, [final.id]);
  await stream.waitForEvent(e => e.event === 'complete' && e.data.message?.id === final.id);
  assert.equal(await poll(), null);
  assert.equal((await api('board')).board.content, 'allowed');
  const next = await claim('next');
  assert.deepEqual(next.session.pendingContextSync, [final.id]);
  await complete(next, 'yes');
  assert.deepEqual(session().pendingContextSync, []);
});

test('P5 streaming demotion finishes in place unless steered, late sync survives running Interact', async t => {
  const { api, claim, poll, event, complete, session, steer } = await poolFixture(t);
  const first = await claim('one');
  await event(first, 'delta', 'start');
  const second = await claim('two');
  await event(first, 'delta', 'end');
  assert.equal((await api('state')).session.messages[1].content, 'startend');
  await complete(first, 'startend', { boardUpdate: 'forbidden', cliSessionUpdate: { route: first.route, sessionId: 'stale' } });
  assert.equal(session().messages[1].status, 'done');
  assert.equal(session().messages.length, 4);
  assert.deepEqual(session().pendingContextSync, [first.assistantMessageId]);
  await event(second, 'delta', 'partial');
  const third = await claim('three');
  const { bgId } = third.session.activeBackgrounds[0];
  await steer(bgId, 'extra');
  assert.equal(session().messages[3].status, 'canceled');
  await complete(second, 'hidden');
  await complete(third, 'third');
  assert.deepEqual(session().pendingContextSync, []);
  const last = await poll();
  assert.equal(last.bgId, bgId);
  await complete(last, 'finished');
  const state = (await api('state')).session;
  assert.deepEqual(state.messages.map(m => m.content), ['one','startend','two','partial','three','third','finished']);
  assert.deepEqual(state.pendingContextSync, [state.messages.at(-1).id]);
  assert.equal((await steer(bgId, 'late')).messageId, state.messages.at(-1).id);
});

test('P5 worker control: run-scoped tab leases across agents, cancel fencing, decision-only non-preemptive wake', async t => {
  const { api, claim, poll, session, identity, complete, event } = await poolFixture(t);
  const main = await claim('turn');
  const { bgId } = await api('runner/bg_spawn', { ...identity(main), instruction: 'go', subdir: 'docs' });
  await api('bg_spawn', { instruction: 'bad', subdir: '..' }, 400);
  const job = await poll();
  assert.equal(job.kind, 'worker');
  assert.equal(job.subdir, 'docs');
  await api('runner/bg_spawn', { ...identity(job), instruction: 'recurse' }, 403);
  const tab = (caller, action, status = 200) => api('runner/tab', { ...identity(caller), pageId: '42', action,
    agentId: caller.agentId }, status);
  await tab(job, 'acquire');
  assert.equal((await api('bg_list', {})).active[0].pageId, '42');
  await tab(main, 'release', 403);
  await tab(main, 'acquire', 409);
  await api('messages', { content: 'other', agentId: 'beta' }, 201);
  const other = (await api('runner/poll', { agentId: 'beta', timeoutMs: 0 })).job;
  await tab(other, 'acquire', 409);
  await api('bg_cancel', { bgId });
  assert.ok((await event(job)).cancelRequested);
  await complete(job, 'late', { boardUpdate: 'late' });
  await tab(other, 'acquire');
  await api('bg_spawn', { instruction: 'decide' });
  const decision = await poll();
  await complete(decision, 'question', { needInput: true });
  assert.equal(session().messages.length, 2);
  assert.equal(await poll(), null);
  await complete(main, 'done');
  const wake = await poll();
  assert.equal(wake.triggerSource, 'handoff');
  assert.equal(wake.userMessage.content, 'question');
  assert.equal(session().messages.length, 3);
  assert.equal(session().messages.at(-1).role, 'assistant');
  await complete(wake, 'answer');
  assert.equal(await poll(), null);
});

for (const mode of ['idle', 'yield', 'preempt']) test(`P5 snapshotMsgId: ${mode}, preserve delta and fence stale completion`, async t => {
  const { claim, session, compact, complete, event, api } = await poolFixture(t);
  const first = await claim('M0');
  const update = sessionId => ({ cliSessionUpdate: { route: first.route, sessionId } });
  await complete(first, 'A0', update('old'));
  const snapshot = await compact();
  const snapshotMsgId = first.assistantMessageId;
  assert.equal(snapshot.snapshotMsgId, snapshotMsgId);
  assert.equal(snapshot.session.messages.at(-1).id, snapshotMsgId);
  assert.deepEqual(snapshot.session.cliSessions, {});
  const active = await claim('M1');
  await event(active, 'delta', 'A1');
  if (mode === 'idle') await complete(active, 'A1', update('intervening'));
  const finish = () => complete(snapshot, '', { compactUpdate: { compactSummary: 'base', snapshotMsgId,
    compactCursor: 999, resetCliSessions: true }, ...update('compact-cli'), boardUpdate: 'bad' });
  await finish();
  if (mode !== 'idle') {
    assert.equal(session().pendingBase.snapshotMsgId, snapshotMsgId);
    assert.equal(session().cliSessions[first.route].sessionId, 'old');
    assert.equal(session().interactEpoch, 1);
    if (mode === 'yield') await complete(active, 'A1', update('intervening'));
  }
  const next = await claim('M2');
  assert.equal(next.interactEpoch, 2);
  assert.equal(next.session.compactSnapshotMsgId, snapshotMsgId);
  assert.equal(next.session.compactCursor, 2);
  assert.equal(next.session.compactSummary, 'base');
  assert.deepEqual(next.session.cliSessions, {});
  assert.equal(session().pendingBase, null);
  assert.equal(next.session.messages[2].content, 'M1');
  assert.equal(next.session.messages[3].content, 'A1');
  await complete(next, 'A2', update('new'));
  if (mode === 'preempt') await complete(active, 'A1 done', update('demoted'));
  await finish();
  assert.equal(session().cliSessions[first.route].sessionId, 'new');
  assert.equal(session().interactEpoch, 2);
  assert.equal((await api('board')).board.content, '');
});

test('P5 auto Compact singleton: snapshot survives sliding history, secret invalidates and requeues projected job', async t => {
  const { vault, api, poll, session, complete, claim } = await poolFixture(t);
  const messages = Array.from({ length: MAX_ASSISTANT_MESSAGES }, (_, i) => ({ id: `m${i}`, runId: `r${i >> 1}`,
    role: i % 2 ? 'assistant' : 'user', content: `text-${i}`, ...(i % 2 ? { status: 'done' } : {}) }));
  vault.seed(assistantSessionKey(), { messages });
  const first = await poll();
  assert.equal(first.kind, 'compact');
  assert.equal(await poll(), null);
  const next = await claim('new');
  await complete(next, 'latest');
  await complete(first, '', { compactUpdate: { compactSummary: 'short', snapshotMsgId: first.snapshotMsgId } });
  assert.equal(session().compactCursor, MAX_ASSISTANT_MESSAGES - 2);
  assert.deepEqual(session().messages.slice(-2).map(m => m.content), ['new','latest']);
  await api('compact', {});
  const stale = await poll();
  await api('messages/secret', { messageId: first.snapshotMsgId, secret: true });
  await complete(stale, '', { compactUpdate: { compactSummary: 'unsafe', snapshotMsgId: stale.snapshotMsgId } });
  const redact = await poll();
  assert.equal(redact.kind, 'desensitize');
  await complete(redact, '', { targetRunId: redact.targetRunId });
  const replacement = await poll();
  assert.equal(replacement.kind, 'compact');
  assert.notEqual(replacement.runId, stale.runId);
  assert.doesNotMatch(JSON.stringify(replacement), /text-199|unsafe|short/);
  assert.equal(session().pendingBase, null);
});


test('P5 pending and claimed Compact cancellation fence late successful updates', async t => {
  const { api, claim, poll, complete, compact, session } = await poolFixture(t);
  const front = await claim('first');
  await complete(front, 'result', { cliSessionUpdate: { route: front.route, sessionId: 'keep' } });
  const pending = await api('compact', {});
  assert.equal((await api('cancel', { runId: pending.runId })).status, 'canceled');
  assert.equal(await poll(), null);
  const running = await compact();
  await api('cancel', { runId: running.runId });
  await complete(running, '', { compactUpdate: { compactSummary: 'stale', snapshotMsgId: running.snapshotMsgId } });
  assert.equal(session().compactSummary, '');
  assert.equal(session().cliSessions[front.route].sessionId, 'keep');
  assert.deepEqual(session().activeBackgrounds, []);
});

test('P5 persisted mailbox wake is claimed once without a fake user message', async t => {
  const { vault, session, poll, complete } = await poolFixture(t);
  vault.seed(assistantSessionKey(), { handoffInbox: [{ triggerSource: 'mailbox', fromBgId: 'mail-1',
    mailId: 'mail-1', fromAgentId: 'beta', summary: 'check task' }] });
  const jobs = (await Promise.all([poll(), poll()])).filter(Boolean);
  assert.equal(jobs.length, 1);
  const [job] = jobs;
  assert.equal(job.triggerSource, 'mailbox');
  assert.equal(job.userMessage.content, 'check task');
  assert.deepEqual(session().messages.map(m => m.role), ['assistant']);
  await complete(job, 'ok');
  assert.equal(await poll(), null);
  assert.deepEqual(session().handoffInbox, []);
});

test('私密模式双态势板与解密上下文：403门阀、独立版本/历史、私密轮清理普通板、SSE隔离与Compact/History防泄密', async t => {
  const { api, world, vault } = await agentFixture(t);
  world.mcpSecrets.get(world.mcpKey).keyTier = 'internal';
  // 旧 assistant_board.json 只迁往 normal，不迁往 secret
  vault.seed('assistant_board.json', { content: 'legacy-public-with-accidental-token' });

  const normalStream = await openSseStream(world.bffOrigin, world.sessionToken);
  const secretStream = await openSseStream(world.bffOrigin, world.sessionToken, '?includeSecret=1');
  t.after(() => Promise.all([normalStream.close(), secretStream.close()]));

  // 1. 普通模式 GET state / init SSE 绝不下发 secretBoard
  const normalInit = await normalStream.waitForEvent(e => e.event === 'init');
  const secretInit = await secretStream.waitForEvent(e => e.event === 'init');
  assert.equal('secretBoard' in normalInit.data, false);
  assert.equal(normalInit.data.board.content, 'legacy-public-with-accidental-token');
  assert.equal(secretInit.data.secretBoard.version, 0);
  assert.equal(secretInit.data.secretBoard.content, '');

  const normalState0 = await api('state');
  assert.equal('secretBoard' in normalState0, false);
  const secretState0 = await api('state?includeSecret=1');
  assert.equal(secretState0.secretBoard.content, '');
  assert.equal(secretState0.secretBoard.version, 0);

  // 2. 硬门阀：未带 includeSecret=1 读写/恢复 scope=secret 全部 403 forbidden-secret-board
  const unauthGet = await api('board?scope=secret', undefined, 403);
  assert.equal(unauthGet.code, 'forbidden-secret-board');
  const unauthHist = await api('board/history?scope=secret', undefined, 403);
  assert.equal(unauthHist.code, 'forbidden-secret-board');
  const unauthPut = await api('board?scope=secret', { content: 'hack', ifVersion: 0 }, 403, 'PUT');
  assert.equal(unauthPut.code, 'forbidden-secret-board');
  const unauthPutBody = await api('board', { scope: 'secret', content: 'hack', ifVersion: 0 }, 403, 'PUT');
  assert.equal(unauthPutBody.code, 'forbidden-secret-board');
  const unauthRestore = await api('board/restore', { scope: 'secret', version: 1 }, 403, 'POST');
  assert.equal(unauthRestore.code, 'forbidden-secret-board');

  // 3. 带 includeSecret=1 读写私密态势板，仅私密 SSE 收到 secret_board_updated
  const savedSecret = await api(
    'board?scope=secret&includeSecret=1',
    { content: 'private-memo-v1', summary: '初始化私密板', ifVersion: 0 },
    200,
    'PUT',
  );
  assert.equal(savedSecret.scope, 'secret');
  assert.equal(savedSecret.board.version, 1);
  assert.equal(savedSecret.board.content, 'private-memo-v1');
  const secEvt = await secretStream.waitForEvent(e => e.event === 'secret_board_updated');
  assert.equal(secEvt.data.board.content, 'private-memo-v1');
  // 等一小段时间确保普通 SSE 没有收到 secret_board_updated
  await new Promise(r => setTimeout(r, 80));
  assert.equal(normalStream.events.some(e => e.event === 'secret_board_updated'), false);
  assert.doesNotMatch(JSON.stringify(normalStream.events), /private-memo-v1/);

  // 4. 构造一段包含历史私密消息 + fileSummaries 的会话（同时带一条已压缩旧私密消息）
  const file = vault.seedFile({ group: 'temp', fileName: 'lab.pdf', mimeType: 'application/pdf', content: 'pdf-bytes' });
  vault.seed(assistantSessionKey(), {
    compactCursor: 2,
    compactSummary: 'early-public-summary',
    lastSeenBoardVersion: 1,
    lastSeenSecretBoardVersion: 0,
    cliSessions: { 'opencode:deepseek/deepseek-flash': { sessionId: 'ses_warm', lastActiveAt: new Date().toISOString(), turnCount: 2, lastSeenMessageId: 'old_a' } },
    messages: [
      { id: 'old_u', runId: 'r_old', role: 'user', content: 'compacted-secret-q', secret: true, redactedContent: '[保密提问：咨询医疗建议]' },
      { id: 'old_a', runId: 'r_old', role: 'assistant', content: 'compacted-secret-a', secret: true, redactedContent: '[保密回复：提供健康参考]', status: 'done' },
      { id: 'hist_u', runId: 'r_hist', role: 'user', content: 'previous-secret-question', secret: true,
        attachments: [{ fileId: file.id, fileName: 'lab.pdf', mimeType: 'application/pdf', size: file.size, group: 'temp' }] },
      { id: 'hist_a', runId: 'r_hist', role: 'assistant', content: 'previous-secret-answer', secret: true, status: 'done',
        fileSummaries: [{ fileId: file.id, summary: 'previous-secret-file-summary' }] },
    ],
  });

  // 5. 普通轮与 visuhive_assistant_history 绝不泄露私密历史原文或 secretBoard
  const pubTurn = await api('messages', { content: 'normal-question' }, 201);
  const { job: pubJob } = await api('runner/poll', { timeoutMs: 0 });
  assert.equal(pubJob.secret, false);
  assert.equal('secretBoard' in pubJob, false);
  assert.equal('secretBoardExternalChanges' in pubJob, false);
  assert.doesNotMatch(JSON.stringify(pubJob), /previous-secret-question|previous-secret-answer|previous-secret-file-summary|private-memo-v1|compacted-secret/);
  // 普通轮试图写 secretBoardUpdate 必须被严格忽略
  await api('runner/complete', { runId: pubJob.runId, status: 'done', content: 'normal-answer', secretBoardUpdate: 'evil-overwrite' });
  assert.equal((await api('board?scope=secret&includeSecret=1')).board.content, 'private-memo-v1');
  assert.equal((await api('history', { query: 'previous-secret', includeSecret: true })).total, 0);
  assert.equal((await api('history', { query: 'private-memo', includeSecret: true })).total, 0);

  // 6. 私密轮 Runner 接单：收到未压缩窗口内的全部私密原文 + fileSummaries + secretBoard + secretBoardExternalChanges + board
  const secTurn = await api('messages', { secret: true, content: 'follow-up-secret' }, 201);
  const { job: secJob } = await api('runner/poll', { timeoutMs: 0 });
  assert.equal(secJob.secret, true);
  assert.equal(secJob.forceNewSession, true);
  assert.deepEqual(secJob.session.cliSessions, {});
  assert.equal(secJob.secretBoard.content, 'private-memo-v1');
  assert.equal(secJob.secretBoardExternalChanges.fromVersion, 0);
  assert.equal(secJob.secretBoardExternalChanges.toVersion, 1);
  assert.equal(secJob.board.content, 'legacy-public-with-accidental-token');
  const secJobMsgs = secJob.session.messages;
  assert.equal(secJobMsgs.find(m => m.id === 'old_u').content, '[保密提问：咨询医疗建议]');
  assert.equal(secJobMsgs.find(m => m.id === 'hist_u').content, 'previous-secret-question');
  assert.equal(secJobMsgs.find(m => m.id === 'hist_a').content, 'previous-secret-answer');
  assert.equal(secJobMsgs.find(m => m.id === 'hist_a').fileSummaries[0].summary, 'previous-secret-file-summary');

  // 7. 安全门阀：external MCP Key 与缺失/错误 runGrant 均不得完结私密轮或篡改双板
  const extKey = 'mcpk_external_attacker_key_0001';
  world.mcpSecrets.set(extKey, {
    ...world.mcpSecrets.get(world.mcpKey),
    keyId: 'key_ext_attacker',
    keyName: 'external-test',
    keyTier: 'external',
  });
  const extCompleteRes = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/complete', {
    method: 'POST',
    headers: { ...runnerHeaders(extKey), 'content-type': 'application/json' },
    body: JSON.stringify({
      runId: secJob.runId,
      runGrant: secJob.runGrant,
      status: 'done',
      content: 'tampered',
      secretBoardUpdate: 'tampered-secret',
      boardUpdate: 'tampered-public',
    }),
  });
  assert.equal(extCompleteRes.status, 403);
  assert.equal(extCompleteRes.json.code, 'forbidden-tier');
  assert.equal((await api('board?scope=secret&includeSecret=1')).board.content, 'private-memo-v1');
  assert.equal((await api('board')).board.content, 'legacy-public-with-accidental-token');

  // 缺失 runGrant 同样必须被拒绝
  const missingGrantRes = await api('runner/complete', {
    runId: secJob.runId,
    status: 'done',
    content: 'no-grant',
    secretBoardUpdate: 'no-grant-secret',
    boardUpdate: 'no-grant-public',
  }, 403);
  assert.equal(missingGrantRes.code, 'forbidden-run-grant');
  assert.equal((await api('board?scope=secret&includeSecret=1')).board.content, 'private-memo-v1');
  assert.equal((await api('board')).board.content, 'legacy-public-with-accidental-token');

  // 错误 runGrant 必须返回 200 忽略（原有 fencing）且不得篡改双板
  await api('runner/complete', {
    runId: secJob.runId,
    runGrant: 'grant_wrong',
    status: 'done',
    content: 'wrong-grant',
    secretBoardUpdate: 'wrong-grant-secret',
    boardUpdate: 'wrong-grant-public',
  });
  assert.equal((await api('board?scope=secret&includeSecret=1')).board.content, 'private-memo-v1');
  assert.equal((await api('board')).board.content, 'legacy-public-with-accidental-token');

  // 7b. 私密轮同时更新 secretBoard 与清理普通 board（普通 board history 的 sourceRef 不泄露私密 runId/messageId）
  await api('runner/complete', {
    runId: secJob.runId,
    runGrant: secJob.runGrant,
    status: 'done',
    content: 'cleaned-and-saved',
    secretBoardUpdate: 'private-memo-v2',
    secretBoardSummary: '更新私密备忘',
    boardUpdate: 'clean-public-board',
    boardSummary: '清理无关旧内容',
    cliSessionUpdate: { route: secJob.route, sessionId: 'must-not-persist' },
  });
  const secCompleteEvt = await secretStream.waitForEvent(e => e.event === 'complete' && e.data.runId === secJob.runId);
  assert.equal(secCompleteEvt.data.secretBoard?.content, 'private-memo-v2');
  assert.equal(secCompleteEvt.data.board?.content, 'clean-public-board');
  const normCompleteEvt = await normalStream.waitForEvent(e => e.event === 'complete' && e.data.runId === secJob.runId);
  assert.equal('secretBoard' in normCompleteEvt.data, false);
  assert.equal(normCompleteEvt.data.board?.content, 'clean-public-board');
  assert.doesNotMatch(JSON.stringify(normalStream.events), /private-memo-v2|cleaned-and-saved/);

  // 验证普通板历史不含私密 runId/messageId
  const normalHistory = await api('board/history');
  const lastCommit = normalHistory.ledger.commits.at(-1);
  assert.equal(lastCommit.summary, '清理无关旧内容');
  assert.equal(lastCommit.writer.kind, 'assistant');
  assert.equal(lastCommit.sourceRef, undefined);
  assert.doesNotMatch(JSON.stringify(normalHistory), new RegExp(secJob.runId));

  // 验证私密板历史独立且支持版本恢复（带 includeSecret=1）
  const secretHistory = await api('board/history?scope=secret&includeSecret=1');
  assert.equal(secretHistory.version, 2);
  assert.equal(secretHistory.ledger.commits.length, 2);
  const restored = await api('board/restore', { scope: 'secret', includeSecret: true, version: 1, ifVersion: 2 }, 200, 'POST');
  assert.equal(restored.board.version, 3);
  assert.equal(restored.board.content, 'private-memo-v1');

  // 8. 验证 session 版本号推进且 cliSessions 仍为空
  const persisted = vault.readDecrypted(assistantSessionKey());
  assert.equal(persisted.lastSeenSecretBoardVersion, 2);
  assert.equal(persisted.lastSeenBoardVersion, 2);
  assert.deepEqual(persisted.cliSessions, {});

  // 9. 验证后台 Compact 仍严格脱敏且不带 secretBoard（先消化待脱敏任务，再领取 compact）
  const { job: desensJob } = await api('runner/poll', { timeoutMs: 0 });
  assert.equal(desensJob.kind, 'desensitize');
  await api('runner/complete', {
    runId: desensJob.runId, kind: 'desensitize', targetRunId: secJob.runId, status: 'done',
    desensitizeUpdate: { items: desensJob.targetIds.map(id => ({ id, redactedContent: '其他私人话题' })) },
  });
  await api('compact', {});
  const { job: compactJob } = await api('runner/poll', { timeoutMs: 0 });
  assert.equal(compactJob.kind, 'compact');
  assert.equal('secretBoard' in compactJob, false);
  assert.doesNotMatch(JSON.stringify(compactJob), /previous-secret-question|private-memo|cleaned-and-saved|follow-up-secret/);
  await api('runner/complete', { runId: compactJob.runId, kind: 'compact', status: 'canceled' });
  void pubTurn; void secTurn;
});

test('私密历史回查 /runner/history：四重门阀、已压缩早期私密原文检索、跨助手隔离与完结失效', async t => {
  const { api, world, vault } = await agentFixture(t);
  world.mcpSecrets.get(world.mcpKey).keyTier = 'internal';
  const extKey = 'mcpk_ext_privhist_0001';
  world.mcpSecrets.set(extKey, {
    ...world.mcpSecrets.get(world.mcpKey),
    keyId: 'key_ext_privhist',
    keyName: 'ext-privhist',
    keyTier: 'external',
  });

  const file = vault.seedFile({ group: 'temp', fileName: 'secret-checkup.pdf', mimeType: 'application/pdf', content: 'pdf' });
  vault.seed(assistantSessionKey(), {
    compactCursor: 2,
    compactSummary: 'only-public-summary',
    messages: [
      { id: 'c_u', runId: 'r_c', role: 'user', createdAt: '2026-12-20T01:00:00Z',
        content: '被压缩的机密提问关键词XYZ', secret: true, redactedContent: '[保密提问：咨询医疗健康问题]',
        attachments: [{ fileId: file.id, fileName: 'secret-checkup.pdf', mimeType: 'application/pdf', size: file.size, group: 'temp' }] },
      { id: 'c_a', runId: 'r_c', role: 'assistant', createdAt: '2026-12-20T01:00:05Z',
        content: '被压缩的机密回复内容', secret: true, redactedContent: '[保密回复：提供健康参考]', status: 'done',
        fileSummaries: [{ fileId: file.id, summary: '机密附件摘要指标99' }] },
      { id: 'p_u', runId: 'r_p', role: 'user', createdAt: '2026-12-21T01:00:00Z', content: '普通消息' },
    ],
  });
  vault.seed('assistant_session_win-pc.json', {
    messages: [
      { id: 'w_u', runId: 'r_w', role: 'user', createdAt: '2026-12-21T02:00:00Z',
        content: '兄弟助手机密内容', secret: true, redactedContent: '[保密提问]' },
    ],
  });

  // 启动并接单一个普通轮
  await api('messages', { content: 'normal-turn' }, 201);
  const { job: pubJob } = await api('runner/poll', { timeoutMs: 0 });
  assert.equal(pubJob.secret, false);
  // 普通轮调用 /runner/history -> 403 forbidden-run-grant
  const pubDeny = await api('runner/history', {
    runId: pubJob.runId, runGrant: pubJob.runGrant, query: 'XYZ',
  }, 403);
  assert.equal(pubDeny.code, 'forbidden-run-grant');

  // 后台 worker 轮调用 /runner/history -> 403 forbidden-run-grant
  const { bgId } = await api('bg_spawn', { instruction: 'worker-task' });
  const { job: workerJob } = await api('runner/poll', { timeoutMs: 0 });
  assert.equal(workerJob.bgId, bgId);
  const workerDeny = await api('runner/history', {
    runId: workerJob.runId, runGrant: workerJob.runGrant, query: 'XYZ',
  }, 403);
  assert.equal(workerDeny.code, 'forbidden-run-grant');
  await api('bg_cancel', { bgId });
  await api('runner/complete', { runId: pubJob.runId, runGrant: pubJob.runGrant, status: 'done', content: 'ok' });

  // 启动并接单一个私密轮
  await api('messages', { secret: true, content: 'private-turn' }, 201);
  const { job: secJob } = await api('runner/poll', { timeoutMs: 0 });
  assert.equal(secJob.secret, true);

  // Gate 1: external key -> 403 forbidden-tier
  const extRes = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/runner/history', {
    method: 'POST',
    headers: { ...runnerHeaders(extKey), 'content-type': 'application/json' },
    body: JSON.stringify({ runId: secJob.runId, runGrant: secJob.runGrant, query: 'XYZ' }),
  });
  assert.equal(extRes.status, 403);
  assert.equal(extRes.json.code, 'forbidden-tier');

  // Gate 2: missing/wrong runGrant -> 403 forbidden-run-grant
  assert.equal((await api('runner/history', { runId: secJob.runId, query: 'XYZ' }, 403)).code, 'forbidden-run-grant');
  assert.equal((await api('runner/history', { runId: secJob.runId, runGrant: 'bad', query: 'XYZ' }, 403)).code, 'forbidden-run-grant');

  // Gate 3: 跨助手隔离（targetAgentId 或 spoofing agentId）
  const crossRes = await api('runner/history', {
    agentId: 'cloud-main', targetAgentId: 'win-pc',
    runId: secJob.runId, runGrant: secJob.runGrant, query: '兄弟助手机密内容',
  }, 403);
  assert.equal(crossRes.code, 'forbidden-cross-agent');
  const spoofRes = await api('runner/history', {
    agentId: 'win-pc',
    runId: secJob.runId, runGrant: secJob.runGrant, query: '兄弟助手机密内容',
  }, 403);
  assert.equal(spoofRes.code, 'forbidden-run-grant');

  // 正常命中 compactCursor 之前的私密原文与 fileSummaries
  const hitText = await api('runner/history', {
    runId: secJob.runId, runGrant: secJob.runGrant, query: '关键词XYZ',
  });
  assert.equal(hitText.ok, true);
  assert.equal(hitText.decrypted, true);
  assert.equal(hitText.compactCursor, 2);
  assert.equal(hitText.total, 1);
  assert.equal(hitText.messages[0].id, 'c_u');
  assert.match(hitText.messages[0].content, /被压缩的机密提问关键词XYZ/);
  assert.equal(hitText.messages[0].attachments[0].fileName, 'secret-checkup.pdf');

  const hitSummary = await api('runner/history', {
    runId: secJob.runId, runGrant: secJob.runGrant, query: '指标99',
  });
  assert.equal(hitSummary.total, 1);
  assert.equal(hitSummary.messages[0].id, 'c_a');
  assert.equal(hitSummary.messages[0].fileSummaries[0].summary, '机密附件摘要指标99');

  // 非法游标 -> 400 bad-query
  const badQuery = await api('runner/history', {
    runId: secJob.runId, runGrant: secJob.runGrant, before: 'not-a-date',
  }, 400);
  assert.equal(badQuery.code, 'bad-query');

  // 普通 /history 端点即使带 includeSecret: true 仍 0 命中
  assert.equal((await api('history', { query: '关键词XYZ', includeSecret: true })).total, 0);

  // 私密轮完结后重放旧 runGrant -> 403 forbidden-run-grant
  await api('runner/complete', { runId: secJob.runId, runGrant: secJob.runGrant, status: 'done', content: 'done-priv' });
  const replay = await api('runner/history', {
    runId: secJob.runId, runGrant: secJob.runGrant, query: 'XYZ',
  }, 403);
  assert.equal(replay.code, 'forbidden-run-grant');
});

test('单轮锁：接单、附件授权、流式预览与完结均不授予已有私密上下文', async t => {
  const { api, world, vault } = await agentFixture(t);
  world.mcpSecrets.get(world.mcpKey).keyTier = 'internal';
  vault.seed(assistantSessionKey(), {
    cliSessions: { [DEFAULT_ASSISTANT_ROUTE]: { route: DEFAULT_ASSISTANT_ROUTE, sessionId: 'OLD-cli' } },
    messages: [
      { id: 'prev', role: 'user', runId: 'before', content: 'public-question' },
      { id: 'old', role: 'assistant', runId: 'before', content: 'OLD-private', secret: true, status: 'done' },
    ],
  });
  await api('board?scope=secret&includeSecret=1', { content: 'OLD-board', ifVersion: 0 });
  const file = vault.seedFile({ group: 'temp', fileName: 'NEW.png', mimeType: 'image/png', content: 'image' });
  const post = { oneShot: true, secret: true, content: 'NEW-input', attachments: [{ fileId: file.id }] };
  await api('messages', { ...post, secret: false }, 400);
  await api('messages?includeSecret=1', post, 400);
  const { runId, preview, userMessage, assistantMessage } = await api('messages', post, 201);
  const { token } = preview;
  assert.ok(token && preview.remainingMs > 0 && preview.remainingMs <= 300_000);
  const hidden = data => {
    const text = JSON.stringify(data);
    assert.doesNotMatch(text, /OLD-|NEW-/);
    assert.equal(text.includes(token), false);
  };
  hidden([userMessage, assistantMessage]);
  await api('messages', { content: 'no batching' }, 409);
  const { job } = await api('runner/poll', { timeoutMs: 0 });
  assert.equal(job.runId, runId);
  assert.equal(job.secret, true);
  assert.equal(job.forceNewSession, true);
  assert.deepEqual(job.session.cliSessions, {});
  assert.equal(job.userMessage.content, post.content);
  assert.equal(job.userMessage.attachments[0].fileId, file.id);
  assert.ok(job.session.messages.some(m => m.content === 'public-question'));
  assert.doesNotMatch(JSON.stringify(job), /OLD-|secretBoard/);
  assert.equal(JSON.stringify(job).includes(token), false);
  const auth = { runId, runGrant: job.runGrant };
  await api('runner/history', { ...auth, query: 'OLD' }, 403);
  const chunk = () => fetch(`${world.bffOrigin}/api/ai-desk/mcp-blobs/files/${file.id}/chunk/0`, {
    headers: { ...runnerHeaders(world.mcpKey), 'x-assistant-attachment': job.attachmentGrant },
  });
  assert.equal(await (await chunk()).text(), 'image');
  await api('runner/event', { ...auth, type: 'delta', text: 'NEW-delta' });
  await api('runner/event', { ...auth, type: 'tool', detail: 'NEW-tool' });
  hidden(await api('state'));
  hidden(await api('messages'));
  await api('preview', { token: 'forged' }, 403);
  // A different login to the same account and vault cannot reuse this receipt.
  const other = makeSessionToken('other');
  const hash = value => createHash('sha256').update(value).digest('hex');
  world.sessions.set(hash(other), world.sessions.get(hash(world.sessionToken)));
  const boot = await apiJson(world.bffOrigin, '/api/ai-desk/bootstrap', { headers: { cookie: `vh_session=${other}` } });
  assert.equal(boot.status, 200);
  const cross = await apiJson(world.bffOrigin, '/api/ai-desk/assistant/preview', {
    method: 'POST', headers: browserWriteHeaders(world.bffOrigin, other, boot.json.csrfToken), body: JSON.stringify({ token }),
  });
  assert.equal(cross.status, 403);
  assert.equal(cross.json.code, 'preview-ended');
  await api('preview', { token, agentId: 'win-pc' }, 403);
  const part = await api('preview', { token });
  assert.equal(part.content, 'NEW-delta');
  assert.equal(part.id, assistantMessage.id);
  assert.doesNotMatch(JSON.stringify(part), /OLD-|NEW-tool|NEW-input/);
  await api('runner/complete', {
    ...auth, status: 'done', content: 'NEW-reply', boardUpdate: 'NEW-board', secretBoardUpdate: 'NEW-board',
    cliSessionUpdate: { route: job.route, sessionId: 'NEW-cli' },
  });
  assert.equal((await chunk()).status, 404);
  assert.equal((await api('preview', { token })).content, 'NEW-reply');
  hidden(await api('state'));
  assert.deepEqual(vault.readDecrypted(assistantSessionKey()).cliSessions, {});
  const full = await api('state?includeSecret=1');
  assert.match(JSON.stringify(full), /OLD-board/);
  assert.doesNotMatch(JSON.stringify(full), /NEW-board/);
  await api('messages/secret', { messageIds: ['old'], secret: false, previewToken: token }, 403);
  await api('preview', { token, hide: true });
  await api('preview', { token }, 403);
  await api('messages/secret', { runId, secret: false, previewToken: token }, 403);
  assert.match(JSON.stringify(full), /NEW-reply/);
});

test('单轮预览：凭证从发送时计时且不续期，普通模式无权揭示另一条消息', async t => {
  let clock = Date.now();
  const { api } = await agentFixture(t, { now: () => clock });
  const { preview, runId } = await api('messages', { oneShot: true, secret: true, content: 'expiring' }, 201);
  clock += 299_999;
  assert.equal((await api('preview', { token: preview.token })).remainingMs, 1);
  clock++;
  await api('preview', { token: preview.token }, 403);
  await api('messages/secret', { runId, secret: false, previewToken: preview.token }, 403);
});

test('Runner 路由快照：移除项与不可用项不可新选，历史和回退的实际来源不随下次上报改变', async t => {
  const { api, vault } = await agentFixture(t);
  const hidden = [
    LEGACY_ASSISTANT_ROUTES.find(r => r.id === 'opencode:deepseek/deepseek-v4-pro'),
    { id: 'codex:gpt-6.2-astra', cli: 'codex', label: 'GPT-6.2 Astra' },
    { id: 'agy:gemini-hydrogen-high', cli: 'agy', label: 'Hydrogen' },
    { id: 'codex:restricted', cli: 'codex', label: 'Restricted', available: false },
  ];
  vault.seed(assistantSessionKey(), { selectedRoute: hidden[0].id, messages: [
    { id: 'legacy', role: 'assistant', runId: 'before', content: 'legacy', route: hidden[0].id },
    { id: 'unknown', role: 'assistant', runId: 'past', content: 'unknown' },
    { id: 'label', role: 'assistant', runId: 'other', content: 'label', routeLabel: 'Early CLI' },
  ] });
  const custom = { id: 'alternate', cli: 'codex', label: 'Alternate', model: 'alt', effort: 'low' };
  const poll = routes => api('runner/poll', { timeoutMs: 0, runnerInfo: { routes } });
  const routes = [...hidden, custom, DEFAULT_ASSISTANT_ROUTES[0]];
  await poll(routes);
  for (const { id: route } of hidden) {
    await api('route', { route }, 400);
    await api('messages', { route, content: 'not allowed' }, 400);
  }
  const { runId } = await api('messages', { content: 'fallback' }, 201);
  const { job } = await poll(routes);
  assert.equal(job.route, DEFAULT_ASSISTANT_ROUTE);
  await api('runner/event', { runId, type: 'delta', text: 'ok', routeUsed: custom.id, routeLabel: custom.label });
  await poll([{ ...custom, effort: 'high', label: 'Later' }]);
  await api('runner/complete', { runId, status: 'done', content: 'ok' });
  const { messages } = await api('messages');
  assert.equal(messages[0].route, hidden[0].id);
  assert.equal(messages[1].routeUnknown, true);
  assert.equal(messages[2].routeLabelOnly, true);
  assert.deepEqual(messages.at(-1).routeSource, { cli: 'codex', model: 'alt', effort: 'low' });
  assert.equal(messages.at(-1).routeLabel, custom.label);
  await poll([]);
  assert.deepEqual((await api('state')).routes, []);
  await api('messages', { content: 'no default' }, 409);
});

test('路由 ID 是唯一选择入口；兼容旧计划与旧偏好但不伪造历史强度或混用 session', async t => {
  const { api, vault } = await agentFixture(t);
  const old = 'claude:opus';
  const opus = { id: `${old}#high`, cli: 'claude', model: 'opus', label: 'Opus · high', effort: 'high' };
  vault.seed(assistantSessionKey(), { selectedRoute: old, messages: [
    { id: 'legacy', role: 'assistant', runId: 'before', content: 'legacy', route: old },
  ], cliSessions: { [old]: { sessionId: 'previous' } } });
  const poll = routes => api('runner/poll', { timeoutMs: 0, runnerInfo: { routes } });
  await poll(LEGACY_ASSISTANT_ROUTES);
  const { schedule } = await api('schedules', { prompt: 'test', title: 'old', route: old, triggerType: 'once',
    tz: 'UTC', at: '2020-01-01 00:00' }, 201);
  const routes = [...DEFAULT_ASSISTANT_ROUTES, opus];
  await poll(routes);
  for (const extra of [{ effort: 'max' }, { model: 'whatever' }, { args: ['--model'] }, { baseURL: 'https://example.invalid' }]) {
    await api('route', { route: opus.id, ...extra }, 400);
    await api('messages', { content: 'hello', route: opus.id, ...extra }, 400);
  }
  await api('messages', { route: `${old}#fake`, content: 'bad' }, 400);
  const { job } = await api('runner/schedule/trigger', { scheduleId: schedule.id });
  assert.equal(job.route, opus.id);
  assert.equal(job.session.cliSessions[opus.id], undefined);
  await api('runner/complete', { runId: job.runId, status: 'done', routeUsed: opus.id, content: 'ok',
    cliSessionUpdate: { route: old, sessionId: 'wrong-route' } });
  const { session } = await api('state');
  assert.equal(session.messages[0].routeSource, undefined);
  assert.equal(session.cliSessions[old].sessionId, 'previous');
  assert.deepEqual(session.messages.at(-1).routeSource, { cli: 'claude', model: 'opus', effort: 'high' });
  await api('messages', { content: 'follow' }, 201);
  const follow = (await poll(routes)).job;
  assert.equal(follow.route, opus.id);
  await api('runner/complete', { runId: follow.runId, status: 'error', error: 'not started' });
  assert.equal((await api('state')).session.messages.at(-1).routeUnknown, true);
});

test('Wave 2 P7: assistant_agents.json BFF 管理（CRUD/上限/CSRF/在线态）、sysctx 历史回滚、Board Diff 与 poll 隔离下发', async (t) => {
  const { api, world, vault } = await agentFixture(t);
  const { bffOrigin: origin, sessionToken } = world;

  // 1. GET /agents 自动确保 cloud-main 存在，返回在线态摘要
  const initialAgents = await api('agents');
  assert.equal(initialAgents.defaultAgentId, 'cloud-main');
  assert.equal(initialAgents.agents.length, 1);
  assert.equal(initialAgents.agents[0].agentId, 'cloud-main');
  assert.equal(initialAgents.agents[0].online, false);

  // 写接口强校验 CSRF
  const noCsrf = await apiJson(origin, '/api/ai-desk/assistant/agents', {
    method: 'POST',
    headers: { cookie: `vh_session=${sessionToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: '无CSRF' }),
  });
  assert.equal(noCsrf.status, 403);

  // 2. POST /agents 创建云端助手 cloud-research 与桌面助手 win-desktop
  const createdCloud = await api('agents', {
    agentId: 'cloud-research',
    title: '科研助手',
    hostKind: 'cloud',
  }, 201);
  assert.equal(createdCloud.agent.agentId, 'cloud-research');
  assert.equal(createdCloud.agent.hostKind, 'cloud');
  assert.equal(createdCloud.agents.length, 2);

  const createdWin = await api('agents', {
    agentId: 'win-desktop',
    title: 'Windows 桌面助手',
    hostKind: 'windows',
    deviceSlug: 'studio-pc',
  }, 201);
  assert.equal(createdWin.agent.hostKind, 'windows');
  assert.equal(createdWin.agent.deviceSlug, 'studio-pc');

  // 重复 agentId 报 409
  const dup = await api('agents', { agentId: 'cloud-research', title: '重复' }, 409);
  assert.equal(dup.code, 'agent-exists');

  // PATCH /agents/:agentId 重命名并校验 cloud-main 禁止改非 cloud
  const patched = await api('agents/cloud-research', { title: '论文写作助手' }, 200, 'PATCH');
  assert.equal(patched.agent.title, '论文写作助手');
  const badMain = await api('agents/cloud-main', { hostKind: 'windows' }, 400, 'PATCH');
  assert.equal(badMain.code, 'bad-host-kind');

  // 3. SystemContext 独立读写、8000 字上限、CAS 409、历史 Diff、预览与一键回滚
  const stream2 = await openSseStream(origin, sessionToken, '?agentId=cloud-research');
  t.after(() => stream2.close());
  const init2 = await stream2.waitForEvent((e) => e.event === 'init');
  assert.equal(init2.data.agentId, 'cloud-research');
  assert.equal(init2.data.sysctx.version, 0);

  await api('sysctx?agentId=cloud-main', {
    content: 'MAIN_ONLY_PRIVATE_SYSCTX',
    ifVersion: 0,
    summary: '设置主助手私有设定',
  }, 200, 'PUT');

  const tooLong = await api('sysctx?agentId=cloud-research', {
    content: 'x'.repeat(MAX_ASSISTANT_SYSCTX_CHARS + 1),
    ifVersion: 0,
  }, 400, 'PUT');
  assert.equal(tooLong.code, 'sysctx-too-large');

  const sc1 = await api('sysctx?agentId=cloud-research', {
    content: '第一行：使用学术中文\n第二行：严禁编造文献',
    ifVersion: 0,
    summary: '初始化科研设定',
  }, 200, 'PUT');
  assert.equal(sc1.sysctx.version, 1);
  const sseSc1 = await stream2.waitForEvent((e) => e.event === 'sysctx_updated' && e.data.sysctx.version === 1);
  assert.match(sseSc1.data.sysctx.content, /学术中文/);

  // CAS 409 拦截
  const scConflict = await api('sysctx?agentId=cloud-research', {
    content: '冲突写入',
    ifVersion: 0,
  }, 409, 'PUT');
  assert.equal(scConflict.code, 'board-conflict');

  const sc2 = await api('sysctx?agentId=cloud-research', {
    content: '第一行：使用学术英文\n第二行：严禁编造文献\n第三行：附带 BibTeX',
    ifVersion: 1,
    summary: '改为英文并要求 BibTeX',
  }, 200, 'PUT');
  assert.equal(sc2.sysctx.version, 2);

  // history / versions/:v / diff / restore 与 HistoryDrawer 协议完全一致
  const scHist = await api('sysctx/history?agentId=cloud-research');
  assert.equal(scHist.total, 2);
  assert.equal(scHist.versions[0].version, 2);
  assert.equal(scHist.versions[0].summary, '改为英文并要求 BibTeX');
  assert.equal(scHist.versions[0].who, 'AI Desk Web');
  const scVer1 = await api('sysctx/versions/1?agentId=cloud-research');
  assert.equal(scVer1.payload.text, '第一行：使用学术中文\n第二行：严禁编造文献');
  const scDiff = await api('sysctx/diff?agentId=cloud-research&from=1&to=2');
  assert.equal(scDiff.diff.kind, 'doc');
  assert.equal(scDiff.diff.identical, false);
  assert.match(scDiff.diff.unified, /-第一行：使用学术中文/);
  assert.match(scDiff.diff.unified, /\+第三行：附带 BibTeX/);

  const scRestored = await api('sysctx/restore?agentId=cloud-research', {
    version: 1,
    ifVersion: 2,
  }, 200, 'POST');
  assert.equal(scRestored.restoredFrom, 1);
  assert.equal(scRestored.sysctx.version, 3);
  assert.equal(scRestored.sysctx.content, '第一行：使用学术中文\n第二行：严禁编造文献');
  assert.equal(vault.readDecrypted(assistantSysctxKey('cloud-research')).text, '第一行：使用学术中文\n第二行：严禁编造文献');

  // 4. Board /versions/:v & /diff 与 SecretBoard 403 门阀，及 restore 触发下一轮 <shareboard_external_changes>
  await api('board?agentId=cloud-research', { content: '共享板 v1', ifVersion: 0, summary: '初版' }, 200, 'PUT');
  await api('board?agentId=cloud-research', { content: '共享板 v2\n新增目标', ifVersion: 1, summary: '加目标' }, 200, 'PUT');
  const bHist = await api('board/history?agentId=cloud-research');
  assert.equal(bHist.versions.length, 2);
  const bVer1 = await api('board/versions/1?agentId=cloud-research');
  assert.equal(bVer1.payload.text, '共享板 v1');
  const bDiff = await api('board/diff?agentId=cloud-research&from=1');
  assert.equal(bDiff.diff.stats.added, 2);

  // 私密板版本与 Diff 严守 403 门阀
  await api('board?agentId=cloud-research&scope=secret&includeSecret=1', {
    content: '私密板 v1', ifVersion: 0, scope: 'secret', includeSecret: true,
  }, 200, 'PUT');
  await api('board/versions/1?agentId=cloud-research&scope=secret', undefined, 403);
  await api('board/diff?agentId=cloud-research&scope=secret&from=1', undefined, 403);
  const sbVer1 = await api('board/versions/1?agentId=cloud-research&scope=secret&includeSecret=1');
  assert.equal(sbVer1.payload.text, '私密板 v1');

  // 5. Runner poll 隔离下发本助手专属 sysctx + sysctxExternalChanges（绝不泄露 cloud-main 的 sysctx！）
  await api('messages?agentId=cloud-research', { content: '你好科研助手' }, 201);
  const poll1 = await api('runner/poll', { agentId: 'cloud-research', timeoutMs: 0 });
  assert.equal(poll1.job.agentId, 'cloud-research');
  assert.equal(poll1.job.sysctx.text, '第一行：使用学术中文\n第二行：严禁编造文献');
  assert.equal(poll1.job.sysctx.version, 3);
  assert.equal(poll1.job.sysctxExternalChanges.toVersion, 3);
  assert.doesNotMatch(JSON.stringify(poll1.job), /MAIN_ONLY_PRIVATE_SYSCTX/);

  // GET /agents 此时反映 cloud-research 在线且活跃运行中
  const agentsLive = await api('agents');
  const liveResearch = agentsLive.agents.find((a) => a.agentId === 'cloud-research');
  assert.equal(liveResearch.online, true);
  assert.equal(liveResearch.hasForegroundRun, true);

  // 完结推进 lastSeenBoardVersion & lastSeenSysctxVersion
  await api('runner/complete', {
    agentId: 'cloud-research',
    runId: poll1.job.runId,
    runGrant: poll1.job.runGrant,
    status: 'done',
    content: '收到！',
  });

  // 回滚 ShareBoard v1 -> 生成 v3 commit -> 下一轮 poll 必须携带 boardExternalChanges 而无 sysctxExternalChanges
  const bRestored = await api('board/restore?agentId=cloud-research', { version: 1, ifVersion: 2 }, 200, 'POST');
  assert.equal(bRestored.board.version, 3);
  await api('messages?agentId=cloud-research', { content: '第二轮检查变更' }, 201);
  const poll2 = await api('runner/poll', { agentId: 'cloud-research', timeoutMs: 0 });
  assert.equal(poll2.job.boardExternalChanges.fromVersion, 2);
  assert.equal(poll2.job.boardExternalChanges.toVersion, 3);
  assert.equal(poll2.job.boardExternalChanges.latestText, '共享板 v1');
  assert.equal(poll2.job.sysctxExternalChanges, undefined);
  await api('runner/complete', {
    agentId: 'cloud-research',
    runId: poll2.job.runId,
    runGrant: poll2.job.runGrant,
    status: 'done',
    content: '已感知回滚',
  });

  // 6. 单账号注册上限保护（<= MAX_ASSISTANT_AGENTS = 16）
  for (let i = 3; i < MAX_ASSISTANT_AGENTS; i++) {
    await api('agents', { agentId: `cloud-extra-${i}`, title: `助手 ${i}` }, 201);
  }
  const overLimit = await api('agents', { agentId: 'cloud-overflow', title: '超限助手' }, 400);
  assert.equal(overLimit.code, 'agent-limit');
});
