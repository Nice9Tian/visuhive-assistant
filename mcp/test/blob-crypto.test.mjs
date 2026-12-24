import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import {
  CHUNK_FRAME_BYTES,
  CHUNK_PLAIN_BYTES,
  Corrupt,
  FRAME_OVERHEAD_BYTES,
  KeyMismatch,
  MAX_ACCOUNT_BLOB_BYTES,
  MAX_FILE_BYTES,
  buildBlobChunkAad,
  computeChunkCount,
  computeTotalEncBytes,
  expectedChunkPlainLen,
  normalizeKeyIdUint32,
  parseBlobFrameHeader,
  sealBlobChunk,
  unsealBlobChunk,
} from '../blob-crypto.mjs';

test('VHB1 常量与块数/密文长度计算严格对齐契约', () => {
  assert.equal(CHUNK_PLAIN_BYTES, 4_194_304);
  assert.equal(FRAME_OVERHEAD_BYTES, 41);
  assert.equal(CHUNK_FRAME_BYTES, 4_194_345);
  assert.equal(MAX_FILE_BYTES, 512 * 1024 * 1024);
  assert.equal(MAX_ACCOUNT_BLOB_BYTES, 2 * 1024 * 1024 * 1024);

  assert.equal(computeChunkCount(0), 1);
  assert.equal(computeTotalEncBytes(0), 41);
  assert.equal(expectedChunkPlainLen(0, 0, 1), 0);

  assert.equal(computeChunkCount(CHUNK_PLAIN_BYTES), 1);
  assert.equal(computeTotalEncBytes(CHUNK_PLAIN_BYTES), CHUNK_FRAME_BYTES);
  assert.equal(computeChunkCount(CHUNK_PLAIN_BYTES + 1), 2);
  assert.equal(expectedChunkPlainLen(CHUNK_PLAIN_BYTES + 1, 0, 2), CHUNK_PLAIN_BYTES);
  assert.equal(expectedChunkPlainLen(CHUNK_PLAIN_BYTES + 1, 1, 2), 1);
  assert.equal(computeTotalEncBytes(CHUNK_PLAIN_BYTES + 1), CHUNK_FRAME_BYTES + 42);

  assert.throws(() => computeChunkCount(-1), RangeError);
  assert.throws(() => computeChunkCount(MAX_FILE_BYTES + 1), RangeError);
});

test('单块、0 字节与多块（> 4 MiB）VHB1 加解密往返一致，且帧头二进制布局精确', () => {
  const dataKey = randomBytes(32);
  const keyId = 42;
  const accountId = 'acc_blob_1';
  const blobId = `blob_${'a'.repeat(32)}`;

  // 0 字节文件（1 块，plainLen=0，帧长 41）
  const emptyFrame = sealBlobChunk(Buffer.alloc(0), {
    dataKey,
    keyId,
    accountId,
    blobId,
    chunkIndex: 0,
    isLast: true,
  });
  assert.equal(emptyFrame.length, 41);
  assert.equal(emptyFrame.subarray(0, 4).toString('ascii'), 'VHB1');
  assert.equal(emptyFrame.readUInt32BE(4), 42);
  assert.equal(emptyFrame.readUInt32BE(8), 0);
  assert.equal(emptyFrame.readUInt8(12), 1);
  const emptyPlain = unsealBlobChunk(emptyFrame, {
    dataKey,
    keyId,
    accountId,
    blobId,
    chunkIndex: 0,
    isLast: true,
  });
  assert.equal(emptyPlain.length, 0);

  // 多块文件：4 MiB + 12345 字节（2 块）
  const bigPlain = randomBytes(CHUNK_PLAIN_BYTES + 12345);
  const chunk0 = bigPlain.subarray(0, CHUNK_PLAIN_BYTES);
  const chunk1 = bigPlain.subarray(CHUNK_PLAIN_BYTES);

  const frame0 = sealBlobChunk(chunk0, { dataKey, keyId: 'dk_str_1', accountId, blobId, chunkIndex: 0, isLast: false });
  const frame1 = sealBlobChunk(chunk1, { dataKey, keyId: 'dk_str_1', accountId, blobId, chunkIndex: 1, isLast: true });
  assert.equal(frame0.length, CHUNK_FRAME_BYTES);
  assert.equal(frame1.length, 12345 + FRAME_OVERHEAD_BYTES);

  const hdr0 = parseBlobFrameHeader(frame0);
  assert.equal(hdr0.keyId, normalizeKeyIdUint32('dk_str_1'));
  assert.equal(hdr0.plainLen, CHUNK_PLAIN_BYTES);
  assert.equal(hdr0.isLast, false);
  const hdr1 = parseBlobFrameHeader(frame1);
  assert.equal(hdr1.plainLen, 12345);
  assert.equal(hdr1.isLast, true);

  const dec0 = unsealBlobChunk(frame0, { dataKey, keyId: 'dk_str_1', accountId, blobId, chunkIndex: 0, isLast: false });
  const dec1 = unsealBlobChunk(frame1, { dataKey, keyId: 'dk_str_1', accountId, blobId, chunkIndex: 1, isLast: true });
  assert.ok(Buffer.concat([dec0, dec1]).equals(bigPlain));
});

