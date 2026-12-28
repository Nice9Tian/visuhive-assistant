import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, test } from 'node:test';
import { FILES_MANIFEST_KEY, MAX_BATCH_FILE_UPDATES, visuhiveFileUpdateTool } from '../index.mjs';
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

test('tools/list 暴露 visuhive_file_list / visuhive_file_update / visuhive_file_delete 及安全注解，静态 Token 模式自动隐藏', async () => {
  const res = await w.rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(res.status, 200);
  const byName = new Map(res.body.result.tools.map((t) => [t.name, t]));

  assert.ok(byName.has('visuhive_file_list'));
  assert.equal(byName.get('visuhive_file_list').annotations.readOnlyHint, true);
  assert.equal(byName.get('visuhive_file_list').annotations.destructiveHint, false);

  assert.ok(byName.has('visuhive_file_update'));
  const updateTool = byName.get('visuhive_file_update');
  assert.equal(updateTool.annotations.readOnlyHint, false);
  assert.equal(updateTool.annotations.destructiveHint, false);
  assert.equal(updateTool.annotations.idempotentHint, true);
  assert.equal(updateTool.annotations.openWorldHint, false);
  // 确保嵌套对象 updates.items 显式声明 properties，避免裸 type:"object"
  assert.equal(updateTool.inputSchema.properties.updates.type, 'array');
  assert.equal(updateTool.inputSchema.properties.updates.maxItems, MAX_BATCH_FILE_UPDATES);
  assert.deepEqual(
    Object.keys(updateTool.inputSchema.properties.updates.items.properties).sort(),
    ['group', 'id', 'summary', 'title'],
  );
  assert.deepEqual(updateTool.inputSchema.properties.updates.items.required, ['id']);

  assert.ok(byName.has('visuhive_file_delete'));
  assert.equal(byName.get('visuhive_file_delete').annotations.readOnlyHint, false);
  assert.equal(byName.get('visuhive_file_delete').annotations.destructiveHint, true);

  const staticRes = await w.rpc(
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { key: w.staticToken, route: 'assistant' },
  );
  const staticNames = staticRes.body.result.tools.map((t) => t.name);
  assert.ok(!staticNames.includes('visuhive_file_list'));
  assert.ok(!staticNames.includes('visuhive_file_update'));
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

test('visuhive_file_update：单条修改 title/group/summary、传 "" 清空字段、长度截断与参数校验', async () => {
  const { b1, b1Preview } = seedFilesSample(w);

  // 1. 按 id 修改 title、group、summary，并校验超长截断（200 / 80 / 1000）
  const longTitle = `  ${'标'.repeat(210)}  `;
  const longGroup = `  ${'组'.repeat(90)}  `;
  const longSummary = `  ${'摘'.repeat(1020)}  `;
  const upd1 = await w.call('visuhive_file_update', {
    id: 'file_000000000001',
    title: longTitle,
    group: longGroup,
    summary: longSummary,
  });
  assert.equal(upd1.isError, false);
  assert.match(upd1.text, /file_000000000001/);
  assert.match(upd1.text, /https:\/\/visuhive\.com\/ai-desk\/file\/file_000000000001/);

  const after1 = w.vault.read(FILES_MANIFEST_KEY);
  const f1 = after1.files.find((f) => f.id === 'file_000000000001');
  assert.equal(f1.title.length, 200);
  assert.equal(f1.group.length, 80);
  assert.equal(f1.summary.length, 1000);
  assert.equal(f1.rev, 2, '缺省 rev=1 修改后应递增为 2');
  assert.notEqual(f1.updatedAt, '2026-12-14T09:00:00.000Z');
  assert.equal(f1.blobId, b1, '底层 blobId 不可被篡改');
  assert.equal(f1.previewBlobId, b1Preview, 'previewBlobId 应原样保留');

  // 2. 按唯一标题传 "" 清空 group 与 summary（应从对象中 delete 对应字段）
  const upd2 = await w.call('visuhive_file_update', {
    id: '架构设计白皮书',
    group: '',
    summary: '',
  });
  assert.equal(upd2.isError, false);
  assert.match(upd2.text, /group\(已清空\)/);
  assert.match(upd2.text, /summary\(已清空\)/);
  assert.match(upd2.text, /https:\/\/visuhive\.com\/ai-desk\/file\/file_000000000002/);

  const after2 = w.vault.read(FILES_MANIFEST_KEY);
  const f2 = after2.files.find((f) => f.id === 'file_000000000002');
  assert.equal(Object.prototype.hasOwnProperty.call(f2, 'group'), false, '传 "" 应 delete group 字段');
  assert.equal(Object.prototype.hasOwnProperty.call(f2, 'summary'), false, '传 "" 应 delete summary 字段');
  assert.equal(f2.rev, 2);

  // 3. 参数校验：缺少 id/updates、同时提供 id 与 updates、无任何变更字段、空标题、禁止字段均拒绝且零落盘
  let putCount = 0;
  w.vault.beforePut = () => {
    putCount += 1;
  };

  for (const badArgs of [
    {},
    { id: 'file_000000000002' },
    { id: 'file_000000000002', title: '   ' },
    {
      id: 'file_000000000001',
      summary: 'x',
      updates: [{ id: 'file_000000000002', summary: 'y' }],
    },
    { id: 'file_000000000002', summary: 'ok', protected: true },
    { id: 'file_000000000002', summary: 'ok', access: 'secret' },
    { id: 'file_000000000002', summary: 'ok', blobId: 'blob_00000000000000000000000000000000' },
  ]) {
    const res = await w.call('visuhive_file_update', badArgs);
    assert.equal(res.isError, true, `非法参数应拒绝: ${JSON.stringify(badArgs)}`);
  }
  assert.equal(putCount, 0, '参数校验失败不应触发任何 Vault 写入');
});

test('visuhive_file_update：protected 允许改/清 summary 但拒绝改 title/group（FILE_PROTECTED），secret 按 keyTier 隔离（SECRET_FORBIDDEN）', async () => {
  const internalSecret = `mcpk_internal_${'u'.repeat(24)}`;
  w.secrets.set(internalSecret, { keyId: 'login_mcp_internal', keyName: 'Auto Assistant', keyTier: 'internal' });

  const bProt = `blob_${'d'.repeat(32)}`;
  const bSec = `blob_${'e'.repeat(32)}`;
  const bProtSec = `blob_${'f'.repeat(32)}`;
  w.vault.seedBlob(bProt, Buffer.from('protected file'));
  w.vault.seedBlob(bSec, Buffer.from('secret file'));
  w.vault.seedBlob(bProtSec, Buffer.from('protected secret file'));

  w.vault.seed(FILES_MANIFEST_KEY, {
    version: 2,
    updatedAt: '2026-12-27T12:00:00.000Z',
    files: [
      {
        id: 'file_prot_norm',
        backend: 'visuhive',
        sourceRef: null,
        blobId: bProt,
        rev: 3,
        protected: true,
        access: 'normal',
        cache: null,
        title: '受保护文档',
        fileName: 'prot.pdf',
        mimeType: 'application/pdf',
        size: 14,
        sha256: '1'.repeat(64),
        group: '合同',
        summary: '旧摘要',
        createdAt: '2026-12-27T08:00:00.000Z',
        updatedAt: '2026-12-27T09:00:00.000Z',
      },
      {
        id: 'file_sec_open',
        backend: 'visuhive',
        sourceRef: null,
        blobId: bSec,
        rev: 1,
        protected: false,
        access: 'secret',
        cache: null,
        title: '机密备忘',
        fileName: 'memo.pdf',
        mimeType: 'application/pdf',
        size: 11,
        sha256: '2'.repeat(64),
        group: '私密',
        summary: '初始机密摘要',
        createdAt: '2026-12-27T08:00:00.000Z',
        updatedAt: '2026-12-27T09:00:00.000Z',
      },
      {
        id: 'file_prot_sec',
        backend: 'visuhive',
        sourceRef: null,
        blobId: bProtSec,
        rev: 4,
        protected: true,
        access: 'secret',
        cache: null,
        title: '受保护保密原件',
        fileName: 'cert.pdf',
        mimeType: 'application/pdf',
        size: 21,
        sha256: '3'.repeat(64),
        group: '证件',
        summary: '待清理的自动摘要',
        createdAt: '2026-12-27T08:00:00.000Z',
        updatedAt: '2026-12-27T09:00:00.000Z',
      },
    ],
  });

  // 1. protected 普通文件：允许改 summary 与清空 summary
  const okProtSum = await w.call('visuhive_file_update', {
    id: 'file_prot_norm',
    summary: '更新后的保护文件摘要',
  });
  assert.equal(okProtSum.isError, false);
  let curProt = w.vault.read(FILES_MANIFEST_KEY).files.find((f) => f.id === 'file_prot_norm');
  assert.equal(curProt.summary, '更新后的保护文件摘要');
  assert.equal(curProt.protected, true);
  assert.equal(curProt.rev, 4);

  const okProtClear = await w.call('visuhive_file_update', {
    id: 'file_prot_norm',
    summary: '',
  });
  assert.equal(okProtClear.isError, false);
  curProt = w.vault.read(FILES_MANIFEST_KEY).files.find((f) => f.id === 'file_prot_norm');
  assert.equal(Object.prototype.hasOwnProperty.call(curProt, 'summary'), false);
  assert.equal(curProt.rev, 5);

  // 2. protected 普通文件：拒绝修改 title 或 group（含清空 group），报错码 FILE_PROTECTED
  const badProtTitle = await w.call('visuhive_file_update', {
    id: 'file_prot_norm',
    title: '试图改名',
  });
  assert.equal(badProtTitle.isError, true);
  assert.match(badProtTitle.text, /防修改保护（protected），MCP 仅允许修改摘要（summary）/);

  const badProtGroup = await w.call('visuhive_file_update', {
    id: 'file_prot_norm',
    group: '',
    summary: '同时带摘要也不行',
  });
  assert.equal(badProtGroup.isError, true);
  assert.match(badProtGroup.text, /防修改保护（protected），MCP 仅允许修改摘要（summary）/);

  // 直接校验 ToolError.code === 'FILE_PROTECTED' 与 'SECRET_FORBIDDEN'
  const directVault = {
    read: async () => ({ exists: true, version: 1, payload: w.vault.read(FILES_MANIFEST_KEY) }),
    write: async () => { throw new Error('should not write'); },
  };
  await assert.rejects(
    () => visuhiveFileUpdateTool.handler(
      { id: 'file_prot_norm', title: '禁止' },
      { vault: directVault, auth: { keyTier: 'internal' } },
    ),
    (err) => err?.code === 'FILE_PROTECTED',
  );
  await assert.rejects(
    () => visuhiveFileUpdateTool.handler(
      { id: 'file_sec_open', summary: '禁止' },
      { vault: directVault, auth: { keyTier: 'external' } },
    ),
    (err) => err?.code === 'SECRET_FORBIDDEN',
  );

  // 3. external 密钥一律拦截 secret 文件（按 id 或按标题）
  const extSecById = await w.call('visuhive_file_update', {
    id: 'file_sec_open',
    summary: '外部修改',
  });
  assert.equal(extSecById.isError, true);
  assert.match(extSecById.text, /外部 MCP 密钥无权修改保密文件/);

  const extSecByTitle = await w.call('visuhive_file_update', {
    id: '受保护保密原件',
    summary: '',
  });
  assert.equal(extSecByTitle.isError, true);
  assert.match(extSecByTitle.text, /外部 MCP 密钥无权修改保密文件/);

  // 4. internal 密钥：未保护 secret 可改全部三字段；protected + secret 允许清空/修改 summary，仍拒绝改 title/group
  const intSecAll = await w.call(
    'visuhive_file_update',
    { id: 'file_sec_open', title: '机密备忘 v2', group: '归档私密', summary: '新机密摘要' },
    { key: internalSecret },
  );
  assert.equal(intSecAll.isError, false);
  const curSec = w.vault.read(FILES_MANIFEST_KEY).files.find((f) => f.id === 'file_sec_open');
  assert.equal(curSec.title, '机密备忘 v2');
  assert.equal(curSec.group, '归档私密');
  assert.equal(curSec.summary, '新机密摘要');
  assert.equal(curSec.access, 'secret');
  assert.equal(curSec.rev, 2);

  const intProtSecClear = await w.call(
    'visuhive_file_update',
    { id: 'file_prot_sec', summary: '' },
    { key: internalSecret },
  );
  assert.equal(intProtSecClear.isError, false);
  const curProtSec = w.vault.read(FILES_MANIFEST_KEY).files.find((f) => f.id === 'file_prot_sec');
  assert.equal(Object.prototype.hasOwnProperty.call(curProtSec, 'summary'), false);
  assert.equal(curProtSec.protected, true);
  assert.equal(curProtSec.access, 'secret');
  assert.equal(curProtSec.rev, 5);

  const intProtSecBadTitle = await w.call(
    'visuhive_file_update',
    { id: 'file_prot_sec', title: '尝试改受保护保密文件标题' },
    { key: internalSecret },
  );
  assert.equal(intProtSecBadTitle.isError, true);
  assert.match(intProtSecBadTitle.text, /防修改保护（protected）/);
});

test('visuhive_file_update：批量 updates 原子提交、部分失败整批回滚、重复 id 拒绝、超 500 条拒绝、大批量输出截断与 409 冲突重试', async () => {
  const internalSecret = `mcpk_internal_${'b'.repeat(24)}`;
  w.secrets.set(internalSecret, { keyId: 'login_mcp_internal', keyName: 'Auto Assistant', keyTier: 'internal' });

  // 构造 25 个文件（含 1 个 protected + secret 文件）
  const files = [];
  for (let i = 1; i <= 25; i += 1) {
    const id = `file_batch_${String(i).padStart(3, '0')}`;
    files.push({
      id,
      backend: 'visuhive',
      sourceRef: null,
      blobId: `blob_${String(i).padStart(32, '0')}`,
      rev: 1,
      protected: i === 25,
      access: i === 25 ? 'secret' : 'normal',
      cache: null,
      title: `批量文件 ${i}`,
      fileName: `f-${i}.pdf`,
      mimeType: 'application/pdf',
      size: 100 + i,
      sha256: String(i).padStart(64, '0'),
      group: '待整理',
      summary: `原始摘要 ${i}`,
      createdAt: '2026-12-27T08:00:00.000Z',
      updatedAt: '2026-12-27T09:00:00.000Z',
    });
  }
  w.vault.seed(FILES_MANIFEST_KEY, {
    version: 2,
    updatedAt: '2026-12-27T09:00:00.000Z',
    files,
  });

  let putCount = 0;
  w.vault.beforePut = (key) => {
    if (key === FILES_MANIFEST_KEY) putCount += 1;
  };

  // 1. 部分失败整批回滚（第 1 条合法，第 2 条触碰 protected 的 group）-> 0 次写入
  const rollbackRes = await w.call(
    'visuhive_file_update',
    {
      updates: [
        { id: 'file_batch_001', summary: '不该落盘' },
        { id: 'file_batch_025', group: '禁止改分组' },
      ],
    },
    { key: internalSecret },
  );
  assert.equal(rollbackRes.isError, true);
  assert.match(rollbackRes.text, /防修改保护/);
  assert.equal(putCount, 0, '部分失败必须整批不落盘');
  assert.equal(
    w.vault.read(FILES_MANIFEST_KEY).files.find((f) => f.id === 'file_batch_001').summary,
    '原始摘要 1',
  );

  // 2. 重复目标 id 拒绝（包含「按 id + 按唯一标题」解析到同一文件）
  const dupById = await w.call('visuhive_file_update', {
    updates: [
      { id: 'file_batch_001', summary: 'a' },
      { id: 'file_batch_001', summary: 'b' },
    ],
  });
  assert.equal(dupById.isError, true);
  assert.match(dupById.text, /重复的目标文件 id/);

  const dupByTitle = await w.call('visuhive_file_update', {
    updates: [
      { id: 'file_batch_002', summary: 'a' },
      { id: '批量文件 2', summary: 'b' },
    ],
  });
  assert.equal(dupByTitle.isError, true);
  assert.match(dupByTitle.text, /重复的目标文件 id/);
  assert.equal(putCount, 0);

  // 3. 空数组与超过 500 条拒绝
  const emptyBatch = await w.call('visuhive_file_update', { updates: [] });
  assert.equal(emptyBatch.isError, true);

  const overLimitUpdates = Array.from({ length: MAX_BATCH_FILE_UPDATES + 1 }, (_, i) => ({
    id: `file_fake_${i}`,
    summary: '',
  }));
  const overLimitRes = await w.call('visuhive_file_update', { updates: overLimitUpdates });
  assert.equal(overLimitRes.isError, true);
  assert.equal(putCount, 0);

  // 4. 小批量（<= 20 条）逐条列出全部 id、标题、变更字段与链接，不省略
  const smallBatchRes = await w.call('visuhive_file_update', {
    updates: [
      { id: 'file_batch_001', group: '精选' },
      { id: '批量文件 2', title: '批量文件 2（已改名）', summary: '新摘要 2' },
    ],
  });
  assert.equal(smallBatchRes.isError, false);
  assert.match(smallBatchRes.text, /已原子更新 2 个文件/);
  assert.match(smallBatchRes.text, /file_batch_001/);
  assert.match(smallBatchRes.text, /file_batch_002/);
  assert.match(smallBatchRes.text, /批量文件 2（已改名）/);
  assert.doesNotMatch(smallBatchRes.text, /已省略/);
  assert.equal(putCount, 1, '小批量更新应单次原子写入');

  // 5. 批量清空全部 25 条摘要（含受保护保密文件）+ 首次写入注入 409 冲突 -> 自动重读重试、保留并发新增文件、输出展示前 10 条并提示省略 15 条
  let injectedConflict = false;
  let successfulPuts = 0;
  w.vault.beforePut = (key) => {
    if (key !== FILES_MANIFEST_KEY) return;
    if (!injectedConflict) {
      injectedConflict = true;
      const cur = w.vault.read(FILES_MANIFEST_KEY);
      w.vault.seed(FILES_MANIFEST_KEY, {
        ...cur,
        files: [
          ...cur.files,
          {
            id: 'file_concurrent_999',
            backend: 'visuhive',
            sourceRef: null,
            blobId: `blob_${'9'.repeat(32)}`,
            rev: 1,
            protected: false,
            access: 'normal',
            cache: null,
            title: '并发新增文件',
            fileName: 'concurrent.pdf',
            mimeType: 'application/pdf',
            size: 50,
            sha256: '9'.repeat(64),
            summary: '并发写入摘要',
            createdAt: '2026-12-27T10:00:00.000Z',
            updatedAt: '2026-12-27T10:00:00.000Z',
          },
        ],
      });
    } else {
      successfulPuts += 1;
    }
  };

  const batch25Res = await w.call(
    'visuhive_file_update',
    {
      updates: files.map((f) => ({ id: f.id, summary: '' })),
    },
    { key: internalSecret },
  );
  assert.equal(batch25Res.isError, false);
  assert.equal(injectedConflict, true, '应触发 409 冲突并重试');
  assert.equal(successfulPuts, 1, '重试成功后整批只落盘 1 次');
  assert.match(batch25Res.text, /25 个文件/);
  assert.match(batch25Res.text, /前 10 条样例/);
  assert.match(batch25Res.text, /其余 15 条/);
  assert.match(batch25Res.text, /file_batch_001/);
  assert.match(batch25Res.text, /file_batch_010/);
  assert.doesNotMatch(batch25Res.text, /file_batch_011/);

  const finalManifest = w.vault.read(FILES_MANIFEST_KEY);
  assert.equal(finalManifest.files.length, 26, '并发新增文件在 409 重试后应被保留');
  for (let i = 1; i <= 25; i += 1) {
    const id = `file_batch_${String(i).padStart(3, '0')}`;
    const saved = finalManifest.files.find((f) => f.id === id);
    assert.equal(Object.prototype.hasOwnProperty.call(saved, 'summary'), false, `${id} 摘要应已清空`);
    assert.equal(saved.rev, i <= 2 ? 3 : 2, `${id} rev 应递增`);
  }
  const concurrentSaved = finalManifest.files.find((f) => f.id === 'file_concurrent_999');
  assert.equal(concurrentSaved.summary, '并发写入摘要');
});

test('P4 聊天临时附件保密锁对 internal 的列表与文件名盲搜同样生效', async () => {
  seedFilesSample(w);
  const manifest = w.vault.read(FILES_MANIFEST_KEY);
  Object.assign(manifest.files[0], { access: 'secret', assistantLocks: ['cloud-main:private'] });
  w.vault.seed(FILES_MANIFEST_KEY, manifest);
  w.secrets.get(w.secret).keyTier = 'internal';
  const result = await w.call('visuhive_file_list', { query: 'q4-slides' });
  assert.equal(result.isError, false);
  assert.doesNotMatch(result.text, /季度汇报|q4-slides|file_000000000001/);
});
