import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { assistantSecretboardKey, assistantShareboardKey, assistantSessionKey } from '../../assistant/src/protocol/index.ts';
import { startAiDeskWorld } from '../../web/test/helpers.mjs';

const bin = fileURLToPath(new URL('../assistant/bin/assistant-runner', import.meta.url));
const fake = String.raw`#!/usr/bin/env python3
import json, os, pathlib, sys, time
prompt = sys.stdin.read()
assert prompt and prompt not in ' '.join(sys.argv)
def emit(text):
    print(json.dumps({'type':'text', 'sessionID':'ses_demo', 'part':{'text':text}}), flush=True)
if '候选：' in prompt:
    assert 'private-demo' in prompt and 'sensitive answer' not in prompt and 'scheduled-demo' not in prompt
    assert '-s' not in sys.argv and '--auto' not in sys.argv
    assert 'ASSISTANT_CREDENTIALS_FILE' not in os.environ
    assert not os.listdir('.') and os.environ['HOME'] == os.environ['XDG_DATA_HOME']
    cfg = json.loads(os.environ['OPENCODE_CONFIG_CONTENT'])
    assert cfg['permission'] == 'deny' and cfg['mcp'] == {}
    emit('一般信息咨询')
elif 'private-demo' in prompt:
    assert '-s' not in sys.argv
    assert any(p.read_bytes() == b'private-file' for p in pathlib.Path('temp/inbox').glob('*/private.png'))
    log = pathlib.Path.home() / '.local/share/opencode/storage/session/demo/ses_demo.json'
    log.parent.mkdir(parents=True, exist_ok=True)
    log.write_text(prompt)
    emit('sensitive answer')
elif 'scheduled-demo' in prompt:
    emit('scheduled reply')
elif 'cancel-demo' in prompt:
    pathlib.Path('pid').write_text(str(os.getpid()))
    assert '-s' in sys.argv and 'ses_demo' in sys.argv
    assert '<shareboard_external_changes>' in prompt and 'user' in prompt and 'Web edit' in prompt
    assert '-new board' in prompt and '+edited board' in prompt
    assert prompt.index('</shareboard_external_changes>') < prompt.index('cancel-demo')
    emit('partial reply')
    time.sleep(30)
else:
    assert os.environ['AIDESK_ORIGIN'] + '/ai-desk/' in prompt
    assert 'start-demo' in prompt
    emit('first delta')
    for i in range(500):
        if pathlib.Path('continue').exists(): break
        time.sleep(.02)
    emit('last delta\n<board_update summary="first edit">new board</board_update>')
`;

async function fixture(t, script, allClis = false) {
  const dir = await mkdtemp(join(tmpdir(), 'runner-test-'));
  const world = await startAiDeskWorld({ seedDefault: false });
  const { bffOrigin: origin, mcpKey, sessionToken } = world;
  world.mcpSecrets.get(mcpKey).keyTier = 'internal';
  const creds = join(dir, 'credentials.json');
  const cli = join(dir, 'opencode');
  const work = join(dir, 'work');
  await writeFile(creds, JSON.stringify({ mcpKey, workspaceRoot: work, aideskOrigin: origin }), { mode: 0o600 });
  await writeFile(cli, script, { mode: 0o700 });
  const runner = spawn(bin, [], { env: {
    PATH: process.env.PATH, PYTHONDONTWRITEBYTECODE: '1', HOME: dir, XDG_RUNTIME_DIR: dir,
    VISUHIVE_MCP_CREDENTIALS: creds, NODE: process.execPath,
    BRIDGE: fileURLToPath(new URL('../../mcp/local-bridge.mjs', import.meta.url)),
    ASSISTANT_WORKDIR: work, ASSISTANT_CREDENTIALS_FILE: creds, AIDESK_ORIGIN: origin,
    ASSISTANT_OPENCODE_BIN: cli, ASSISTANT_AGY_BIN: allClis ? cli : join(dir, 'missing'),
    ASSISTANT_CODEX_BIN: cli, ASSISTANT_CLAUDE_BIN: cli,
    ...(allClis && { ASSISTANT_CODEX_GPT_ENABLED: '1', ASSISTANT_OPENCODE_GPT_ENABLED: '1',
      ASSISTANT_OPENCODE_OPENAI_PROVIDER: 'deskopenai' }),
  } });
  let logs = '';
  runner.stderr.on('data', (buf) => { logs += buf; });
  const closed = once(runner, 'close');
  t.after(async () => {
    runner.kill('SIGTERM');
    const timer = setTimeout(() => runner.kill('SIGKILL'), 3000);
    await world.close();
    await closed;
    clearTimeout(timer);
    await rm(dir, { recursive: true, force: true });
  });
  const cookie = `vh_session=${sessionToken}`;
  const { csrfToken } = await (await fetch(`${origin}/api/ai-desk/bootstrap`, { headers: { cookie } })).json();
  async function api(path, data, method = 'POST') {
    const res = await fetch(`${origin}/api/ai-desk/assistant/${path}`, data ? {
      method, body: JSON.stringify(data),
      headers: { cookie, 'content-type': 'application/json', origin, 'sec-fetch-site': 'same-origin',
        'x-csrf-token': csrfToken },
    } : { headers: { cookie } });
    if (!res.ok) assert.fail(`${res.status}: ${await res.text()}`);
    return res.json();
  }
  async function until(check, timeout = 8000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline && runner.exitCode === null) {
      const state = await api('state');
      if (check(state)) return state;
      await delay(40);
    }
    assert.fail(`runner did not reach ${check}: ${logs}`);
  }
  const reply = (id) => (state) => state.session.messages.find((m) => m.runId === id && m.role === 'assistant');
  await until((s) => s.runner.online);
  return { dir, work, api, reply, until, world, get logs() { return logs; } };
}

