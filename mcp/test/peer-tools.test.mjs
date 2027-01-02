import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createLocalBridge } from '../local-bridge.mjs';
import { listAssistantPeers, readPeerShareboard } from '../peer-tools.mjs';
import { startWorld } from './fakes.mjs';

const PEERS_LIST = 'visuhive_assistant_peers_list';
const PEER_BOARD_READ = 'visuhive_assistant_peer_board_read';
const HISTORY = 'visuhive_assistant_history';

test('peers_list & peer_board_read: 多长期助手只读互看、历史摘要与严格禁读 sysctx/secretboard', async (t) => {
  const w = await startWorld();
  t.after(() => w.close());

  w.vault.seed('assistant_agents.json', {
    version: 1,
    defaultAgentId: 'cloud-main',
    updatedAt: '2026-12-30T10:00:00Z',
    agents: [
      {
        agentId: 'cloud-main',
        title: '云端主助手',
        hostKind: 'cloud',
        createdAt: '2026-12-01T00:00:00Z',
        updatedAt: '2026-12-30T10:00:00Z',
        lastSeenAt: '2026-12-30T09:59:00Z',
      },
      {
        agentId: 'win-desktop',
        title: 'Windows 桌面助手',
        hostKind: 'windows',
        deviceSlug: 'home-pc',
        createdAt: '2026-12-10T00:00:00Z',
        updatedAt: '2026-12-30T09:55:00Z',
        lastSeenAt: '2026-12-30T09:54:00Z',
      },
    ],
  });

  w.vault.seed('assistant_shareboard_cloud-main.json', {
    text: '云端主线：准备 Wave 2 发布\n第二行细节',
    updatedAt: '2026-12-30T09:50:00Z',
    updatedBy: { kind: 'assistant', agentId: 'cloud-main' },
    lastSummary: '更新发布计划',
  });
  w.vault.seed('assistant_shareboard_win-desktop.json', {
    text: '桌面进展：已完成本地 Excel 汇总\n待上传云盘',
    updatedAt: '2026-12-30T09:54:00Z',
    updatedBy: { kind: 'assistant', agentId: 'win-desktop' },
    lastSummary: '汇总本地表格',
  });
  w.vault.seed('hist_assistant_shareboard_win-desktop', {
    format: 'vh-hist-v1',
    itemId: 'assistant_shareboard_win-desktop',
    kind: 'doc',
    commits: [
      {
        version: 1,
        updatedAt: 1767080000000,
        writer: { kind: 'user', name: 'AI Desk Web' },
        summary: '初始化桌面态势板',
        mode: 'checkpoint',
        snapshot: { text: '初始版本' },
      },
      {
        version: 2,
        updatedAt: 1767081000000,
        writer: { kind: 'assistant', agentId: 'win-desktop' },
        sourceRef: { agentId: 'win-desktop', runId: 'run_win_2' },
        summary: '汇总本地表格',
        mode: 'checkpoint',
        snapshot: { text: '桌面进展：已完成本地 Excel 汇总\n待上传云盘' },
      },
    ],
  });
  // 私有设定与私密态势板：绝不能被跨助手只读工具读取或泄露！
  w.vault.seed('assistant_sysctx_win-desktop.json', {
    text: 'PRIVATE_WIN_SYSCTX_SECRET_TOKEN',
    updatedAt: '2026-12-30T09:00:00Z',
  });
  w.vault.seed('assistant_secretboard_win-desktop.json', {
    text: 'PRIVATE_WIN_SECRETBOARD_TOPSECRET',
    updatedAt: '2026-12-30T09:00:00Z',
  });
  w.vault.seed('assistant_sysctx_cloud-main.json', {
    text: 'PRIVATE_CLOUD_SYSCTX_TOKEN',
    updatedAt: '2026-12-30T09:00:00Z',
  });

  // 1. peers_list 返回公开元数据与单行摘要，不含任何私有内容
  const listRes = await w.call(PEERS_LIST, {});
  assert.equal(listRes.isError, false, listRes.text);
  assert.doesNotMatch(listRes.text, /PRIVATE_WIN_SYSCTX|PRIVATE_WIN_SECRETBOARD|PRIVATE_CLOUD_SYSCTX/);
  const listJson = JSON.parse(listRes.text.split('\n').at(-1));
  assert.equal(listJson.total, 2);
  assert.equal(listJson.defaultAgentId, 'cloud-main');
  const winPeer = listJson.peers.find((p) => p.agentId === 'win-desktop');
  assert.equal(winPeer.title, 'Windows 桌面助手');
  assert.equal(winPeer.hostKind, 'windows');
  assert.equal(winPeer.deviceSlug, 'home-pc');
  assert.equal(winPeer.shareboardVersion, 1);
  assert.equal(winPeer.shareboardSummary, '桌面进展：已完成本地 Excel 汇总');

  // 2. peer_board_read 读取全文与可选历史摘要，同样零私有泄露
  const boardRes = await w.call(PEER_BOARD_READ, {
    agentId: 'win-desktop',
    includeHistory: true,
    historyLimit: 5,
  });
  assert.equal(boardRes.isError, false, boardRes.text);
  assert.doesNotMatch(boardRes.text, /PRIVATE_WIN_SYSCTX|PRIVATE_WIN_SECRETBOARD/);
  const boardJson = JSON.parse(boardRes.text.split('\n').at(-1));
  assert.equal(boardJson.agentId, 'win-desktop');
  assert.equal(boardJson.exists, true);
  assert.equal(boardJson.text, '桌面进展：已完成本地 Excel 汇总\n待上传云盘');
  assert.equal(boardJson.history.length, 2);
  assert.equal(boardJson.history[0].version, 2);
  assert.equal(boardJson.history[0].summary, '汇总本地表格');
  assert.equal(boardJson.history[0].writer.agentId, 'win-desktop');
  assert.equal(boardJson.history[1].version, 1);

  // 3. 参数防御：非法 agentId 与尝试传入未知字段（如 scope/kind）一律拒绝
  assert.equal((await w.call(PEER_BOARD_READ, { agentId: '../escape' })).isError, true);
  assert.equal((await w.call(PEER_BOARD_READ, { agentId: 'win-desktop', scope: 'secret' })).isError, true);
  assert.equal((await w.call(PEER_BOARD_READ, { agentId: 'win-desktop', kind: 'sysctx' })).isError, true);
});