test('AAD 防重排、防截断、跨账号/跨 blob 替换、密钥不匹配与密文篡改全部被拒绝', () => {
  const dataKey = randomBytes(32);
  const ctx = {
    dataKey,
    keyId: 'dk_v1',
    accountId: 'acc_1',
    blobId: `blob_${'b'.repeat(32)}`,
    chunkIndex: 2,
    isLast: false,
  };
  const plain = Buffer.from('sensitive payload chunk #2 中文内容', 'utf8');
  const frame = sealBlobChunk(plain, ctx);

  // 验证 AAD 精确格式
  assert.equal(
    buildBlobChunkAad({
      accountId: ctx.accountId,
      blobId: ctx.blobId,
      chunkIndex: ctx.chunkIndex,
      plainLen: plain.length,
      isLast: false,
    }).toString('utf8'),
    `winauto-vault-blob/v1|acc_1|${ctx.blobId}|2|${plain.length}|0`,
  );

  // ① keyId 不一致 -> KeyMismatch
  assert.throws(() => unsealBlobChunk(frame, { ...ctx, keyId: 'dk_v2' }), KeyMismatch);

  // ② 换 accountId / blobId / chunkIndex（重排攻击）/ isLast（截断攻击） -> Corrupt
  assert.throws(() => unsealBlobChunk(frame, { ...ctx, accountId: 'acc_2' }), Corrupt);
  assert.throws(() => unsealBlobChunk(frame, { ...ctx, blobId: `blob_${'c'.repeat(32)}` }), Corrupt);
  assert.throws(() => unsealBlobChunk(frame, { ...ctx, chunkIndex: 1 }), Corrupt);
  assert.throws(() => unsealBlobChunk(frame, { ...ctx, isLast: true }), Corrupt);

  // ③ 篡改帧头 flags 位 -> AAD 不一致抛 Corrupt
  const flippedFlags = Buffer.from(frame);
  flippedFlags[12] = 1;
  assert.throws(() => unsealBlobChunk(flippedFlags, { ...ctx, isLast: true }), Corrupt);

  // ④ 篡改 magic -> Corrupt
  const badMagic = Buffer.from(frame);
  badMagic[0] = 0x58; // 'X'
  assert.throws(() => unsealBlobChunk(badMagic, ctx), Corrupt);

  // ⑤ 篡改密文或 GCM tag -> Corrupt
  const flippedCt = Buffer.from(frame);
  flippedCt[26] ^= 0x01;
  assert.throws(() => unsealBlobChunk(flippedCt, ctx), Corrupt);

  const flippedTag = Buffer.from(frame);
  flippedTag[flippedTag.length - 1] ^= 0x80;
  assert.throws(() => unsealBlobChunk(flippedTag, ctx), Corrupt);

  // ⑥ 帧长与 plainLen 不一致 -> Corrupt
  assert.throws(() => unsealBlobChunk(frame.subarray(0, frame.length - 1), ctx), Corrupt);
  assert.throws(() => unsealBlobChunk(Buffer.concat([frame, Buffer.from([0])]), ctx), Corrupt);

  // ⑦ 换了 dataKey 但同 keyId -> Corrupt
  assert.throws(() => unsealBlobChunk(frame, { ...ctx, dataKey: randomBytes(32) }), Corrupt);
});