test('real runner: stream + Board, cancel process group, trigger due schedule', async t => {
  const f = await fixture(t, fake);
  const { dir, work, api, reply, until, world } = f;
  const first = await api('messages', { content: 'start-demo' });
  const firstReply = reply(first.runId);
  await until((s) => firstReply(s)?.status === 'running' && firstReply(s).content === 'first delta');
  await writeFile(join(work, 'continue'), '');
  await until((s) => firstReply(s)?.status === 'done' && s.board.content === 'new board');
  const persisted = world.vault.readDecrypted(assistantSessionKey());
  assert.equal(firstReply({ session: persisted }).content, 'first delta\n\nlast delta');
  assert.equal(world.vault.readDecrypted(assistantShareboardKey()).text, 'new board');

  const history = await api('board/history');
  assert.equal(history.ledger.commits[0].summary, 'first edit');
  assert.equal(history.ledger.commits[0].sourceRef.runId, first.runId);
  assert.equal(persisted.lastSeenBoardVersion, 1);
  await api('board', { text: 'edited board', summary: 'Web edit', ifVersion: 1 }, 'PUT');
  const second = await api('messages', { content: 'cancel-demo' });
  const secondReply = reply(second.runId);
  await until((s) => secondReply(s)?.content === 'partial reply');
  const pid = Number(await readFile(join(work, 'pid'), 'utf8'));
  assert.equal((await api('cancel', { runId: second.runId })).cancelRequested, true);
  await until((s) => secondReply(s)?.status === 'canceled', 4000);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });

  const { schedule } = await api('schedules', {
    title: 'due', prompt: 'scheduled-demo', triggerType: 'once', tz: 'UTC', at: '2020-01-01 00:00',
  });
  await until((s) => s.session.messages.some((m) => m.scheduleId === schedule.id && m.role === 'assistant'
    && m.status === 'done' && m.content === 'scheduled reply'));
  // The schedule result is a separate Vault write after the message commit.
  await until(() => f.logs.includes('schedule_triggered') && (f.logs.match(/turn_complete/g) ?? []).length >= 3);
  const done = (await api('schedules')).schedules.find((s) => s.id === schedule.id);
  assert.equal(done.runCount, 1);
  assert.equal(done.lastStatus, 'done');
  assert.match(f.logs, /schedule_triggered/);

  const file = world.vault.seedFile({ group: 'temp', fileName: 'private.png', mimeType: 'image/png', content: 'private-file' });
  const locked = await api('messages', { content: 'private-demo', secret: true, attachments: [{ fileId: file.id }] });
  const privateReply = reply(locked.runId);
  const state = await until(s => ['done', 'error'].includes(privateReply(s)?.desensitizeStatus));
  assert.equal(privateReply(state).content, '[保密回复：一般信息咨询]');
  assert.deepEqual(state.session.cliSessions, {});
  assert.equal(privateReply(await api('state?includeSecret=1')).content, 'sensitive answer');
  await assert.rejects(readFile(join(dir, '.local/share/opencode/storage/session/demo/ses_demo.json')), { code: 'ENOENT' });
  await assert.rejects(readFile(join(work, 'temp/inbox', locked.runId, 'private.png')), { code: 'ENOENT' });
  assert.doesNotMatch(f.logs, /private-demo|sensitive answer/);
});