test('peers_list & peer_board_read: 严格不触碰 sysctx / secretboard 键，非法 agentId 不读 Vault', async () => {
  const reads = [];
  const vault = {
    async read(key) {
      reads.push(key);
      if (key === 'assistant_board.json') {
        return { exists: true, version: 2, payload: { content: '遗留旧态势板第一行\n第二行', updatedAt: '2026-12-01T00:00:00Z' } };
      }
      return { exists: false, version: 0, payload: null };
    },
  };

  // 空注册表自动补出 cloud-main 并兼容旧 assistant_board.json
  const peers = await listAssistantPeers(vault);
  assert.equal(peers.total, 1);
  assert.equal(peers.peers[0].agentId, 'cloud-main');
  assert.equal(peers.peers[0].shareboardSummary, '遗留旧态势板第一行');
  assert.equal(reads.some((k) => k.includes('sysctx') || k.includes('secretboard')), false);

  reads.length = 0;
  for (const bad of ['', 'a', 'Upper', '../win', 'win/desktop', null]) {
    await assert.rejects(readPeerShareboard(vault, { agentId: bad }), TypeError);
  }
  assert.deepEqual(reads, []);

  // 读取兄弟助手不存在时不得回退到旧 assistant_board.json
  const missing = await readPeerShareboard(vault, { agentId: 'win-desktop', includeHistory: true });
  assert.equal(missing.exists, false);
  assert.equal(missing.text, '');
  assert.deepEqual(missing.history, []);
  assert.deepEqual(reads, ['assistant_shareboard_win-desktop.json', 'hist_assistant_shareboard_win-desktop']);
});

