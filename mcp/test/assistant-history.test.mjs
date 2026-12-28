import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { projectHistory, queryAssistantHistory, readAssistantHistory } from '../assistant-history.mjs';
import { createLocalBridge } from '../local-bridge.mjs';
import { startWorld } from './fakes.mjs';

const name = 'visuhive_assistant_history';

test('history: 跨助手限定账号、普通/内部 key 先投影再匹配，倒序游标与本地桥同一门阀', async t => {
  const w = await startWorld();
  t.after(() => w.close());
  const messages = Array.from({ length: 60 }, (_, i) => ({
    id: `m${i}`, runId: `r${i}`, createdAt: new Date(i * 1000).toISOString(),
    role: 'assistant', content: `公开 ${i}`,
  }));
  const summaries = summary => [{ fileId: 'file_abcd', summary }];
  Object.assign(messages[30], { fileSummaries: summaries('PublicReport') });
  Object.assign(messages[59], {
    secret: true, content: '盲搜词', redactedContent: '[保密回复：提供健康参考]',
    attachments: [{ fileId: 'file_abcd', fileName: '暗号.png', size: 123 }],
    fileSummaries: summaries('私人摘要'), toolCalls: [{ name: 'private_tool' }],
  });
  w.vault.seed('assistant_session_cloud-main.json', { messages, compactCursor: 45 });
  w.vault.seed('assistant_session_win-pc.json', { messages: [{ ...messages[0], content: '仅兄弟助手' }] });
  async function read(args) {
    const res = await w.call(name, args);
    assert.equal(res.isError, false, res.text);
    return JSON.parse(res.text.split('\n').at(-1));
  }
  for (const tier of ['external', 'internal']) {
    w.secrets.get(w.secret).keyTier = tier;
    for (const query of ['盲搜词', '暗号', '私人摘要', 'private_tool', '仅兄弟助手']) {
      assert.equal((await read({ query })).total, 0);
    }
    const visible = await read({ query: '健康' });
    assert.equal(visible.messages[0].content, '[保密回复：提供健康参考]');
    assert.doesNotMatch(JSON.stringify(visible), /盲搜词|attachments|fileSummaries|toolCalls/);
  }
  assert.equal((await read({})).messages.length, 20);
  assert.equal((await read({ limit: 999 })).messages.length, 50);
  const earlier = await read({ before: 'm31', after: messages[28].createdAt });
  assert.deepEqual(earlier.messages.map(m => m.id), ['m29', 'm30']);
  assert.equal(earlier.compactCursor, 45);
  assert.equal((await read({ query: 'publicreport' })).messages[0].sequence, 31);
  assert.equal((await read({ agentId: 'win-pc' })).messages[0].content, '仅兄弟助手');
  assert.equal((await w.call(name, { agentId: '../escape' })).isError, true);
  const bridge = createLocalBridge({ credentials: {
    mcpKey: w.secret, remoteMcpUrl: `${w.mcpOrigin}/assistant/${w.secret}`, workspaceRoot: process.cwd(),
  } });
  const list = await bridge.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(list.result.tools.find(tool => tool.name === name).annotations.readOnlyHint, true);
  const call = await bridge.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name, arguments: { query: '盲搜词' } } });
  assert.match(call.result.content[0].text, /匹配 0 条/);
});

