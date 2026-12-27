import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, test } from 'node:test';
import { FILES_MANIFEST_KEY } from '../index.mjs';
import { startWorld } from './fakes.mjs';

let w;
beforeEach(async () => {
  w = await startWorld();
});
afterEach(() => w.close());

function seedFilesSample(world) {
  const b1 = `blob_${'1'.repeat(32)}`;
  const b1Preview = `blob_${'2'.repeat(32)}`;
  const b2 = `blob_${'3'.repeat(32)}`;
  const buf1 = Buffer.from('fake pptx binary content');
  const buf1Prev = Buffer.from('%PDF-1.4 preview');
  const buf2 = Buffer.from('%PDF-1.4 report content');
  world.vault.seedBlob(b1, buf1);
  world.vault.seedBlob(b1Preview, buf1Prev);
  world.vault.seedBlob(b2, buf2);

  world.vault.seed(FILES_MANIFEST_KEY, {
    version: 1,
    updatedAt: '2026-12-14T12:00:00.000Z',
    files: [
      {
        id: 'file_000000000001',
        blobId: b1,
        title: '季度汇报 PPT',
        fileName: 'q4-slides.pptx',
        mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        size: buf1.length,
        sha256: createHash('sha256').update(buf1).digest('hex'),
        group: '汇报',
        summary: 'Q4 总结演示文稿',
        previewBlobId: b1Preview,
        createdAt: '2026-12-13T08:00:00.000Z',
        updatedAt: '2026-12-14T09:00:00.000Z',
      },
      {
        id: 'file_000000000002',
        blobId: b2,
        title: '架构设计白皮书',
        fileName: 'arch-v2.pdf',
        mimeType: 'application/pdf',
        size: buf2.length,
        sha256: createHash('sha256').update(buf2).digest('hex'),
        group: '技术',
        summary: 'Stage 1 存储方案',
        previewBlobId: null,
        createdAt: '2026-12-14T10:00:00.000Z',
        updatedAt: '2026-12-14T12:00:00.000Z',
      },
    ],
  });
  return { b1, b1Preview, b2 };
}

test('tools/list 暴露 visuhive_file_list 与 visuhive_file_delete 及安全注解，静态 Token 模式自动隐藏', async () => {
  const res = await w.rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(res.status, 200);
  const byName = new Map(res.body.result.tools.map((t) => [t.name, t]));

  assert.ok(byName.has('visuhive_file_list'));
  assert.equal(byName.get('visuhive_file_list').annotations.readOnlyHint, true);
  assert.equal(byName.get('visuhive_file_list').annotations.destructiveHint, false);

  assert.ok(byName.has('visuhive_file_delete'));
  assert.equal(byName.get('visuhive_file_delete').annotations.readOnlyHint, false);
  assert.equal(byName.get('visuhive_file_delete').annotations.destructiveHint, true);

  const staticRes = await w.rpc(
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { key: w.staticToken, route: 'assistant' },
  );
  const staticNames = staticRes.body.result.tools.map((t) => t.name);
  assert.ok(!staticNames.includes('visuhive_file_list'));
  assert.ok(!staticNames.includes('visuhive_file_delete'));
});

test('visuhive_file_list：空清单提示、按 updatedAt 倒序输出、支持 group/query 筛选与配额展示', async () => {
  // 空清单状态
  const emptyRes = await w.call('visuhive_file_list', {});
  assert.equal(emptyRes.isError, false);
  assert.match(emptyRes.text, /2\.00 GiB/);
  assert.match(emptyRes.text, /还没有上传任何文件/);

  seedFilesSample(w);

  // 全量倒序：arch-v2.pdf (12:00) 应在 q4-slides.pptx (09:00) 前面
  const all = await w.call('visuhive_file_list', {});
  assert.equal(all.isError, false);
  assert.match(all.text, /https:\/\/visuhive\.com\/ai-desk\/file\/file_000000000002/);
  assert.match(all.text, /https:\/\/visuhive\.com\/ai-desk\/file\/file_000000000001/);
  assert.ok(
    all.text.indexOf('file_000000000002') < all.text.indexOf('file_000000000001'),
    '应按 updatedAt 倒序排列',
  );
  assert.match(all.text, /共 3 个密文块文件/);

  // 按 group 筛选
  const byGroup = await w.call('visuhive_file_list', { group: '汇报' });
  assert.equal(byGroup.isError, false);
  assert.match(byGroup.text, /季度汇报 PPT/);
  assert.doesNotMatch(byGroup.text, /架构设计白皮书/);

  // 按 query 筛选
  const byQuery = await w.call('visuhive_file_list', { query: 'Stage 1' });
  assert.equal(byQuery.isError, false);
  assert.match(byQuery.text, /架构设计白皮书/);
  assert.doesNotMatch(byQuery.text, /季度汇报 PPT/);
});

