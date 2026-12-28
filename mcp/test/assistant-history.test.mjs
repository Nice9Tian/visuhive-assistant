import assert from 'node:assert/strict';
import { test } from 'node:test';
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
