import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import {
  ASSISTANT_INSTRUCTIONS,
  FILES_MANIFEST_KEY,
  MAX_MEMORY_CONTENT_BYTES,
  MEMORY_ID_RE,
  MEMORY_MANIFEST_KEY,
} from '../index.mjs';
import { seedSample, startWorld } from './fakes.mjs';

let w;
beforeEach(async () => {
  w = await startWorld();
});
afterEach(() => w.close());

function seedMemorySample(world) {
  const entries = [
    {
      id: 'mem_000000000001',
      title: '用户画像',
      category: 'profile',
      tags: ['身份', '语言'],
      summary: '偏好简体中文与直接结论',
      pinned: true,
      createdAt: '2026-12-10T08:00:00.000Z',
      updatedAt: '2026-12-14T10:00:00.000Z',
    },
    {
      id: 'mem_000000000002',
      title: '编程偏好',
      category: 'preferences',
      tags: ['TypeScript', 'Node'],
      summary: '偏爱零外部依赖与严格单测',
      pinned: true,
      createdAt: '2026-12-11T09:00:00.000Z',
      updatedAt: '2026-12-15T02:00:00.000Z',
    },
    {
      id: 'mem_000000000003',
      title: 'VisuHive 项目背景',
      category: 'project',
      tags: ['VisuHive', '架构'],
      summary: '服务端托管密钥的落盘加密同步架构说明',
      pinned: false,
      createdAt: '2026-12-12T10:00:00.000Z',
      updatedAt: '2026-12-15T03:00:00.000Z',
    },
    {
      id: 'mem_000000000004',
      title: '旧日备忘',
      category: 'general',
      tags: ['杂项'],
      summary: '早期记录',
      pinned: false,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
  ];
  world.vault.seed(MEMORY_MANIFEST_KEY, {
    version: 1,
    updatedAt: '2026-12-15T03:00:00.000Z',
    entries,
  });
  world.vault.seed('mem_000000000001', {
    ...entries[0],
    content: '# 用户画像\n- 始终使用简体中文回答。\n- 结论先行，附带具体依据。',
  });
  world.vault.seed('mem_000000000002', {
    ...entries[1],
    content: '# 编程偏好\n- BFF 层使用 Node 24 零依赖实现。\n- 每次改动补齐单元测试。',
  });
  world.vault.seed('mem_000000000003', {
    ...entries[2],
    content: '# VisuHive\n使用 AES-256-GCM 服务端托管密钥的落盘加密。关键词：量子纠缠测试。',
  });
  world.vault.seed('mem_000000000004', {
    ...entries[3],
    content: '只是一条普通历史记录。',
  });
}

test('tools/list 暴露 4 个记忆工具与安全注解，静态 Token 模式自动隐藏，instructions 明确隔离引导', async () => {
  const res = await w.rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(res.status, 200);
  const byName = new Map(res.body.result.tools.map((t) => [t.name, t]));

  for (const name of ['visuhive_memory_list', 'visuhive_memory_read']) {
    assert.ok(byName.has(name), `应暴露 ${name}`);
    assert.equal(byName.get(name).annotations.readOnlyHint, true);
    assert.equal(byName.get(name).annotations.destructiveHint, false);
  }
  assert.ok(byName.has('visuhive_memory_write'));
  assert.equal(byName.get('visuhive_memory_write').annotations.readOnlyHint, false);
  assert.equal(byName.get('visuhive_memory_write').annotations.destructiveHint, false);

  assert.ok(byName.has('visuhive_memory_delete'));
  assert.equal(byName.get('visuhive_memory_delete').annotations.readOnlyHint, false);
  assert.equal(byName.get('visuhive_memory_delete').annotations.destructiveHint, true);

  assert.match(ASSISTANT_INSTRUCTIONS, /visuhive_memory_/);
  assert.match(ASSISTANT_INSTRUCTIONS, /不要将 AI 长期记忆混写入普通记事本/);

  const staticRes = await w.rpc(
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { key: w.staticToken, route: 'assistant' },
  );
  const staticNames = staticRes.body.result.tools.map((t) => t.name);
  for (const name of [
    'visuhive_memory_list',
    'visuhive_memory_read',
    'visuhive_memory_write',
    'visuhive_memory_delete',
  ]) {
    assert.ok(!staticNames.includes(name), `静态 Token 模式不应暴露 ${name}`);
  }
});

test('visuhive_memory_list：空状态、置顶优先+时间倒序排序、支持 category/tag/query/pinned_only 过滤', async () => {
  const empty = await w.call('visuhive_memory_list', {});
  assert.equal(empty.isError, false);
  assert.match(empty.text, /记忆空间当前为空/);

  seedMemorySample(w);

  const all = await w.call('visuhive_memory_list', {});
  assert.equal(all.isError, false);
  assert.match(all.text, /https:\/\/visuhive\.com\/ai-desk\/memory\/mem_000000000002/);
  // 排序：pinned 且更新较新 (0002) -> pinned 且更新较旧 (0001) -> 非 pinned 较新 (0003) -> 非 pinned 较旧 (0004)
  const i2 = all.text.indexOf('mem_000000000002');
  const i1 = all.text.indexOf('mem_000000000001');
  const i3 = all.text.indexOf('mem_000000000003');
  const i4 = all.text.indexOf('mem_000000000004');
  assert.ok(i2 > 0 && i2 < i1 && i1 < i3 && i3 < i4, '应按置顶优先、更新时间倒序排列');

  const byCat = await w.call('visuhive_memory_list', { category: 'PROJECT' });
  assert.equal(byCat.isError, false);
  assert.match(byCat.text, /mem_000000000003/);
  assert.doesNotMatch(byCat.text, /mem_000000000001/);

  const byTag = await w.call('visuhive_memory_list', { tag: 'typescript' });
  assert.equal(byTag.isError, false);
  assert.match(byTag.text, /mem_000000000002/);
  assert.doesNotMatch(byTag.text, /mem_000000000003/);

  const byQuery = await w.call('visuhive_memory_list', { query: '服务端托管密钥的落盘加密' });
  assert.equal(byQuery.isError, false);
  assert.match(byQuery.text, /VisuHive 项目背景/);
  assert.doesNotMatch(byQuery.text, /旧日备忘/);

  const pinnedOnly = await w.call('visuhive_memory_list', { pinned_only: true });
  assert.equal(pinnedOnly.isError, false);
  assert.match(pinnedOnly.text, /mem_000000000001/);
  assert.match(pinnedOnly.text, /mem_000000000002/);
  assert.doesNotMatch(pinnedOnly.text, /mem_000000000003/);
});

test('visuhive_memory_read：单条读取（id/title/重名消歧）、正文全文检索与全空启动引导模式', async () => {
  seedMemorySample(w);

  // 1. 按 id 读取
  const byId = await w.call('visuhive_memory_read', { id: 'mem_000000000001' });
  assert.equal(byId.isError, false);
  assert.match(byId.text, /始终使用简体中文回答/);
  assert.match(byId.text, /https:\/\/visuhive\.com\/ai-desk\/memory\/mem_000000000001/);

  // 2. 按唯一 title 读取
  const byTitle = await w.call('visuhive_memory_read', { title: '编程偏好' });
  assert.equal(byTitle.isError, false);
  assert.match(byTitle.text, /Node 24 零依赖实现/);

  // 3. 拦截非法 id（防越权读取 notebook.json / files.json）
  const badId = await w.call('visuhive_memory_read', { id: 'notebook.json' });
  assert.equal(badId.isError, true);
  assert.match(badId.text, /非法的记忆 id/);

  // 4. 全文检索（命中正文里的关键词）
  const searched = await w.call('visuhive_memory_read', { query: '量子纠缠测试' });
  assert.equal(searched.isError, false);
  assert.match(searched.text, /mem_000000000003/);
  assert.match(searched.text, /量子纠缠测试/);
  assert.match(searched.text, /https:\/\/visuhive\.com\/ai-desk\/memory\/mem_000000000003/);

  // 5. 全空启动引导模式：返回全部 pinned 完整正文 + 其余精简索引（不泄露非 pinned 正文）
  const boot = await w.call('visuhive_memory_read', {});
  assert.equal(boot.isError, false);
  assert.match(boot.text, /置顶核心记忆（共 2 条）/);
  assert.match(boot.text, /始终使用简体中文回答/);
  assert.match(boot.text, /Node 24 零依赖实现/);
  assert.match(boot.text, /其余记忆索引（共 2 条/);
  assert.match(boot.text, /mem_000000000003/);
  assert.match(boot.text, /mem_000000000004/);
  assert.doesNotMatch(boot.text, /量子纠缠测试/, '引导模式仅应包含非置顶记忆的索引，不应拉取其正文');

  // 6. 重名消歧：写入一条同名记忆后按 title 读取应返回消歧清单
  const dup = await w.call('visuhive_memory_write', {
    title: '用户画像',
    content: '另一份同名画像',
    category: 'work',
  });
  assert.equal(dup.isError, false);
  const ambig = await w.call('visuhive_memory_read', { title: '用户画像' });
  assert.equal(ambig.isError, true);
  assert.match(ambig.text, /有 2 条记忆都叫「用户画像」/);
  assert.match(ambig.text, /mem_000000000001/);
});

test('visuhive_memory_write：新建、覆盖、追加（按 id / 按唯一 title）、仅改元信息、并发 409 重试与参数校验', async () => {
  // 1. 参数校验
  const noTitle = await w.call('visuhive_memory_write', { content: '无标题' });
  assert.equal(noTitle.isError, true);
  assert.match(noTitle.text, /必须提供非空的 title/);

  const badMode = await w.call('visuhive_memory_write', { title: 'A', mode: 'patch' });
  assert.equal(badMode.isError, true);
  assert.match(badMode.text, /replace.*append|无效的写入模式/);

  const badId = await w.call('visuhive_memory_write', { id: 'doc_123456', title: '越权' });
  assert.equal(badId.isError, true);
  assert.match(badId.text, /非法的记忆 id/);

  const tooBig = await w.call('visuhive_memory_write', {
    title: '超大记忆',
    content: 'a'.repeat(MAX_MEMORY_CONTENT_BYTES + 1),
  });
  assert.equal(tooBig.isError, true);
  assert.match(tooBig.text, /超出上限/);

  // 2. 新建记忆
  const created = await w.call('visuhive_memory_write', {
    title: '工作习惯',
    content: '第一条习惯',
    category: 'preferences',
    tags: ['效率', ' 效率 ', 'AI', ''],
    summary: '个人工作流\n摘要',
    pinned: true,
  });
  assert.equal(created.isError, false);
  const idMatch = /id=(mem_[a-z0-9_-]+)/.exec(created.text);
  assert.ok(idMatch, `应返回合法 mem_ id，实际：${created.text}`);
  const memId = idMatch[1];
  assert.ok(MEMORY_ID_RE.test(memId));
  assert.match(created.text, new RegExp(`https://visuhive\\.com/ai-desk/memory/${memId}`));

  const stored = w.vault.read(memId);
  assert.equal(stored.title, '工作习惯');
  assert.equal(stored.content, '第一条习惯');
  assert.deepEqual(stored.tags, ['效率', 'AI']);
  assert.equal(stored.summary, '个人工作流 摘要');
  assert.equal(stored.pinned, true);

  // 3. 未传 id + mode='append' + 唯一命中 title -> 向已有记忆追加
  const appendedByTitle = await w.call('visuhive_memory_write', {
    title: '工作习惯',
    content: '第二条习惯',
    mode: 'append',
  });
  assert.equal(appendedByTitle.isError, false);
  assert.match(appendedByTitle.text, new RegExp(`id=${memId}`));
  assert.equal(w.vault.read(memId).content, '第一条习惯\n第二条习惯');

  // 4. 传入 id 仅修改元信息（不传 content）-> 保留正文不动
  const metaOnly = await w.call('visuhive_memory_write', {
    id: memId,
    pinned: false,
    tags: ['效率', '同步'],
    summary: '已取消置顶',
  });
  assert.equal(metaOnly.isError, false);
  const afterMeta = w.vault.read(memId);
  assert.equal(afterMeta.content, '第一条习惯\n第二条习惯');
  assert.equal(afterMeta.pinned, false);
  assert.deepEqual(afterMeta.tags, ['效率', '同步']);
  assert.equal(afterMeta.summary, '已取消置顶');

  // 5. 传入 id 覆盖正文 + 模拟 memory.json 首次写入 409 冲突自动重试
  let injectedConflict = false;
  w.vault.beforePut = (key) => {
    if (key === MEMORY_MANIFEST_KEY && !injectedConflict) {
      injectedConflict = true;
      const cur = w.vault.read(MEMORY_MANIFEST_KEY);
      w.vault.seed(MEMORY_MANIFEST_KEY, {
        ...cur,
        entries: [
          ...cur.entries,
          {
            id: 'mem_concurrent01',
            title: '并发新增记忆',
            category: 'general',
            tags: [],
            summary: '',
            pinned: false,
            createdAt: '2026-12-15T03:30:00.000Z',
            updatedAt: '2026-12-15T03:30:00.000Z',
          },
        ],
      });
    }
  };

  const replaced = await w.call('visuhive_memory_write', {
    id: memId,
    content: '全新覆盖内容',
    mode: 'replace',
    pinned: true,
  });
  assert.equal(replaced.isError, false);
  assert.equal(injectedConflict, true);
  assert.equal(w.vault.read(memId).content, '全新覆盖内容');
  const manifestAfter = w.vault.read(MEMORY_MANIFEST_KEY);
  assert.deepEqual(
    manifestAfter.entries.map((e) => e.id).sort(),
    [memId, 'mem_concurrent01'].sort(),
    '409 重试后并发写入的其他记忆条目应完整保留',
  );
});

test('visuhive_memory_delete：支持按 id 或唯一标题删除、先移清单再清 mem_<id>、遇 409 自动重试', async () => {
  seedMemorySample(w);

  // 模拟 memory.json 首次写入遇 409 冲突
  let injectedConflict = false;
  w.vault.beforePut = (key) => {
    if (key === MEMORY_MANIFEST_KEY && !injectedConflict) {
      injectedConflict = true;
      const cur = w.vault.read(MEMORY_MANIFEST_KEY);
      w.vault.seed(MEMORY_MANIFEST_KEY, {
        ...cur,
        entries: [
          ...cur.entries,
          {
            id: 'mem_concurrent02',
            title: '并发条目',
            category: 'general',
            tags: [],
            summary: '',
            pinned: false,
            createdAt: '2026-12-15T03:35:00.000Z',
            updatedAt: '2026-12-15T03:35:00.000Z',
          },
        ],
      });
    }
  };

  const del1 = await w.call('visuhive_memory_delete', { id: 'mem_000000000004' });
  assert.equal(del1.isError, false);
  assert.match(del1.text, /已删除记忆「旧日备忘」/);
  assert.equal(w.vault.read('mem_000000000004'), null, 'Vault 条目应已被墓碑清理');
  assert.equal(w.vault.items.get('mem_000000000004')?.deleted, true);

  const afterDel1 = w.vault.read(MEMORY_MANIFEST_KEY);
  assert.ok(!afterDel1.entries.some((e) => e.id === 'mem_000000000004'));
  assert.ok(afterDel1.entries.some((e) => e.id === 'mem_concurrent02'));

  // 按唯一标题删除；若底层条目已不存在（404）仍成功
  w.vault.items.delete('mem_000000000003');
  const del2 = await w.call('visuhive_memory_delete', { id: 'VisuHive 项目背景' });
  assert.equal(del2.isError, false);
  assert.match(del2.text, /已删除记忆「VisuHive 项目背景」/);

  // 删除不存在条目返回工具错误
  const missing = await w.call('visuhive_memory_delete', { id: 'mem_nonexistent' });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /没有找到记忆/);
});