test('visuhive_file_delete：支持按 id 或唯一标题删除、同步清理主 Blob 与 previewBlobId、遇 409 自动重读重试', async () => {
  const { b1, b1Preview, b2 } = seedFilesSample(w);

  // 模拟 files.json 首次写入遇到 409 并发冲突
  let injectedConflict = false;
  w.vault.beforePut = (key) => {
    if (key === FILES_MANIFEST_KEY && !injectedConflict) {
      injectedConflict = true;
      const cur = w.vault.read(FILES_MANIFEST_KEY);
      w.vault.seed(FILES_MANIFEST_KEY, {
        ...cur,
        files: [
          ...cur.files,
          {
            id: 'file_000000000003',
            blobId: `blob_${'9'.repeat(32)}`,
            title: '并发新增文件',
            fileName: 'concurrent.txt',
            mimeType: 'text/plain',
            size: 10,
            sha256: '0'.repeat(64),
            createdAt: '2026-12-14T13:00:00.000Z',
            updatedAt: '2026-12-14T13:00:00.000Z',
          },
        ],
      });
    }
  };

  // 按 id 删除含 previewBlobId 的 PPTX
  const del1 = await w.call('visuhive_file_delete', { id: 'file_000000000001' });
  assert.equal(del1.isError, false);
  assert.match(del1.text, /已删除文件「季度汇报 PPT」/);
  assert.equal(w.vault.blobs.has(b1), false, '主 blob 应已删除');
  assert.equal(w.vault.blobs.has(b1Preview), false, 'previewBlobId 应一并删除');
  assert.equal(w.vault.blobs.has(b2), true);

  // 并发新增的条目在 409 重试后被完整保留
  const after1 = w.vault.read(FILES_MANIFEST_KEY);
  assert.deepEqual(
    after1.files.map((f) => f.id).sort(),
    ['file_000000000002', 'file_000000000003'],
  );

  // 按唯一标题删除；若底层 blob 早已 404 也不报错
  w.vault.blobs.delete(b2);
  const del2 = await w.call('visuhive_file_delete', { id: '架构设计白皮书' });
  assert.equal(del2.isError, false);
  assert.match(del2.text, /已删除文件「架构设计白皮书」/);

  // 删除不存在的文件返回工具错误
  const missing = await w.call('visuhive_file_delete', { id: 'file_nonexistent' });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /没有这个文件/);
});

