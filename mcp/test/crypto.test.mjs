import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { seal, unseal, canonical, KeyMismatch, Corrupt } from '../crypto.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const VH_DIR = resolve(HERE, '..', '..', 'windows', 'extension', 'visuhive_account');

function resolvePython() {
  const candidates = [
    process.env.WINAUTO_PYTHON,
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'WinAuto', 'venv', 'Scripts', 'python.exe') : '',
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return '';
}

const PY = resolvePython();
const pyMissing = !PY || !existsSync(join(VH_DIR, 'vh_crypto.py'));

const ctx = () => ({ dataKey: randomBytes(32), keyId: 'dk_abc', accountId: 'acc_9', itemKey: 'notebook.md' });
const PAYLOAD = { text: '中文、emoji 🎉、"引号"\n第二行', z: [1, 2, { b: 1, a: 'x' }] };

test('加密再解密得到原内容', () => {
  const c = ctx();
  const data = seal(PAYLOAD, c);
  const env = JSON.parse(data);
  assert.deepEqual(Object.keys(env), ['v', 'alg', 'kid', 'z', 'iv', 'ct']);
  assert.equal(env.kid, 'dk_abc');
  assert.equal(Buffer.from(env.iv, 'base64url').length, 12);
  assert.ok(!/[=+/]/.test(env.iv + env.ct), 'base64url 不带填充');
  assert.deepEqual(unseal(data, c), PAYLOAD);
});

test('换了账号或键就解不开，钥匙编号不对报 KeyMismatch', () => {
  const c = ctx();
  const data = seal(PAYLOAD, c);
  assert.throws(() => unseal(data, { ...c, itemKey: 'other' }), Corrupt);
  assert.throws(() => unseal(data, { ...c, accountId: 'acc_x' }), Corrupt);
  assert.throws(() => unseal(data, { ...c, keyId: 'dk_new' }), KeyMismatch);
  assert.throws(() => unseal('not json', c), Corrupt);
});

test('canonical 和 Python 的 sort_keys + 紧凑分隔一样', () => {
  assert.equal(canonical({ b: 1, a: [{ d: 2, c: '中' }] }), '{"a":[{"c":"中","d":2}],"b":1}');
});

const PY_SCRIPT = `
import sys, json, base64
sys.path.insert(0, sys.argv[1])
import vh_crypto
req = json.loads(sys.stdin.read())
key = base64.urlsafe_b64decode(req["key"] + "=" * (-len(req["key"]) % 4))
kw = dict(data_key=key, key_id=req["kid"], account_id=req["account"], item_key=req["item"])
if req["op"] == "unseal":
    out = vh_crypto.unseal(req["data"], **kw)
else:
    out = vh_crypto.seal(req["payload"], **kw)
sys.stdout.buffer.write(json.dumps({"out": out}, ensure_ascii=False).encode("utf-8"))
`;

function py(req) {
  const r = spawnSync(PY, ['-I', '-c', PY_SCRIPT, VH_DIR], {
    input: JSON.stringify(req),
    encoding: 'utf8',
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
  });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout).out;
}

test('Node 加密，Python vh_crypto 解得开', { skip: pyMissing && '没有 WINAUTO_PYTHON 或 WinAuto 的 venv' }, () => {
  const c = ctx();
  const payload = { cols: ['时间', '项目'], rows: [['12-01', '买菜 🍎']] };
  const data = seal(payload, c);
  const out = py({ op: 'unseal', data, key: c.dataKey.toString('base64url'), kid: c.keyId, account: c.accountId, item: c.itemKey });
  assert.deepEqual(out, payload);
});

test('Python vh_crypto 加密，Node 解得开', { skip: pyMissing && '没有 WINAUTO_PYTHON 或 WinAuto 的 venv' }, () => {
  const c = ctx();
  const payload = { update_time: '2026-12-01', items: [{ id: 'doc_1', kind: 'doc', title: '中文标题', access: 'read' }] };
  const data = py({ op: 'seal', payload, key: c.dataKey.toString('base64url'), kid: c.keyId, account: c.accountId, item: c.itemKey });
  assert.deepEqual(unseal(data, c), payload);
  assert.throws(() => unseal(data, { ...c, itemKey: 'x' }), Corrupt);
});