test('严格隔离：记忆工具全流程绝不读写 notebook.json、doc_*、files.json 或任何 Blob 接口', async () => {
  seedSample(w);
  const blobId = `blob_${'a'.repeat(32)}`;
  w.vault.seedBlob(blobId, Buffer.from('binary-file'));
  w.vault.seed(FILES_MANIFEST_KEY, {
    version: 1,
    updatedAt: '2026-12-15T00:00:00.000Z',
    files: [
      {
        id: 'file_000000000001',
        blobId,
        title: '测试文件',
        fileName: 'test.bin',
        mimeType: 'application/octet-stream',
        size: 11,
        sha256: '0'.repeat(64),
        createdAt: '2026-12-15T00:00:00.000Z',
        updatedAt: '2026-12-15T00:00:00.000Z',
      },
    ],
  });

  const nbBefore = structuredClone(w.vault.read('notebook.json'));
  const nbVersionBefore = w.vault.items.get('notebook.json').version;
  const docBefore = structuredClone(w.vault.read('doc_d9bbdc'));
  const filesBefore = structuredClone(w.vault.read(FILES_MANIFEST_KEY));
  const filesVersionBefore = w.vault.items.get(FILES_MANIFEST_KEY).version;

  w.stats.vaultCalls.length = 0;

  const wr = await w.call('visuhive_memory_write', {
    title: '隔离测试记忆',
    content: '只应写入 memory.json 和 mem_*',
    pinned: true,
  });
  assert.equal(wr.isError, false);
  const memId = /id=(mem_[a-z0-9_-]+)/.exec(wr.text)[1];

  await w.call('visuhive_memory_list', {});
  await w.call('visuhive_memory_read', {});
  await w.call('visuhive_memory_read', { id: memId });
  await w.call('visuhive_memory_read', { query: '隔离测试' });
  await w.call('visuhive_memory_delete', { id: memId });

  // 验证所有 Vault 请求仅涉及 memory.json 和 mem_*
  assert.ok(w.stats.vaultCalls.length > 0);
  for (const call of w.stats.vaultCalls) {
    assert.match(call, /^(GET|PUT|DELETE) (memory\.json|mem_[a-z0-9_-]+)$/, `不应触碰非记忆键：${call}`);
  }

  // 验证记事本与文件数据丝毫未动
  assert.deepEqual(w.vault.read('notebook.json'), nbBefore);
  assert.equal(w.vault.items.get('notebook.json').version, nbVersionBefore);
  assert.deepEqual(w.vault.read('doc_d9bbdc'), docBefore);
  assert.deepEqual(w.vault.read(FILES_MANIFEST_KEY), filesBefore);
  assert.equal(w.vault.items.get(FILES_MANIFEST_KEY).version, filesVersionBefore);
  assert.equal(w.vault.blobs.has(blobId), true);
});