test('File Hub v2：protected 防删硬锁、external/internal 密钥对 secret 文件的分级隔离与 neco-linux 列表/缓存清理', async () => {
  const internalSecret = `mcpk_internal_${'i'.repeat(24)}`;
  w.secrets.set(internalSecret, { keyId: 'login_mcp_internal', keyName: 'Auto Assistant', keyTier: 'internal' });

  const bProt = `blob_${'a'.repeat(32)}`;
  const bSec = `blob_${'b'.repeat(32)}`;
  const bNecoCache = `blob_${'c'.repeat(32)}`;
  const bufProt = Buffer.from('protected pdf content');
  const bufSec = Buffer.from('top secret certificate');
  const bufNeco = Buffer.from('neco-linux local archive');
  const shaNeco = createHash('sha256').update(bufNeco).digest('hex');
  const refNeco = `${shaNeco.slice(0, 2)}/${shaNeco}`;

  w.vault.seedBlob(bProt, bufProt);
  w.vault.seedBlob(bSec, bufSec);
  w.vault.seedBlob(bNecoCache, bufNeco);

  w.vault.seed(FILES_MANIFEST_KEY, {
    version: 2,
    updatedAt: '2026-12-27T12:00:00.000Z',
    files: [
      {
        id: 'file_protected_01',
        backend: 'visuhive',
        sourceRef: null,
        blobId: bProt,
        rev: 2,
        protected: true,
        access: 'normal',
        cache: null,
        title: '受保护合同',
        fileName: 'contract.pdf',
        mimeType: 'application/pdf',
        size: bufProt.length,
        sha256: createHash('sha256').update(bufProt).digest('hex'),
        group: '法务',
        createdAt: '2026-12-27T08:00:00.000Z',
        updatedAt: '2026-12-27T10:00:00.000Z',
      },
      {
        id: 'file_secret_01',
        backend: 'visuhive',
        sourceRef: null,
        blobId: bSec,
        rev: 1,
        protected: false,
        access: 'secret',
        cache: null,
        title: '学位认证原件',
        fileName: 'degree.pdf',
        mimeType: 'application/pdf',
        size: bufSec.length,
        sha256: createHash('sha256').update(bufSec).digest('hex'),
        group: '証明書',
        createdAt: '2026-12-27T09:00:00.000Z',
        updatedAt: '2026-12-27T11:00:00.000Z',
      },
      {
        id: 'file_neco_01',
        backend: 'neco-linux',
        sourceRef: refNeco,
        blobId: null,
        rev: 1,
        protected: false,
        access: 'normal',
        cache: {
          state: 'resident',
          blobId: bNecoCache,
          cachedSha256: shaNeco,
          cachedAt: '2026-12-27T11:30:00.000Z',
          lastAccessedAt: '2026-12-27T11:30:00.000Z',
        },
        title: '本机归档包',
        fileName: 'archive.tar.gz',
        mimeType: 'application/gzip',
        size: bufNeco.length,
        sha256: shaNeco,
        group: '归档',
        createdAt: '2026-12-27T11:30:00.000Z',
        updatedAt: '2026-12-27T12:00:00.000Z',
      },
    ],
  });

  // 1. external 密钥：visuhive_file_list 隐藏 secret 文件，展示 neco-linux 与 🔒已保护
  const extList = await w.call('visuhive_file_list', {});
  assert.equal(extList.isError, false);
  assert.match(extList.text, /受保护合同/);
  assert.match(extList.text, /🔒已保护/);
  assert.match(extList.text, /本机归档包/);
  assert.match(extList.text, /neco-linux/);
  assert.doesNotMatch(extList.text, /学位认证原件/);
  assert.doesNotMatch(extList.text, /file_secret_01/);

  // 2. external 密钥禁止删除 secret 文件（按 id 或标题均被拒绝）
  const extDelSecById = await w.call('visuhive_file_delete', { id: 'file_secret_01' });
  assert.equal(extDelSecById.isError, true);
  assert.match(extDelSecById.text, /外部 MCP 密钥无权删除保密文件/);
  const extDelSecByTitle = await w.call('visuhive_file_delete', { id: '学位认证原件' });
  assert.equal(extDelSecByTitle.isError, true);
  assert.match(extDelSecByTitle.text, /外部 MCP 密钥无权删除保密文件/);
  assert.equal(w.vault.blobs.has(bSec), true);

  // 3. protected=true 无论 external 还是 internal 密钥一律硬拦
  const extDelProt = await w.call('visuhive_file_delete', { id: 'file_protected_01' });
  assert.equal(extDelProt.isError, true);
  assert.match(extDelProt.text, /防修改保护/);
  const intDelProt = await w.call('visuhive_file_delete', { id: 'file_protected_01' }, { key: internalSecret });
  assert.equal(intDelProt.isError, true);
  assert.match(intDelProt.text, /防修改保护/);
  assert.equal(w.vault.blobs.has(bProt), true);

  // 4. internal 密钥：正常列出 secret 文件（带 [保密] 标记），并可删除未保护的 secret 与 neco-linux 文件（同步清理 cache.blobId）
  const intList = await w.call('visuhive_file_list', {}, { key: internalSecret });
  assert.equal(intList.isError, false);
  assert.match(intList.text, /学位认证原件/);
  assert.match(intList.text, /\[保密\]/);
  assert.match(intList.text, /本机归档包/);

  const intDelSec = await w.call('visuhive_file_delete', { id: 'file_secret_01' }, { key: internalSecret });
  assert.equal(intDelSec.isError, false);
  assert.equal(w.vault.blobs.has(bSec), false);

  const intDelNeco = await w.call('visuhive_file_delete', { id: 'file_neco_01' }, { key: internalSecret });
  assert.equal(intDelNeco.isError, false);
  assert.equal(w.vault.blobs.has(bNecoCache), false, '删除 neco-linux 文件时应一并清理其 Vault cache.blobId');
});
