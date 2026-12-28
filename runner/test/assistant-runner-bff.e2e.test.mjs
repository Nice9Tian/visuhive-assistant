import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { assistantShareboardKey, assistantSessionKey } from '../../assistant/src/protocol/index.ts';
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

test('real runner: stream + Board, cancel process group, trigger due schedule', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'runner-test-'));
  const world = await startAiDeskWorld({ seedDefault: false });
  const { bffOrigin: origin, mcpKey, sessionToken } = world;
  world.mcpSecrets.get(mcpKey).keyTier = 'internal';
  const creds = join(dir, 'credentials.json');
  const cli = join(dir, 'opencode');
  const work = join(dir, 'work');
  await writeFile(creds, JSON.stringify({ mcpKey }), { mode: 0o600 });
  await writeFile(cli, fake, { mode: 0o700 });
  const runner = spawn(bin, [], { env: {
    PATH: process.env.PATH, PYTHONDONTWRITEBYTECODE: '1', HOME: dir, XDG_RUNTIME_DIR: dir,
    ASSISTANT_WORKDIR: work, ASSISTANT_CREDENTIALS_FILE: creds, AIDESK_ORIGIN: origin,
    ASSISTANT_OPENCODE_BIN: cli, ASSISTANT_AGY_BIN: join(dir, 'missing'),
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
  await until(() => logs.includes('schedule_triggered') && (logs.match(/turn_complete/g) ?? []).length >= 3);
  const done = (await api('schedules')).schedules.find((s) => s.id === schedule.id);
  assert.equal(done.runCount, 1);
  assert.equal(done.lastStatus, 'done');
  assert.match(logs, /schedule_triggered/);

  const file = world.vault.seedFile({ group: 'temp', fileName: 'private.png', mimeType: 'image/png', content: 'private-file' });
  const locked = await api('messages', { content: 'private-demo', secret: true, attachments: [{ fileId: file.id }] });
  const privateReply = reply(locked.runId);
  const state = await until(s => ['done', 'error'].includes(privateReply(s)?.desensitizeStatus));
  assert.equal(privateReply(state).content, '[保密回复：一般信息咨询]');
  assert.deepEqual(state.session.cliSessions, {});
  assert.equal(privateReply(await api('state?includeSecret=1')).content, 'sensitive answer');
  await assert.rejects(readFile(join(dir, '.local/share/opencode/storage/session/demo/ses_demo.json')), { code: 'ENOENT' });
  await assert.rejects(readFile(join(work, 'temp/inbox', locked.runId, 'private.png')), { code: 'ENOENT' });
  assert.doesNotMatch(logs, /private-demo|sensitive answer/);
});