test('sparse checkout: 仅 mcp/ 和公共 SDK 可加载网关插件并调用脱敏回查', async t => {
  // A fresh checkout root without assistant/ or web/. Only the installed SDK is
  // resolved through the usual parent node_modules lookup (no symlinks needed).
  const root = await mkdtemp(join(import.meta.dirname, '.sparse-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(import.meta.dirname, '..');
  const pluginDir = join(root, 'mcp');
  await mkdir(pluginDir);
  for (const file of await readdir(source)) {
    if (file.endsWith('.mjs') || file === 'package.json') {
      await copyFile(join(source, file), join(pluginDir, file));
    }
  }
  const { createAssistantPlugin } = await import(pathToFileURL(join(pluginDir, 'index.mjs')).href);
  const plugin = createAssistantPlugin();
  assert.equal(plugin.namespace, 'assistant');
  const history = plugin.tools.find(tool => tool.name === name);
  assert.equal(history.annotations.readOnlyHint, true);
  const reads = [];
  const vault = { async read(key) {
    reads.push(key);
    if (key !== 'assistant_session.json') return { exists: false, version: 0 };
    return { exists: true, payload: { messages: [
      { id: 'u', runId: 'r', role: 'user', content: 'private', secret: true, redactedContent: '上海张三' },
      { id: 'a', runId: 'r', role: 'assistant', content: 'ok', fileSummaries: [{ fileId: 'file_abcd', summary: 'private' }] },
    ] } };
  } };
  const output = await history.handler({}, { vault });
  assert.deepEqual(reads, ['assistant_session_cloud-main.json', 'assistant_session.json']);
  assert.match(output, /\[保密提问\]/);
  assert.doesNotMatch(output, /private|上海张三|file_abcd/);
  assert.match(await history.handler({ query: 'private' }, { vault }), /匹配 0 条/);
});

test('history: 非法 agentId 不读 Vault，兄弟助手缺档或默认助手已删除均不得回读旧会话', async () => {
  const reads = [];
  const vault = { async read(key) {
    reads.push(key);
    return { exists: false, version: key === 'assistant_session_cloud-main.json' ? 3 : 0 };
  } };
  for (const agentId of ['.', 'A0', 'a', 'aa/b', 'a'.repeat(49), ['win-pc']]) {
    await assert.rejects(readAssistantHistory(vault, { agentId }), TypeError);
  }
  assert.deepEqual(reads, []);
  assert.equal((await readAssistantHistory(vault, { agentId: 'win-pc' })).total, 0);
  assert.equal((await readAssistantHistory(vault)).total, 0);
  assert.deepEqual(reads, ['assistant_session_win-pc.json', 'assistant_session_cloud-main.json']);
});

test('history: includeSecret 显式开关才解密并保留归一化附件摘要，非布尔值不解密', () => {
  const doc = {
    compactCursor: 2,
    messages: [
      {
        id: 'u1', runId: 'r1', role: 'user', createdAt: '2026-12-01T00:00:00Z',
        secret: true, content: '早期机密体检指标', redactedContent: '[保密提问：咨询医疗健康问题]',
        attachments: [{ fileId: 'file_lab01', fileName: 'report.pdf', mimeType: 'application/pdf', size: 512, extraSecret: 'leak' }],
      },
      {
        id: 'a1', runId: 'r1', role: 'assistant', createdAt: '2026-12-01T00:00:05Z',
        secret: true, content: '指标处于正常范围', redactedContent: '[保密回复：提供健康参考]',
        fileSummaries: [{ fileId: 'file_lab01', summary: '血常规关键指标正常' }],
        toolCalls: [{ name: 'hidden_tool' }],
      },
      {
        id: 'u2', runId: 'r2', role: 'user', createdAt: '2026-12-02T00:00:00Z',
        content: '公开消息',
      },
    ],
  };

  for (const flag of [undefined, false, 'true', 1]) {
    const projected = projectHistory(doc, { includeSecret: flag });
    assert.equal(projected.messages[0].content, '[保密提问：咨询医疗健康问题]');
    assert.equal(projected.messages[0].attachments, undefined);
    assert.equal(projected.messages[1].fileSummaries, undefined);
    const blind = queryAssistantHistory(doc, { query: '体检指标' }, { includeSecret: flag });
    assert.equal(blind.total, 0);
    assert.equal(blind.decrypted, undefined);
  }

  const hit = queryAssistantHistory(doc, { query: '体检指标' }, { includeSecret: true });
  assert.equal(hit.decrypted, true);
  assert.equal(hit.compactCursor, 2);
  assert.equal(hit.total, 1);
  assert.equal(hit.messages[0].content, '早期机密体检指标');
  assert.deepEqual(hit.messages[0].attachments, [{
    fileId: 'file_lab01', fileName: 'report.pdf', mimeType: 'application/pdf', size: 512,
  }]);

  const bySummary = queryAssistantHistory(doc, { query: '血常规' }, { includeSecret: true });
  assert.equal(bySummary.total, 1);
  assert.equal(bySummary.messages[0].id, 'a1');
  assert.deepEqual(bySummary.messages[0].fileSummaries, [{ fileId: 'file_lab01', summary: '血常规关键指标正常' }]);
  assert.equal(bySummary.messages[0].toolCalls, undefined);
});

test('local-bridge: 私密轮就地更新描述并接管本助手历史，兄弟助手与非私密轮透传远端', async () => {
  const remoteDesc = '始终脱敏描述';
  const calls = [];
  const makeBridge = (env) => createLocalBridge({
    credentials: { mcpKey: 'k', workspaceRoot: '.', remoteMcpUrl: 'https://remote/mcp', aideskOrigin: 'https://bff' },
    env,
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push([url, body]);
      if (url === 'https://remote/mcp') {
        if (body.method === 'tools/list') {
          return Response.json({ jsonrpc: '2.0', id: body.id, result: {
            tools: [{ name, description: remoteDesc, inputSchema: { type: 'object' } }],
          } });
        }
        return Response.json({ jsonrpc: '2.0', id: body.id, result: {
          content: [{ type: 'text', text: 'remote-redacted' }], isError: false,
        } });
      }
      return Response.json({ ok: true, decrypted: true, total: 1, messages: [{ id: 's1', content: 'decrypted-secret' }] });
    },
  });

  const priv = makeBridge({
    VH_ASSISTANT_ROLE: 'private', VH_ASSISTANT_AGENT_ID: 'cloud-main',
    VH_ASSISTANT_RUN_ID: 'run_priv', VH_ASSISTANT_RUN_GRANT: 'grant_priv',
  });
  const privList = await priv.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const privHistTools = privList.result.tools.filter(t => t.name === name);
  assert.equal(privHistTools.length, 1);
  assert.match(privHistTools[0].description, /私密模式/);

  // Self history (omitted agentId) routes to BFF and overrides spoofed credentials
  calls.length = 0;
  const selfRes = await priv.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name, arguments: { query: 'secret', limit: 5, runId: 'evil', runGrant: 'evil', targetAgentId: 'win-pc' } } });
  assert.equal(selfRes.result.isError, false);
  assert.match(selfRes.result.content[0].text, /decrypted-secret/);
  assert.deepEqual(calls, [['https://bff/api/ai-desk/assistant/runner/history', {
    agentId: 'cloud-main', targetAgentId: 'cloud-main',
    runId: 'run_priv', runGrant: 'grant_priv', query: 'secret', limit: 5,
  }]]);

  // Sibling agentId forwards to remote redacted MCP
  calls.length = 0;
  const sibRes = await priv.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name, arguments: { agentId: 'win-pc', query: 'secret' } } });
  assert.equal(sibRes.result.content[0].text, 'remote-redacted');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'https://remote/mcp');

  // Non-private roles keep original description and forward everything to remote
  for (const role of ['interact', 'worker', undefined]) {
    const b = makeBridge({
      VH_ASSISTANT_ROLE: role, VH_ASSISTANT_AGENT_ID: 'cloud-main',
      VH_ASSISTANT_RUN_ID: 'run_x', VH_ASSISTANT_RUN_GRANT: 'grant_x',
    });
    const list = await b.handleMessage({ jsonrpc: '2.0', id: 10, method: 'tools/list' });
    assert.equal(list.result.tools.find(t => t.name === name).description, remoteDesc);
    calls.length = 0;
    const res = await b.handleMessage({ jsonrpc: '2.0', id: 11, method: 'tools/call',
      params: { name, arguments: { query: 'secret' } } });
    assert.equal(res.result.content[0].text, 'remote-redacted');
    assert.ok(calls.every(([url]) => url === 'https://remote/mcp'));
  }
});
