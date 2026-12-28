import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromeLeaseBridge } from '../chrome-lease.mjs';
import { createLocalBridge } from '../local-bridge.mjs';

const call = (name, args) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });

test('bg_*: hidden, not forwarded even on name collision; scoped identity overrides arguments', async () => {
  const requests = [];
  const bridge = role => createLocalBridge({
    credentials: { mcpKey: 'test', workspaceRoot: '.', remoteMcpUrl: 'https://remote', aideskOrigin: 'https://here' },
    env: { VH_ASSISTANT_ROLE: role, VH_ASSISTANT_AGENT_ID: 'test-agent', VH_ASSISTANT_RUN_GRANT: 'grant', VH_ASSISTANT_RUN_ID: 'front' },
    fetchImpl: async (url, options) => {
      if (url === 'https://remote') return Response.json({ result: { tools: [{ name: 'bg_spawn' }] } });
      requests.push([url, JSON.parse(options.body)]);
      return Response.json({ ok: true, status: 'already_completed', finalOutput: 'result', messageId: 'message' });
    },
  });
  const names = async client => (await client.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))
    .result.tools.map(t => t.name).filter(n => n.startsWith('bg_'));
  for (const role of ['worker', 'private', undefined]) {
    assert.deepEqual(await names(bridge(role)), []);
    assert.ok((await bridge(role).handleMessage(call('bg_spawn', {}))).result.isError);
  }
  const front = bridge('interact');
  assert.deepEqual(await names(front), ['bg_spawn', 'bg_list', 'bg_steer', 'bg_cancel']);
  const reply = await front.handleMessage(call('bg_steer', { runId: 'wrong', runGrant: 'wrong', agentId: 'wrong', message: 'more' }));
  assert.equal(JSON.parse(reply.result.content[0].text).finalOutput, 'result');
  assert.deepEqual(requests, [['https://here/api/ai-desk/assistant/runner/bg_steer',
    { runId: 'front', runGrant: 'grant', agentId: 'test-agent', message: 'more' }]]);
});

test('Chrome lease: force background, fence explicit and implicit page operations before forwarding', async () => {
  const owned = new Set();
  const seen = [];
  const bridge = chromeLeaseBridge(async ({ params }) => {
    seen.push(params);
    return { result: { content: [{ text: '## Pages\n7: test [selected]' }] } };
  }, async (op, page) => {
    if (op === 'open') return;
    if (op === 'acquire') owned.add(Number(page));
    if (!owned.has(Number(page))) throw new Error('forbidden');
    if (op === 'release') owned.delete(page);
  });
  const tool = async (name, args) => (await bridge.handleMessage(call(name, args))).result;
  assert.ok((await tool('navigate_page')).isError);
  await tool('new_page', { background: false, isolatedContext: 'job' });
  assert.deepEqual(seen[0].arguments, { background: true, isolatedContext: 'job' });
  for (const name of ['select_page', 'close_page', 'navigate_page']) assert.ok((await tool(name, { pageId: 42 })).isError);
  assert.equal(seen.length, 1);
  await tool('take_snapshot');
  assert.deepEqual(seen[1], { name: 'select_page', arguments: { pageId: 7, bringToFront: false } });
  assert.equal(seen[2].name, 'take_snapshot');
  await tool('close_page', { pageId: 7 });
  assert.equal(owned.size, 0);
  assert.ok((await tool('take_snapshot')).isError);
});