const dualBoardCli = String.raw`#!/usr/bin/env python3
import json, os, pathlib, sys
prompt = sys.stdin.read()
def emit(text):
    print(json.dumps({'type':'text', 'sessionID':'ses_priv', 'part':{'text':text}}), flush=True)
if '候选：' in prompt:
    emit('一般信息咨询')
elif 'reverse-order' in prompt:
    assert '-s' not in sys.argv
    assert 'secret-board-v2' in prompt
    assert 'public-board-clean' in prompt
    assert 'clean-and-remember' in prompt
    assert '已清理并记录。' in prompt
    log = pathlib.Path.home() / '.local/share/opencode/storage/session/demo/ses_priv.json'
    log.parent.mkdir(parents=True, exist_ok=True)
    log.write_text(prompt)
    emit(
        '反向双块。\n'
        '<board_update summary="同步公开">public-board-v3</board_update>\n'
        '<secret_board_update summary="更新私密">secret-board-v3</secret_board_update>'
    )
elif 'clean-and-remember' in prompt:
    assert '-s' not in sys.argv
    assert '## 私密态势板 (Private Board，仅私密模式可见)' in prompt
    assert '## 普通态势板 (Public Board，普通模式及跨助手可见)' in prompt
    assert 'secret-board-seed' in prompt
    assert 'prior-secret-question' in prompt
    assert 'prior-secret-summary' in prompt
    assert 'public-board-leaked' in prompt
    log = pathlib.Path.home() / '.local/share/opencode/storage/session/demo/ses_priv.json'
    log.parent.mkdir(parents=True, exist_ok=True)
    log.write_text(prompt)
    emit(
        '已清理并记录。\n'
        '<secret_board_update summary="保存私密">secret-board-v2</secret_board_update>\n'
        '<board_update summary="清理泄露">public-board-clean</board_update>'
    )
else:
    raise AssertionError('unexpected prompt: ' + prompt[:200])
`;

