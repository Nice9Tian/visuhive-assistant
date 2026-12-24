// VHB1 4 MiB 分块 AES-256-GCM 加解密（供 mcp/ 与 web/server/ 共用，零外部依赖）。
// 帧布局（每帧总长 plainLen + 41 字节）：
//   0..4:  "VHB1"
//   4..8:  keyId (uint32be)
//   8..12: plainLen (uint32be, 0 <= plainLen <= 4_194_304)
//   12..13: flags (uint8, bit 0 = isLast ? 1 : 0, bits 1..7 = 0)
//   13..25: iv (12B random)
//   25..(25 + plainLen): AES-256-GCM ciphertext
//   (25 + plainLen)..(41 + plainLen): 16B GCM auth tag
// AAD (UTF-8): winauto-vault-blob/v1|${accountId}|${blobId}|${chunkIndex}|${plainLen}|${isLast ? 1 : 0}
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { Corrupt, KeyMismatch } from './crypto.mjs';

export { Corrupt, KeyMismatch };

export const VHB1_MAGIC = Buffer.from('VHB1', 'ascii');
export const CHUNK_PLAIN_BYTES = 4 * 1024 * 1024; // 4_194_304
export const FRAME_HEADER_BYTES = 13;
export const FRAME_IV_BYTES = 12;
export const FRAME_TAG_BYTES = 16;
export const FRAME_OVERHEAD_BYTES = 41; // 13 + 12 + 16
export const CHUNK_FRAME_BYTES = CHUNK_PLAIN_BYTES + FRAME_OVERHEAD_BYTES; // 4_194_345
export const MAX_FILE_BYTES = 512 * 1024 * 1024; // 512 MiB
export const MAX_ACCOUNT_BLOB_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB

export const BLOB_ID_RE = /^blob_[a-f0-9]{24,64}$/;

/**
 * 将 dataKey.keyId 归一化为 uint32：
 * - 若本身是 uint32 整数或十进制 uint32 字符串（如 1 / "1"），直接取其数值；
 * - 若是字符串型密钥编号（如 "dk_v1"），取 SHA-256 前 4 字节 uint32be。
 */
export function normalizeKeyIdUint32(keyId) {
  if (typeof keyId === 'number') {
    if (!Number.isInteger(keyId) || keyId < 0 || keyId > 0xffffffff) {
      throw new TypeError(`非法 keyId 数值：${keyId}`);
    }
    return keyId >>> 0;
  }
  if (typeof keyId === 'string') {
    const trimmed = keyId.trim();
    if (!trimmed) {
      throw new TypeError('keyId 不能为空。');
    }
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isInteger(num) && num >= 0 && num <= 0xffffffff) {
        return num >>> 0;
      }
    }
    return createHash('sha256').update(trimmed, 'utf8').digest().readUInt32BE(0);
  }
  throw new TypeError('keyId 必须是非空字符串或 uint32 整数。');
}

function checkDataKey(dataKey) {
  if (!(dataKey instanceof Uint8Array) || dataKey.length !== 32) {
    throw new TypeError('数据钥匙要 32 字节');
  }
}

function checkIdentity(accountId, blobId, chunkIndex) {
  if (typeof accountId !== 'string' || !accountId.trim()) {
    throw new TypeError('accountId 必须是非空字符串');
  }
  if (typeof blobId !== 'string' || !blobId.trim()) {
    throw new TypeError('blobId 必须是非空字符串');
  }
  if (typeof chunkIndex !== 'number' || !Number.isSafeInteger(chunkIndex) || chunkIndex < 0) {
    throw new TypeError(`chunkIndex 必须是非负整数：${chunkIndex}`);
  }
}

export function buildBlobChunkAad({ accountId, blobId, chunkIndex, plainLen, isLast }) {
  return Buffer.from(
    `winauto-vault-blob/v1|${accountId}|${blobId}|${chunkIndex}|${plainLen}|${isLast ? 1 : 0}`,
    'utf8',
  );
}

/** 计算给定明文总字节数所需的分块数（0 字节文件为 1 块，plainLen=0）。 */
export function computeChunkCount(totalPlainBytes) {
  if (
    typeof totalPlainBytes !== 'number'
    || !Number.isSafeInteger(totalPlainBytes)
    || totalPlainBytes < 0
    || totalPlainBytes > MAX_FILE_BYTES
  ) {
    throw new RangeError(`totalPlainBytes 超出范围（0..${MAX_FILE_BYTES}）：${totalPlainBytes}`);
  }
  return totalPlainBytes === 0 ? 1 : Math.ceil(totalPlainBytes / CHUNK_PLAIN_BYTES);
}

/** 计算给定明文总字节数对应的 VHB1 密文总字节数。 */
export function computeTotalEncBytes(totalPlainBytes) {
  const chunkCount = computeChunkCount(totalPlainBytes);
  return totalPlainBytes + chunkCount * FRAME_OVERHEAD_BYTES;
}

/** 计算第 chunkIndex 块期望的明文字节长度。 */
export function expectedChunkPlainLen(totalPlainBytes, chunkIndex, chunkCount = computeChunkCount(totalPlainBytes)) {
  if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= chunkCount) {
    throw new RangeError(`chunkIndex 越界：${chunkIndex}（总块数 ${chunkCount}）`);
  }
  if (chunkIndex < chunkCount - 1) return CHUNK_PLAIN_BYTES;
  if (totalPlainBytes === 0) return 0;
  return totalPlainBytes - (chunkCount - 1) * CHUNK_PLAIN_BYTES;
}

