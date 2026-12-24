// 保险箱里每一条的加密，和 windows/extension/visuhive_account/vh_crypto.py 逐字节同一格式（docs/mcp-contract.md 第 4 节）：
//   data = {"v":1,"alg":"A256GCM","kid":<钥匙编号>,"z":1,"iv":<12 字节 b64url>,"ct":<密文+16 字节 tag b64url>}
// 明文 = 内容 JSON（键排序、无空格、非 ASCII 原样）→ zlib 压缩；AAD = winauto-vault/v1|<账号编号>|<键>。
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { deflateSync, inflateSync } from 'node:zlib';

export class KeyMismatch extends Error {
  constructor(kid) { super(`用的是另一把钥匙：${kid}`); this.name = 'KeyMismatch'; }
}
export class Corrupt extends Error {
  constructor(why) { super(`解不开：${why}`); this.name = 'Corrupt'; }
}

const b64 = (buf) => Buffer.from(buf).toString('base64url');
const unb64 = (s) => {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]*$/.test(s)) throw new Corrupt('base64');
  return Buffer.from(s, 'base64url');
};

/** 和 Python json.dumps(sort_keys=True, separators=(",", ":"), ensure_ascii=False) 一样的文本（整数、字符串、数组、对象）。 */
export function canonical(value) {
  return JSON.stringify(sortDeep(value));
}
function sortDeep(v) {
  if (Array.isArray(v)) return v.map(sortDeep);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = sortDeep(v[k]);
    return out;
  }
  return v;
}

const aad = (accountId, itemKey) => Buffer.from(`winauto-vault/v1|${accountId}|${itemKey}`, 'utf8');

function checkKey(dataKey) {
  if (!Buffer.isBuffer(dataKey) || dataKey.length !== 32) throw new TypeError('数据钥匙要 32 字节');
}

export function seal(payload, { dataKey, keyId, accountId, itemKey }) {
  checkKey(dataKey);
  const iv = randomBytes(12);
  const body = deflateSync(Buffer.from(canonical(payload), 'utf8'), { level: 6 });
  const cipher = createCipheriv('aes-256-gcm', dataKey, iv);
  cipher.setAAD(aad(accountId, itemKey));
  const ct = Buffer.concat([cipher.update(body), cipher.final(), cipher.getAuthTag()]);
  return JSON.stringify({ v: 1, alg: 'A256GCM', kid: keyId, z: 1, iv: b64(iv), ct: b64(ct) });
}

export function unseal(data, { dataKey, keyId, accountId, itemKey }) {
  checkKey(dataKey);
  let env;
  try { env = JSON.parse(data); } catch { throw new Corrupt('JSON'); }
  if (!env || typeof env !== 'object' || env.v !== 1 || env.alg !== 'A256GCM') throw new Corrupt('不认识的格式');
  if (env.kid !== keyId) throw new KeyMismatch(String(env.kid));
  const iv = unb64(env.iv);
  const all = unb64(env.ct);
  if (iv.length !== 12 || all.length < 16) throw new Corrupt('长度');
  let body;
  try {
    const d = createDecipheriv('aes-256-gcm', dataKey, iv);
    d.setAAD(aad(accountId, itemKey));
    d.setAuthTag(all.subarray(all.length - 16));
    body = Buffer.concat([d.update(all.subarray(0, all.length - 16)), d.final()]);
    if (env.z) body = inflateSync(body);
    return JSON.parse(body.toString('utf8'));
  } catch (e) {
    throw new Corrupt(e?.code || e?.name || 'decrypt');
  }
}