test('real runner: 私密轮解密上下文 + 双板任意顺序提取剥离 + 不回写 cliSessions 且擦除缓存', async t => {
  const f = await fixture(t, dualBoardCli);
  const { dir, api, reply, until, world } = f;
  world.vault.seed(assistantShareboardKey(), { text: 'public-board-leaked', updatedAt: '2026-12-28T10:00:00Z' });
  world.vault.seed(assistantSecretboardKey(), { text: 'secret-board-seed', updatedAt: '2026-12-28T10:00:00Z' });
  world.vault.seed(assistantSessionKey(), {
    messages: [
      { id: 'pq', runId: 'rp', role: 'user', content: 'prior-secret-question', secret: true },
      { id: 'pa', runId: 'rp', role: 'assistant', content: 'prior-secret-answer', secret: true, status: 'done',
        fileSummaries: [{ fileId: 'file_abcd1234', summary: 'prior-secret-summary' }] },
    ],
  });

  const turn1 = await api('messages', { content: 'clean-and-remember', secret: true });
  const r1 = reply(turn1.runId);
  await until(s => ['done', 'error'].includes(r1(s)?.desensitizeStatus));
  assert.equal(r1(await api('state?includeSecret=1')).content, '已清理并记录。');
  assert.equal(world.vault.readDecrypted(assistantSecretboardKey()).text, 'secret-board-v2');
  assert.equal(world.vault.readDecrypted(assistantShareboardKey()).text, 'public-board-clean');
  assert.deepEqual(world.vault.readDecrypted(assistantSessionKey()).cliSessions, {});
  await assert.rejects(readFile(join(dir, '.local/share/opencode/storage/session/demo/ses_priv.json')), { code: 'ENOENT' });

  const turn2 = await api('messages', { content: 'reverse-order', secret: true });
  const r2 = reply(turn2.runId);
  await until(s => ['done', 'error'].includes(r2(s)?.desensitizeStatus));
  assert.equal(r2(await api('state?includeSecret=1')).content, '反向双块。');
  assert.equal(world.vault.readDecrypted(assistantSecretboardKey()).text, 'secret-board-v3');
  assert.equal(world.vault.readDecrypted(assistantShareboardKey()).text, 'public-board-v3');
  assert.deepEqual(world.vault.readDecrypted(assistantSessionKey()).cliSessions, {});
  await assert.rejects(readFile(join(dir, '.local/share/opencode/storage/session/demo/ses_priv.json')), { code: 'ENOENT' });

  // Normal history/state never exposes secret board or secret messages
  const normalState = await api('state');
  assert.equal('secretBoard' in normalState, false);
  assert.doesNotMatch(JSON.stringify(normalState), /secret-board-|prior-secret-/);
  const histRes = await fetch(`${world.bffOrigin}/api/ai-desk/assistant/history`, {
    method: 'POST',
    headers: { authorization: `Bearer ${world.mcpKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query: 'prior-secret', includeSecret: true }),
  });
  assert.equal(histRes.status, 200);
  assert.equal((await histRes.json()).total, 0);
});

// Only the vendor binary is replaced. Subprocesses, the MCP stdio transport,
// Runner, BFF, cache ledger and session CAS all use the production paths.
const poolCli = String.raw`#!/usr/bin/env python3
import json, os, pathlib, subprocess, sys, time
prompt = sys.stdin.read()
root = pathlib.Path.home()
role = os.environ.get('VH_ASSISTANT_ROLE')
sid = 'ses_front'
def emit(text):
    print(json.dumps({'type':'text', 'sessionID':sid, 'part':{'text':text}}), flush=True)
def wait(name):
    for _ in range(600):
        if (root / name).exists(): return
        time.sleep(.02)
    raise RuntimeError(name)
def tool(name, args):
    rpc = dict(jsonrpc='2.0', id=1, method='tools/call', params=dict(name=name, arguments=args))
    result = subprocess.check_output([os.environ['NODE'], os.environ['BRIDGE']],
        input=json.dumps(rpc)+'\n', text=True, timeout=4)
    return json.loads(result)['result']
def seed():
    path = root / ('.local/share/opencode/storage/session/demo/'+sid+'.json')
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(prompt)
if '请执行一次静默上下文压缩' in prompt:
    sid = 'ses_snapshot'
    assert '-s' not in sys.argv and 'original-product' in prompt and 'after-snapshot' not in prompt
    assert '/temp/bg/compact_' in os.getcwd()
    seed()
    (root / 'compacting').touch()
    wait('promote')
    emit('<compact_summary>clean-base</compact_summary>')
elif role == 'worker':
    assert '/temp/bg/bg_' in os.getcwd() and os.getcwd().endswith('/research')
    assert 'active_backgrounds' not in prompt
    sid = 'ses_worker'
    if 'correct-direction' in prompt:
        assert '-s' in sys.argv and sid in sys.argv
        emit('original-product\n<board_update>must not land</board_update>')
    else:
        assert 'worker-input' in prompt and '-s' not in sys.argv
        assert tool('bg_list', {})['isError']
        (root / 'worker-pid').write_text(str(os.getpid()))
        emit('throw-away')
        time.sleep(20)
elif prompt.endswith('launch-work'):
    assert role == 'interact' and 'bg_spawn' in prompt
    spawned = tool('bg_spawn', {'instruction':'worker-input','subdir':'research'})
    assert not spawned['isError']
    seed()
    emit('front-start')
    wait('end-front')
    emit('front-end')
elif prompt.endswith('read-product'):
    assert '-s' in sys.argv and sid in sys.argv
    assert '<background_sync>' in prompt and prompt.count('original-product') == 1
    emit('synced')
elif prompt.endswith('after-snapshot'):
    assert '-s' in sys.argv and sid in sys.argv
    emit('keep-going')
    wait('finish-delta')
    emit('no-loss')
elif prompt.endswith('cold-turn'):
    assert '-s' not in sys.argv and 'clean-base' in prompt and 'no-loss' in prompt
    assert 'original-product' not in prompt
    sid = 'ses_fresh'
    emit('fresh-ok')
else:
    raise AssertionError('unexpected LLM relay')
`;

test('P5 live MCP → Python worker interrupt/resume → direct handoff → warm sync → concurrent Compact + physical retirement', async t => {
  const { api, until, dir, world, reply } = await fixture(t, poolCli);
  const state = () => world.vault.readDecrypted(assistantSessionKey());
  const signal = name => writeFile(join(dir, name), '');
  const cache = sid => join(dir, '.local/share/opencode/storage/session/demo', `${sid}.json`);
  const { runId } = await api('messages', { content: 'launch-work' });
  const front = reply(runId);
  await until(s => front(s)?.content === 'front-start');
  const { active: [{ bgId }] } = await api('bg_list', {});
  await until(() => existsSync(join(dir, 'worker-pid')));
  const pid = Number(await readFile(join(dir, 'worker-pid'), 'utf8'));
  await api('bg_steer', { bgId, message: 'correct-direction', mode: 'interrupt' });
  await until(s => s.session.handoffInbox.length === 1);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.equal(state().messages.length, 2);
  assert.equal(state().handoffInbox[0].message.content, 'original-product');
  await signal('end-front');
  await until(s => s.session.pendingContextSync.length === 1);
  assert.deepEqual(state().messages.map(m => m.content), ['launch-work','front-start\n\nfront-end','original-product']);
  assert.equal((await api('state')).board.text, '');
  const ask = async content => reply((await api('messages', { content })).runId);
  const warm = await ask('read-product');
  await until(s => warm(s)?.status === 'done');
  assert.deepEqual(state().pendingContextSync, []);
  const anchor = state().messages.at(-1).id;
  await api('compact', {});
  await until(() => existsSync(join(dir, 'compacting')));
  const delta = await ask('after-snapshot');
  await until(s => delta(s)?.content === 'keep-going');
  await signal('promote');
  await until(() => state().pendingBase?.snapshotMsgId === anchor);
  assert.ok(existsSync(cache('ses_front')));
  await signal('finish-delta');
  await until(s => delta(s)?.status === 'done' && s.session.compactSnapshotMsgId === anchor);
  assert.equal(state().compactCursor, 5);
  assert.deepEqual(state().cliSessions, {});
  const cold = await ask('cold-turn');
  await until(s => cold(s)?.content === 'fresh-ok' && cold(s).status === 'done');
  await until(() => !existsSync(cache('ses_front')) && !existsSync(cache('ses_snapshot')));
});

test('real runner + local-bridge + BFF: 私密轮解密回查已压缩早期私密对话，普通轮与跨助手保持脱敏', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'runner-privhist-'));
  const world = await startAiDeskWorld({ seedDefault: false });
  const { bffOrigin: origin, mcpKey, sessionToken } = world;
  world.mcpSecrets.get(mcpKey).keyTier = 'internal';

  // Fake remote MCP gateway that returns the standard redacted history tool and
  // delegates tools/call to the real BFF redacted /api/ai-desk/assistant/history endpoint.
  const remoteServer = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (msg.method === 'tools/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{
        name: 'visuhive_assistant_history',
        description: '按需查阅本账号助手历史（含压缩前），始终脱敏。',
        inputSchema: { type: 'object', properties: { agentId: { type: 'string' }, query: { type: 'string' } } },
      }] } }));
      return;
    }
    if (msg.method === 'tools/call' && msg.params?.name === 'visuhive_assistant_history') {
      const r = await fetch(`${origin}/api/ai-desk/assistant/history`, {
        method: 'POST',
        headers: { authorization: req.headers.authorization || '', 'content-type': 'application/json' },
        body: JSON.stringify(msg.params.arguments || {}),
      });
      const data = await r.json();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {
        content: [{ type: 'text', text: `匹配 ${data.total} 条。\n${JSON.stringify(data)}` }],
        isError: !r.ok,
      } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
  });
  remoteServer.listen(0, '127.0.0.1');
  await once(remoteServer, 'listening');
  const remoteUrl = `http://127.0.0.1:${remoteServer.address().port}/assistant`;

  const cliScript = String.raw`#!/usr/bin/env python3
import json, os, subprocess, sys
prompt = sys.stdin.read()
def rpc(payload):
    out = subprocess.check_output([os.environ['NODE'], os.environ['BRIDGE']],
        input=json.dumps(payload) + '\n', text=True, timeout=5)
    return json.loads(out)
def emit(text):
    print(json.dumps({'type':'text', 'sessionID':'ses_hist', 'part':{'text':text}}), flush=True)
if '候选：' in prompt:
    emit('一般信息咨询')
elif 'recall-secret-e2e' in prompt:
    assert os.environ['VH_ASSISTANT_ROLE'] == 'private'
    assert '完整私密原文' in prompt
    tools = rpc({'jsonrpc':'2.0','id':1,'method':'tools/list'})['result']['tools']
    hist_tools = [t for t in tools if t['name'] == 'visuhive_assistant_history']
    assert len(hist_tools) == 1
    assert '私密模式' in hist_tools[0]['description']
    res = rpc({'jsonrpc':'2.0','id':2,'method':'tools/call',
        'params':{'name':'visuhive_assistant_history','arguments':{'query':'早年暗号9527'}}})['result']
    assert not res['isError'], res
    data = json.loads(res['content'][0]['text'].split('\n')[-1])
    assert data['decrypted'] is True and data['total'] == 1
    assert data['messages'][0]['content'] == '早年暗号9527的体检报告'
    sib = rpc({'jsonrpc':'2.0','id':3,'method':'tools/call',
        'params':{'name':'visuhive_assistant_history','arguments':{'agentId':'win-pc','query':'兄弟暗号'}}})['result']
    assert not sib['isError'], sib
    sib_data = json.loads(sib['content'][0]['text'].split('\n')[-1])
    assert sib_data['total'] == 0
    emit('PRIVATE_RECALL_OK')
elif 'normal-history-e2e' in prompt:
    assert os.environ['VH_ASSISTANT_ROLE'] == 'interact'
    tools = rpc({'jsonrpc':'2.0','id':1,'method':'tools/list'})['result']['tools']
    hist_tools = [t for t in tools if t['name'] == 'visuhive_assistant_history']
    assert len(hist_tools) == 1
    assert '始终脱敏' in hist_tools[0]['description']
    res = rpc({'jsonrpc':'2.0','id':2,'method':'tools/call',
        'params':{'name':'visuhive_assistant_history','arguments':{'query':'早年暗号9527'}}})['result']
    data = json.loads(res['content'][0]['text'].split('\n')[-1])
    assert data['total'] == 0
    placeholder = rpc({'jsonrpc':'2.0','id':3,'method':'tools/call',
        'params':{'name':'visuhive_assistant_history','arguments':{'query':'健康'}}})['result']
    p_data = json.loads(placeholder['content'][0]['text'].split('\n')[-1])
    assert p_data['messages'][0]['content'] == '[保密提问：咨询医疗健康问题]'
    emit('NORMAL_REDACTED_OK')
else:
    raise AssertionError('unexpected prompt: ' + prompt[:200])
`;

  const creds = join(dir, 'credentials.json');
  const cli = join(dir, 'opencode');
  const work = join(dir, 'work');
  await writeFile(creds, JSON.stringify({ mcpKey, workspaceRoot: work, aideskOrigin: origin, mcpUrl: remoteUrl }), { mode: 0o600 });
  await writeFile(cli, cliScript, { mode: 0o700 });
  const runner = spawn(bin, [], { env: {
    PATH: process.env.PATH, PYTHONDONTWRITEBYTECODE: '1', HOME: dir, XDG_RUNTIME_DIR: dir,
    VISUHIVE_MCP_CREDENTIALS: creds, NODE: process.execPath,
    BRIDGE: fileURLToPath(new URL('../../mcp/local-bridge.mjs', import.meta.url)),
    ASSISTANT_WORKDIR: work, ASSISTANT_CREDENTIALS_FILE: creds, AIDESK_ORIGIN: origin,
    ASSISTANT_OPENCODE_BIN: cli, ASSISTANT_AGY_BIN: join(dir, 'missing'),
  } });
  let logs = '';
  runner.stderr.on('data', (buf) => { logs += buf; });
  const closed = once(runner, 'close');
  t.after(async () => {
    runner.kill('SIGTERM');
    const timer = setTimeout(() => runner.kill('SIGKILL'), 3000);
    remoteServer.close();
    await world.close();
    await closed;
    clearTimeout(timer);
    await rm(dir, { recursive: true, force: true });
  });

  world.vault.seed(assistantSessionKey(), {
    compactCursor: 2,
    messages: [
      { id: 'old_q', runId: 'r_old', role: 'user', createdAt: '2026-12-01T00:00:00Z',
        content: '早年暗号9527的体检报告', secret: true, redactedContent: '[保密提问：咨询医疗健康问题]' },
      { id: 'old_a', runId: 'r_old', role: 'assistant', createdAt: '2026-12-01T00:00:05Z',
        content: '报告正常', secret: true, redactedContent: '[保密回复：提供健康参考]', status: 'done' },
      { id: 'recent_u', runId: 'r_rec', role: 'user', createdAt: '2026-12-02T00:00:00Z', content: '公开聊天' },
    ],
  });
  world.vault.seed('assistant_session_win-pc.json', {
    messages: [
      { id: 'sib_q', runId: 'r_sib', role: 'user', createdAt: '2026-12-02T00:00:00Z',
        content: '兄弟暗号内容', secret: true, redactedContent: '[保密提问]' },
    ],
  });

  const cookie = `vh_session=${sessionToken}`;
  const { csrfToken } = await (await fetch(`${origin}/api/ai-desk/bootstrap`, { headers: { cookie } })).json();
  async function api(path, data) {
    const res = await fetch(`${origin}/api/ai-desk/assistant/${path}`, data ? {
      method: 'POST', body: JSON.stringify(data),
      headers: { cookie, 'content-type': 'application/json', origin, 'sec-fetch-site': 'same-origin', 'x-csrf-token': csrfToken },
    } : { headers: { cookie } });
    if (!res.ok) assert.fail(`${res.status}: ${await res.text()}`);
    return res.json();
  }
  async function until(check, timeout = 8000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline && runner.exitCode === null) {
      const state = await api('state?includeSecret=1');
      if (check(state)) return state;
      await delay(40);
    }
    assert.fail(`runner did not reach condition: ${logs}`);
  }
  await until((s) => s.runner.online);

  const priv = await api('messages', { content: 'recall-secret-e2e', secret: true });
  await until((s) => s.session.messages.find(m => m.runId === priv.runId && m.role === 'assistant')?.content === 'PRIVATE_RECALL_OK');

  const norm = await api('messages', { content: 'normal-history-e2e' });
  await until((s) => s.session.messages.find(m => m.runId === norm.runId && m.role === 'assistant')?.content === 'NORMAL_REDACTED_OK');
});

test('real poll carries all 65 routes; mock CLIs receive model and effort on new and resumed sessions', async t => {
  const { api, reply, until } = await fixture(t, String.raw`#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
if args[0] == 'usage':
    print(json.dumps({'command': {'data': {'groups': [{'name': 'Gemini', 'buckets': [
        {'window': 'weekly', 'remaining_fraction': .13}, {'window': '5h', 'remaining_fraction': .9}]}]}}}))
    sys.exit()
assert 'argv-check' in sys.stdin.read() and 'argv-check' not in args
text = json.dumps(args)
if args[0] == 'run':
    print(json.dumps({'type':'text','sessionID':'ses_test','part':{'text':text}}))
elif args[0] == 'exec':
    print(json.dumps({'type':'thread.started','thread_id':'thr_test'}))
    print(json.dumps({'type':'item.completed','item':{'type':'agent_message','text':text}}))
    print(json.dumps({'type':'turn.completed'}))
else:
    assert args[0] == '-p'
    print(json.dumps({'type':'result','subtype':'success','is_error':False,'session_id':'claude-test','result':text}))
`, true);
  const { routes } = await api('state');
  assert.equal(routes.length, 65);
  assert.equal(routes.at(-1).id, 'codex:gpt-6-luna#max');
  assert.ok(routes.every(r => r.effort && r.available));
  const send = async route => {
    const { runId } = await api('messages', { content: 'argv-check', route });
    const find = reply(runId);
    const state = await until(s => ['done', 'error'].includes(find(s)?.status));
    const msg = find(state);
    assert.equal(msg.status, 'done', msg.error);
    const actual = routes.find(r => r.id === msg.route);
    assert.deepEqual(msg.routeSource, { cli: actual.cli, model: actual.model, effort: actual.effort });
    assert.equal(msg.routeLabel, actual.label);
    return msg;
  };
  const guarded = await send('agy:gemini-4-neon-high');
  assert.equal(guarded.route, 'opencode:deepseek/deepseek-flash#high');
  assert.match(guarded.content, /安全额度保护.*\n\n.*deepseek-flash#high/s);
  assert.equal((await api('state')).session.selectedRoute, 'agy:gemini-4-neon-high');
  const fast = 'opencode:openai/gpt-6.3-astra-fast#max';
  for (const [route, expected, resumed] of [
    [fast, ['-m', 'deskopenai/gpt-6.3-astra-fast#max'], ['-s', 'ses_test']],
    ['codex:gpt-6.3-astra#persistent', ['-m', 'gpt-6.3-astra', '--effort', 'persistent'], ['thr_test', '-']],
    ['claude:opus#xhigh', ['--model', 'opus', '--effort', 'xhigh'], ['--resume', 'claude-test']],
  ]) {
    for (const resume of [false, true]) {
      const msg = await send(route);
      assert.equal(msg.route, route);
      const args = JSON.parse(msg.content);
      const i = args.indexOf(expected[0]);
      assert.deepEqual(args.slice(i, i + expected.length), expected);
      assert.equal(args.includes(resumed[0]), resume);
      if (resume) assert.equal(args[args.indexOf(resumed[0]) + 1], resumed[1]);
    }
  }
});

test('real runner (P7): 非默认长期助手注入专属 sysctx、VH_ASSISTANT_AGENT_ID 与外部变更同步，严禁跨助手泄露', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vh-runner-p7-'));
  const world = await startAiDeskWorld({ host: '127.0.0.1' });
  const { bffOrigin: origin, mcpKey, sessionToken } = world;
  const agentId = 'cloud-research';

  const cliScript = `#!/usr/bin/env python3
import json, os, sys
prompt = sys.stdin.read()
assert os.environ.get('VH_ASSISTANT_AGENT_ID') == '${agentId}', os.environ.get('VH_ASSISTANT_AGENT_ID')
assert 'MAIN_SECRET_SYSCTX_DO_NOT_LEAK' not in prompt
if 'turn-1-sysctx' in prompt:
    assert 'RESEARCH_SYSCTX_V1' in prompt, prompt[:400]
    reply = 'SYSCTX_V1_OK'
elif 'turn-2-sysctx' in prompt:
    assert '<sysctx_external_changes>' in prompt and 'RESEARCH_SYSCTX_V2' in prompt, prompt[:400]
    reply = 'SYSCTX_V2_OK'
else:
    raise AssertionError('unexpected prompt: ' + prompt[:300])
print(json.dumps({'type': 'step_start', 'sessionID': 'ses_p7_1'}), flush=True)
print(json.dumps({'type': 'text', 'sessionID': 'ses_p7_1', 'part': {'text': reply}}), flush=True)
print(json.dumps({'type': 'step_finish', 'sessionID': 'ses_p7_1'}), flush=True)
`;

  const creds = join(dir, 'credentials.json');
  const cli = join(dir, 'opencode');
  const work = join(dir, 'work');
  await writeFile(creds, JSON.stringify({ mcpKey, workspaceRoot: work, aideskOrigin: origin }), { mode: 0o600 });
  await writeFile(cli, cliScript, { mode: 0o700 });
  const runner = spawn(bin, [], {
    env: {
      PATH: process.env.PATH,
      PYTHONDONTWRITEBYTECODE: '1',
      HOME: dir,
      XDG_RUNTIME_DIR: dir,
      ASSISTANT_AGENT_ID: agentId,
      ASSISTANT_WORKDIR: work,
      ASSISTANT_CREDENTIALS_FILE: creds,
      AIDESK_ORIGIN: origin,
      ASSISTANT_OPENCODE_BIN: cli,
      ASSISTANT_AGY_BIN: join(dir, 'missing'),
    },
  });
  let logs = '';
  runner.stderr.on('data', (buf) => { logs += buf; });
  const closed = once(runner, 'close');
  t.after(async () => {
    runner.kill('SIGTERM');
    const timer = setTimeout(() => runner.kill('SIGKILL'), 3000);
    await world.close();
    await closed;
    clearTimeout(timer);
    await rm(dir, { recursive: true, force: true });
  });

  const cookie = `vh_session=${sessionToken}`;
  const { csrfToken } = await (await fetch(`${origin}/api/ai-desk/bootstrap`, { headers: { cookie } })).json();
  async function api(path, data, method = data ? 'POST' : 'GET') {
    const res = await fetch(`${origin}/api/ai-desk/assistant/${path}`, {
      method,
      ...(data ? { body: JSON.stringify(data) } : {}),
      headers: {
        cookie,
        ...(data ? { 'content-type': 'application/json', origin, 'sec-fetch-site': 'same-origin', 'x-csrf-token': csrfToken } : {}),
      },
    });
    if (!res.ok) assert.fail(`${res.status}: ${await res.text()}`);
    return res.json();
  }

  await api('sysctx?agentId=cloud-main', { content: 'MAIN_SECRET_SYSCTX_DO_NOT_LEAK', ifVersion: 0 }, 'PUT');
  await api(`sysctx?agentId=${agentId}`, { content: 'RESEARCH_SYSCTX_V1', ifVersion: 0, summary: '初版设定' }, 'PUT');

  const until = async (fn, ms = 12_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const state = await api(`state?agentId=${agentId}`);
      if (fn(state)) return state;
      await delay(80);
    }
    assert.fail(`timeout waiting runner (${agentId}); logs:\n${logs}`);
  };

  await until((s) => s.runner.online);
  const t1 = await api(`messages?agentId=${agentId}`, { content: 'turn-1-sysctx' });
  const s1 = await until((s) => s.session.messages.find((m) => m.runId === t1.runId && m.role === 'assistant')?.status === 'done');
  assert.equal(s1.session.messages.find((m) => m.runId === t1.runId && m.role === 'assistant').content, 'SYSCTX_V1_OK');

  // 外部更新 sysctx 后下一轮热续接必须携带 <sysctx_external_changes>
  await api(`sysctx?agentId=${agentId}`, { content: 'RESEARCH_SYSCTX_V2', ifVersion: 1, summary: '升级设定' }, 'PUT');
  const t2 = await api(`messages?agentId=${agentId}`, { content: 'turn-2-sysctx' });
  const s2 = await until((s) => s.session.messages.find((m) => m.runId === t2.runId && m.role === 'assistant')?.status === 'done');
  assert.equal(s2.session.messages.find((m) => m.runId === t2.runId && m.role === 'assistant').content, 'SYSCTX_V2_OK');
});