test('sparse checkout: 仅 mcp/ 目录可独立加载并调用 peers_list 与 peer_board_read', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, '.sparse-peers-'));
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
  const listTool = plugin.tools.find((tool) => tool.name === PEERS_LIST);
  const readTool = plugin.tools.find((tool) => tool.name === PEER_BOARD_READ);
  assert.equal(listTool.annotations.readOnlyHint, true);
  assert.equal(readTool.annotations.readOnlyHint, true);

  const vault = {
    async read(key) {
      if (key === 'assistant_agents.json') {
        return {
          exists: true,
          version: 1,
          payload: {
            version: 1,
            defaultAgentId: 'cloud-main',
            agents: [{ agentId: 'cloud-main', title: '云端助手', hostKind: 'cloud' }],
          },
        };
      }
      if (key === 'assistant_shareboard_cloud-main.json') {
        return { exists: true, version: 3, payload: { text: '稀疏检出共享态势', updatedAt: '2026-12-30T00:00:00Z' } };
      }
      return { exists: false, version: 0, payload: null };
    },
  };

  const outList = await listTool.handler({}, { vault });
  assert.match(outList, /稀疏检出共享态势/);
  const outRead = await readTool.handler({ agentId: 'cloud-main' }, { vault });
  assert.match(outRead, /ShareBoard v3/);
  assert.match(outRead, /稀疏检出共享态势/);
});

test('local-bridge: 非私密轮默认按 VH_ASSISTANT_AGENT_ID 绑定本助手历史，跨助手调用始终脱敏', async (t) => {
  const w = await startWorld();
  t.after(() => w.close());

  w.vault.seed('assistant_session_cloud-research.json', {
    messages: [
      { id: 'r1', runId: 'run1', role: 'user', content: '科研助手专属历史', createdAt: '2026-12-30T01:00:00Z' },
      { id: 'r2', runId: 'run2', role: 'user', content: '科研机密', secret: true, redactedContent: '[保密提问：工作事务咨询]', createdAt: '2026-12-30T01:01:00Z' },
    ],
  });
  w.vault.seed('assistant_session_win-desktop.json', {
    messages: [
      { id: 'w1', runId: 'runw1', role: 'user', content: '桌面公开记录', createdAt: '2026-12-30T02:00:00Z' },
      { id: 'w2', runId: 'runw2', role: 'user', content: '桌面私密内容绝不可见', secret: true, redactedContent: '[保密提问：生活事务咨询]', createdAt: '2026-12-30T02:01:00Z' },
    ],
  });

  // 1. 普通轮（非私密）VH_ASSISTANT_AGENT_ID=cloud-research：省略 agentId 自动查询 cloud-research 且保持脱敏
  const normalBridge = createLocalBridge({
    credentials: {
      mcpKey: w.secret,
      remoteMcpUrl: `${w.mcpOrigin}/assistant/${w.secret}`,
      workspaceRoot: process.cwd(),
    },
    env: {
      VH_ASSISTANT_AGENT_ID: 'cloud-research',
      VH_ASSISTANT_ROLE: 'interact',
    },
  });
  const selfCall = await normalBridge.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: HISTORY, arguments: {} },
  });
  const selfText = selfCall.result.content[0].text;
  assert.match(selfText, /科研助手专属历史/);
  assert.doesNotMatch(selfText, /科研机密/);

  // 2. 私密轮（cloud-research）显式传入兄弟 agentId='win-desktop'：严禁走 /runner/history 解密，必须透传远端脱敏返回
  const privateBridge = createLocalBridge({
    credentials: {
      mcpKey: w.secret,
      remoteMcpUrl: `${w.mcpOrigin}/assistant/${w.secret}`,
      aideskOrigin: 'http://127.0.0.1:1', // 若误走 /runner/history 会直接报错
      workspaceRoot: process.cwd(),
    },
    env: {
      VH_ASSISTANT_AGENT_ID: 'cloud-research',
      VH_ASSISTANT_ROLE: 'private',
      VH_ASSISTANT_RUN_ID: 'run_priv_1',
      VH_ASSISTANT_RUN_GRANT: 'grant_priv_1',
    },
  });
  const peerHist = await privateBridge.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: HISTORY, arguments: { agentId: 'win-desktop' } },
  });
  assert.notEqual(peerHist.result.isError, true, peerHist.result.content[0].text);
  const peerText = peerHist.result.content[0].text;
  assert.match(peerText, /桌面公开记录/);
  assert.match(peerText, /\[保密提问：生活事务咨询\]/);
  assert.doesNotMatch(peerText, /桌面私密内容绝不可见/);
});