/** 解析并校验 13 字节 VHB1 帧头（不校验密文 Tag）。 */
export function parseBlobFrameHeader(buf) {
  const view = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (view.length < FRAME_HEADER_BYTES) {
    throw new Corrupt('frame-header-too-short');
  }
  if (
    view[0] !== VHB1_MAGIC[0]
    || view[1] !== VHB1_MAGIC[1]
    || view[2] !== VHB1_MAGIC[2]
    || view[3] !== VHB1_MAGIC[3]
  ) {
    throw new Corrupt('bad-magic');
  }
  const keyId = view.readUInt32BE(4);
  const plainLen = view.readUInt32BE(8);
  const flags = view.readUInt8(12);
  if (plainLen > CHUNK_PLAIN_BYTES) {
    throw new Corrupt('bad-plain-len');
  }
  if ((flags & ~1) !== 0) {
    throw new Corrupt('bad-flags');
  }
  return {
    keyId,
    plainLen,
    flags,
    isLast: (flags & 1) === 1,
    frameLen: plainLen + FRAME_OVERHEAD_BYTES,
  };
}

/** 将单个明文分块（0..4 MiB）封装为 VHB1 二进制密文帧。 */
export function sealBlobChunk(plainChunk, { dataKey, keyId, accountId, blobId, chunkIndex, isLast }) {
  checkDataKey(dataKey);
  checkIdentity(accountId, blobId, chunkIndex);
  if (typeof isLast !== 'boolean') {
    throw new TypeError('isLast 必须是布尔值');
  }
  const plain = Buffer.isBuffer(plainChunk)
    ? plainChunk
    : (plainChunk instanceof Uint8Array ? Buffer.from(plainChunk.buffer, plainChunk.byteOffset, plainChunk.byteLength) : null);
  if (!plain) {
    throw new TypeError('plainChunk 必须是 Buffer 或 Uint8Array');
  }
  if (plain.length > CHUNK_PLAIN_BYTES) {
    throw new RangeError(`plainChunk 长度超过 ${CHUNK_PLAIN_BYTES} 字节`);
  }

  const keyIdU32 = normalizeKeyIdUint32(keyId);
  const plainLen = plain.length;
  const flags = isLast ? 1 : 0;
  const iv = randomBytes(FRAME_IV_BYTES);
  const aad = buildBlobChunkAad({ accountId, blobId, chunkIndex, plainLen, isLast });

  const cipher = createCipheriv('aes-256-gcm', dataKey, iv);
  cipher.setAAD(aad);
  const ctPart1 = cipher.update(plain);
  const ctPart2 = cipher.final();
  const tag = cipher.getAuthTag();

  const frame = Buffer.allocUnsafe(FRAME_OVERHEAD_BYTES + plainLen);
  VHB1_MAGIC.copy(frame, 0);
  frame.writeUInt32BE(keyIdU32, 4);
  frame.writeUInt32BE(plainLen, 8);
  frame.writeUInt8(flags, 12);
  iv.copy(frame, 13);
  ctPart1.copy(frame, 25);
  ctPart2.copy(frame, 25 + ctPart1.length);
  tag.copy(frame, 25 + plainLen);
  return frame;
}

/**
 * 解封单个 VHB1 二进制密文帧：
 * ① 校验 magic === "VHB1"
 * ② 校验 keyId === expectedKeyId（否则抛 KeyMismatch）
 * ③ 校验 plainLen 与帧长吻合（否则抛 Corrupt）
 * ④ 若传入 isLast / expectedIsLast，校验帧头标志位吻合；用同一 AAD 解密并验证 GCM Tag（失败抛 Corrupt）
 */
export function unsealBlobChunk(
  frame,
  { dataKey, keyId, accountId, blobId, chunkIndex, isLast, expectedIsLast },
) {
  checkDataKey(dataKey);
  checkIdentity(accountId, blobId, chunkIndex);
  const buf = Buffer.isBuffer(frame)
    ? frame
    : (frame instanceof Uint8Array ? Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength) : null);
  if (!buf || buf.length < FRAME_OVERHEAD_BYTES) {
    throw new Corrupt('frame-too-short');
  }

  const header = parseBlobFrameHeader(buf);
  const expectedKeyIdU32 = normalizeKeyIdUint32(keyId);
  if (header.keyId !== expectedKeyIdU32) {
    throw new KeyMismatch(String(header.keyId));
  }
  if (buf.length !== header.frameLen) {
    throw new Corrupt('frame-length-mismatch');
  }

  const wantLast = expectedIsLast !== undefined ? expectedIsLast : isLast;
  if (wantLast !== undefined && header.isLast !== Boolean(wantLast)) {
    throw new Corrupt('last-flag-mismatch');
  }

  const iv = buf.subarray(13, 25);
  const ciphertext = buf.subarray(25, 25 + header.plainLen);
  const tag = buf.subarray(25 + header.plainLen, FRAME_OVERHEAD_BYTES + header.plainLen);
  const aad = buildBlobChunkAad({
    accountId,
    blobId,
    chunkIndex,
    plainLen: header.plainLen,
    isLast: header.isLast,
  });

  try {
    const decipher = createDecipheriv('aes-256-gcm', dataKey, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch (e) {
    throw new Corrupt(e?.code || e?.name || 'decrypt');
  }
}
