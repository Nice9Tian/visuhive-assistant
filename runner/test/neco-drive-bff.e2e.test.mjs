import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { CHUNK_PLAIN_BYTES } from '../../mcp/blob-crypto.mjs';
import { startAiDeskWorld } from '../../web/test/helpers.mjs';

const bin = fileURLToPath(new URL('../neco-drive/bin/neco-drive', import.meta.url));

test('import-register → push_to_vault → gc_blobs → pull_from_vault across chunk boundary', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'drive-test-'));
  const world = await startAiDeskWorld({ seedDefault: false, bffOptions: { necoDriveJobTimeoutMs: 10000 } });
  let daemon, closed;
  t.after(async () => {
    daemon?.kill('SIGKILL');
    await closed;
    await world.close();
    await rm(dir, { recursive: true, force: true });
  });
  const { bffOrigin: origin, sessionToken, mcpKey } = world;
  world.mcpSecrets.get(mcpKey).keyTier = 'internal';
  const creds = join(dir, 'credentials.json');
  await writeFile(creds, JSON.stringify({ mcpKey }), { mode: 0o600 });
  const root = join(dir, 'disk');
  const env = { PATH: process.env.PATH, PYTHONDONTWRITEBYTECODE: '1', NECO_DRIVE_ROOT: root,
    NECO_DRIVE_CREDENTIALS_FILE: creds, AIDESK_ORIGIN: origin };
  async function cli(...args) {
    const proc = spawn(bin, args, { env });
    let out = '', err = '';
    proc.stdout.on('data', (buf) => { out += buf; });
    proc.stderr.on('data', (buf) => { err += buf; });
    const [code] = await once(proc, 'close');
    assert.equal(code, 0, err);
    return JSON.parse(out);
  }
  const content = randomBytes(CHUNK_PLAIN_BYTES + 19);
  const sha = createHash('sha256').update(content).digest('hex');
  const src = join(dir, 'test.bin');
  await writeFile(src, content);
  const { fileId, sourceRef, cached } = await cli('import-file', src, '--no-cache');
  assert.equal(sourceRef, `${sha.slice(0, 2)}/${sha}`);
  assert.equal(cached, false);
  const blob = join(root, 'blobs', sourceRef);
  assert.ok((await readFile(blob)).equals(content));
  assert.equal((await cli('status')).upstream.activeRefCount, 1);

  const cookie = `vh_session=${sessionToken}`;
  async function request(path, opts = {}) {
    const r = await fetch(`${origin}/api/ai-desk/${path}`, { headers: { cookie }, ...opts });
    if (!r.ok) assert.fail(`${path} ${r.status}: ${await r.text()}`);
    return r;
  }
  const { csrfToken } = await (await request('bootstrap')).json();
  async function transfer(targetBackend) {
    const r = await request('files/transfer', {
      method: 'POST', headers: { cookie, origin, 'sec-fetch-site': 'same-origin',
        'x-csrf-token': csrfToken, 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [fileId], targetBackend }),
    });
    const { transferred: [file] } = await r.json();
    assert.equal(file.backend, targetBackend);
    return file;
  }
  daemon = spawn(bin, ['daemon', '--poll-wait-ms', '500'], { env });
  closed = once(daemon, 'close');
  let audit = '';
  daemon.stderr.on('data', (buf) => { audit += buf; });
  for (let i = 0; ; ++i) {
    const { necoDrive } = await (await request('files')).json();
    if (necoDrive.diskFreeBytes != null) break;
    assert.ok(i < 100 && daemon.exitCode === null, audit);
    await delay(50);
  }
  const dl = await request(`files/${fileId}/content`);
  assert.ok(Buffer.from(await dl.arrayBuffer()).equals(content));
  await transfer('visuhive');
  assert.equal(existsSync(blob), false);
  assert.equal((await transfer('neco-linux')).sourceRef, sourceRef);
  assert.ok((await readFile(blob)).equals(content));
  daemon.kill('SIGTERM');
  assert.equal((await closed)[0], 0, audit);
  const jobs = audit.trim().split('\n').map((s) => JSON.parse(s)).filter((r) => r.event === 'job_ok');
  assert.deepEqual(jobs.map((j) => j.type), ['push_to_vault', 'gc_blobs', 'pull_from_vault']);
});
