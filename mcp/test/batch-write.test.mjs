import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startWorld, seedSample, sampleManifest } from './fakes.mjs';

let w;
beforeEach(async () => { w = await startWorld(); seedSample(w); });
afterEach(() => w.close());

const puts = () => w.stats.vaultCalls.filter((c) => c.startsWith('PUT '));

test('端到端 HTTP JSON-RPC：需求示例 5 合 1 批量写入（doc_create + doc_append + doc_patch + table_update_row + table_append_rows）', async () => {
  const origManifest = sampleManifest();
  const r = await w.call('visuhive_batch_write', {
    operations: [
      {
        op: 'doc_create',
        group: '项目开发',
        title: 'visuhive-mcp.md',
        content: '# visuhive-mcp\n初始说明',
        ref_id: 'new_mcp_doc',
      },
      {
        op: 'doc_append',
        id: 'doc_d9bbdc',
        text: '### 3. MCP 统合\n已接入 visuhive-mcp',
      },
      {
        op: 'doc_patch',
        id: 'doc_c7a2da',
        heading: '## 活跃项目',
        old_text: '3. **自动化工具（日记代码）**',
        new_text: '3. **自动化工具（win_auto / 拟升级为 visuhive-assistant）**',
      },
      {
        op: 'table_update_row',
        id: 'plan',
        row: 2,
        cells: { '1': '进行中', '4': '见自动化工具-Issues.md' },
      },
      {
        op: 'table_append_rows',
        id: 'plan',
        rows: [
          ['待办', '任务A', '2026-12-12', '备注A'],
          ['待办', '任务B', '2026-12-12', '备注B'],
        ],
      },
    ],
  }, { route: 'all' });

  assert.equal(r.isError, false, r.text);
  assert.equal(r.structuredContent.total, 5);
  const newId = r.structuredContent.results[0].data.id;
  assert.match(newId, /^doc_[0-9a-f]{6}$/);

  // 校验每条写入结果均带规范深链
  assert.equal(r.structuredContent.results[0].data.url, `https://visuhive.com/ai-desk/item/${newId}`);
  assert.equal(r.structuredContent.results[1].data.url, 'https://visuhive.com/ai-desk/item/doc_d9bbdc');
  assert.equal(r.structuredContent.results[2].data.url, 'https://visuhive.com/ai-desk/item/doc_c7a2da');
  assert.equal(r.structuredContent.results[3].data.url, 'https://visuhive.com/ai-desk/item/plan');
  assert.equal(r.structuredContent.results[4].data.url, 'https://visuhive.com/ai-desk/item/plan');
  assert.ok(r.text.includes(`https://visuhive.com/ai-desk/item/${newId}`));
  assert.ok(r.text.includes('https://visuhive.com/ai-desk/item/doc_d9bbdc'));
  assert.ok(r.text.includes('https://visuhive.com/ai-desk/item/doc_c7a2da'));
  assert.ok(r.text.includes('https://visuhive.com/ai-desk/item/plan'));

  // 1. 新建文档内容与清单登记（update_time 保持原值不动）
  assert.deepEqual(w.vault.read(newId), { text: '# visuhive-mcp\n初始说明' });
  const m = w.vault.read('notebook.json');
  assert.equal(m.update_time, origManifest.update_time);
  assert.deepEqual(m.items.at(-1), {
    id: newId,
    kind: 'doc',
    title: 'visuhive-mcp.md',
    group: 'grp_dev',
    access: 'write',
  });

  // 2. doc_append 生效
  assert.match(w.vault.read('doc_d9bbdc').text, /### 2\. 公式渲染\n已修复\n\n### 3\. MCP 统合\n已接入 visuhive-mcp$/);

  // 3. doc_patch 仅替换「## 活跃项目」章节，不动「## 归档」里的同名行
  const overview = w.vault.read('doc_c7a2da').text;
  assert.match(overview, /## 活跃项目[\s\S]*3\. \*\*自动化工具（win_auto \/ 拟升级为 visuhive-assistant）\*\*/);
  assert.match(overview, /## 归档\n3\. \*\*自动化工具（日记代码）\*\*/);

  // 4. table_update_row + table_append_rows 归并为单次 PUT plan
  const plan = w.vault.read('plan');
  assert.deepEqual(plan.rows[1], ['进行中', '同步文档', '12-06', '见自动化工具-Issues.md']);
  assert.deepEqual(plan.rows.slice(2), [
    ['待办', '任务A', '2026-12-12', '备注A'],
    ['待办', '任务B', '2026-12-12', '备注B'],
  ]);
  assert.equal(puts().filter((c) => c === 'PUT plan').length, 1, '同 ID 多次表格操作必须归并为 1 次 vault.write');
  assert.equal(puts().at(-1), 'PUT notebook.json', '清单必须在新建文档落盘之后最后更新');
});

test('ref_id 同批引用 + 多次操作归并单次写入 + doc_write', async () => {
  const r = await w.call('visuhive_batch_write', {
    operations: [
      { op: 'doc_create', title: '联调记录', content: '# 联调\n状态：草稿', ref_id: 'draft_1' },
      { op: 'doc_append', id: 'draft_1', text: '## 结论\n通过' },
      { op: 'doc_patch', id: 'draft_1', old_text: '状态：草稿', new_text: '状态：已定稿' },
      { op: 'doc_write', id: 'notebook.md', content: '# 新版\n第一句' },
      { op: 'doc_patch', id: 'notebook.md', old_text: '第一句', new_text: '最终句' },
    ],
  });

  assert.equal(r.isError, false, r.text);
  const newId = r.structuredContent.results[0].data.id;
  assert.deepEqual(w.vault.read(newId), { text: '# 联调\n状态：已定稿\n\n## 结论\n通过' });
  assert.deepEqual(w.vault.read('notebook.md'), { text: '# 新版\n最终句' });

  // 每个文档在 Phase 2 严格只写 1 次
  assert.equal(puts().filter((c) => c === `PUT ${newId}`).length, 1);
  assert.equal(puts().filter((c) => c === 'PUT notebook.md').length, 1);
  assert.equal(puts().filter((c) => c === 'PUT notebook.json').length, 1);
});

test('Phase 1 任一项失败：整批拒绝且 vault.write 调用次数为 0（零落盘）', async () => {
  const beforeCalls = puts().length;
  const beforePlan = w.vault.read('plan');
  const beforeDoc = w.vault.read('doc_d9bbdc');
  const beforeManifest = w.vault.read('notebook.json');

  // 场景 A：前 3 项都合法，第 4 项 doc_patch 找不到 old_text
  const r1 = await w.call('visuhive_batch_write', {
    operations: [
      { op: 'doc_create', title: '不该落地', content: 'abc', ref_id: 'ghost' },
      { op: 'doc_append', id: 'doc_d9bbdc', text: '不该追加' },
      { op: 'table_append_rows', id: 'plan', rows: [['待办', '不该追加', '12-13', '']] },
      { op: 'doc_patch', id: 'notebook.md', old_text: '根本不存在的原文', new_text: 'x' },
    ],
  });
  assert.equal(r1.isError, true);
  assert.match(r1.text, /第 4 项 \(doc_patch\).*未找到 old_text/);
  assert.equal(puts().length, beforeCalls, 'Phase 1 失败期间绝对不能有任何 PUT');
  assert.deepEqual(w.vault.read('plan'), beforePlan);
  assert.deepEqual(w.vault.read('doc_d9bbdc'), beforeDoc);
  assert.deepEqual(w.vault.read('notebook.json'), beforeManifest);

  // 场景 B：只读文档拒绝，零落盘
  const r2 = await w.call('visuhive_batch_write', {
    operations: [
      { op: 'doc_append', id: 'doc_d9bbdc', text: 'x' },
      { op: 'doc_append', id: 'doc_ro0001', text: '偷改只读' },
    ],
  });
  assert.equal(r2.isError, true);
  assert.match(r2.text, /第 2 项 \(doc_append\).*只读/);
  assert.equal(puts().length, beforeCalls);

  // 场景 C：保密文档按不存在拒绝，零落盘且不读取保密项
  const r3 = await w.call('visuhive_batch_write', {
    operations: [
      { op: 'doc_append', id: 'doc_se0001', text: '偷改保密' },
    ],
  });
  assert.equal(r3.isError, true);
  assert.match(r3.text, /没有这一项/);
  assert.equal(puts().length, beforeCalls);
  assert.ok(!w.stats.vaultCalls.includes('GET doc_se0001'));
});

test('doc_patch 唯一性校验、heading 章节定位（忽略代码块内 #）与边界报错', async () => {
  // 未传 heading 时 doc_c7a2da 里有 2 处相同文本 -> 拒绝并提示匹配了 2 处
  const dup = await w.call('visuhive_batch_write', {
    operations: [
      { op: 'doc_patch', id: 'doc_c7a2da', old_text: '3. **自动化工具（日记代码）**', new_text: '新' },
    ],
  });
  assert.equal(dup.isError, true);
  assert.match(dup.text, /匹配了 2 处/);

  // 文档含代码块内的 # 注释，不应误判为 Markdown 标题
  w.vault.seed('notebook.md', {
    text: '# 章节A\n```python\n# 章节B\n```\ntarget\n\n# 章节B\ntarget',
  });
  const ok = await w.call('visuhive_batch_write', {
    operations: [
      { op: 'doc_patch', id: 'notebook.md', heading: '章节A', old_text: 'target', new_text: 'UPDATED_A' },
    ],
  });
  assert.equal(ok.isError, false, ok.text);
  assert.equal(
    w.vault.read('notebook.md').text,
    '# 章节A\n```python\n# 章节B\n```\nUPDATED_A\n\n# 章节B\ntarget',
  );
});

test('table_update_row 支持 where 定位与列名键，校验 plan 状态与唯一性', async () => {
  const ok = await w.call('visuhive_batch_write', {
    operations: [
      {
        op: 'table_update_row',
        id: 'plan',
        where: { 任务: '交房租' },
        cells: { 状态: '完成', 备注: '已转账' },
      },
    ],
  });
  assert.equal(ok.isError, false, ok.text);
  assert.deepEqual(w.vault.read('plan').rows[0], ['完成', '交房租', '12-05', '已转账']);

  // where 匹配多行报错
  w.vault.seed('plan', {
    cols: ['状态', '任务', '时间', '备注'],
    rows: [['待办', 'A', '12-01', ''], ['待办', 'B', '12-02', '']],
  });
  const multiWhere = await w.call('visuhive_batch_write', {
    operations: [{ op: 'table_update_row', id: 'plan', where: { '1': '待办' }, cells: { '4': 'x' } }],
  });
  assert.equal(multiWhere.isError, true);
  assert.match(multiWhere.text, /匹配了 2 行/);

  // 非法计划状态报错
  const badStatus = await w.call('visuhive_batch_write', {
    operations: [{ op: 'table_update_row', id: 'plan', row: 1, cells: { '1': '乱填状态' } }],
  });
  assert.equal(badStatus.isError, true);
  assert.match(badStatus.text, /只能填：待办、进行中、完成、取消/);

  // table_append_rows 列数越界报错
  const tooManyCols = await w.call('visuhive_batch_write', {
    operations: [{ op: 'table_append_rows', id: 'plan', rows: [['待办', 'x', '12-13', '备注', '多余列']] }],
  });
  assert.equal(tooManyCols.isError, true);
  assert.match(tooManyCols.text, /超过表格列数/);
});

test('首笔既有条目 409 冲突：自动整批重试一次，保留别的设备改动', async () => {
  let once = true;
  w.vault.beforePut = (key) => {
    if (key === 'table' && once) {
      once = false;
      const cur = w.vault.read('table');
      cur.rows.push(['12-04', '别的设备加的', '']);
      w.vault.seed('table', cur);
    }
  };

  const r = await w.call('visuhive_batch_write', {
    operations: [
      { op: 'table_append_rows', id: 'table', rows: [['12-05', '我加的']] },
    ],
  });
  assert.equal(r.isError, false, r.text);
  const rows = w.vault.read('table').rows;
  assert.deepEqual(rows.slice(-2), [['12-04', '别的设备加的', ''], ['12-05', '我加的', '']]);
  assert.equal(puts().filter((c) => c === 'PUT table').length, 2);
});

test('中途 409 冲突：对前面已提交的既有条目执行补偿回滚并报清晰错误', async () => {
  const origDoc = w.vault.read('notebook.md');
  w.vault.beforePut = (key) => {
    if (key === 'table') {
      const cur = w.vault.read('table');
      cur.rows.push(['12-99', '并发冲突行', '']);
      w.vault.seed('table', cur);
    }
  };

  const r = await w.call('visuhive_batch_write', {
    operations: [
      { op: 'doc_append', id: 'notebook.md', text: '应被回滚的追加' },
      { op: 'table_append_rows', id: 'table', rows: [['12-10', '触发冲突']] },
    ],
  });

  assert.equal(r.isError, true);
  assert.match(r.text, /写入「table」时遇到 409 并发冲突/);
  assert.match(r.text, /已补偿回滚 1 项：notebook\.md/);
  assert.deepEqual(w.vault.read('notebook.md'), origDoc, '已提交的 notebook.md 应已补偿回滚至原内容');
});

test('新建文档时 notebook.json 撞上 409：重读最新清单追加新文档，不丢并发改动且不动 update_time', async () => {
  let once = true;
  w.vault.beforePut = (key) => {
    if (key === 'notebook.json' && once) {
      once = false;
      const m = w.vault.read('notebook.json');
      m.update_time = '2026-12-13 00:00:00';
      m.items.push({ id: 'sheet_peer1', kind: 'sheet', title: '别处新建', group: 'sheet' });
      w.vault.seed('notebook.json', m);
    }
  };

  const r = await w.call('visuhive_batch_write', {
    operations: [
      { op: 'doc_create', title: '并发安全新文档', content: '# hi' },
    ],
  });
  assert.equal(r.isError, false, r.text);
  const newId = r.structuredContent.results[0].data.id;
  const latest = w.vault.read('notebook.json');
  assert.equal(latest.update_time, '2026-12-13 00:00:00', '保持最新清单 update_time 不变');
  assert.deepEqual(latest.items.slice(-2).map((i) => i.id), ['sheet_peer1', newId]);
});

test('路由隔离：/studio/<token> 不暴露 assistant 工具与记事本 batch 操作', async () => {
  const listRes = await w.rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { route: 'studio' });
  assert.equal(listRes.status, 200);
  const names = listRes.body.result.tools.map((t) => t.name);
  assert.ok(!names.includes('visuhive_notebook_list'));
  assert.ok(!names.includes('visuhive_batch_write'));
});

test('visuhive_batch_write：特殊字符 id 与 AIDESK_PUBLIC_BASE 自定义深链输出', async () => {
  const specialId = '周报 2026/第1期';
  const encoded = encodeURIComponent(specialId);
  const m = w.vault.read('notebook.json');
  m.items.push({ id: specialId, kind: 'doc', title: '特殊周报', group: 'doc', access: 'write' });
  w.vault.seed('notebook.json', m);
  w.vault.seed(specialId, { text: '# 周报\n初始行' });

  const prevBase = process.env.AIDESK_PUBLIC_BASE;
  process.env.AIDESK_PUBLIC_BASE = 'https://preview.visuhive.com/ai-desk/';
  try {
    const r = await w.call('visuhive_batch_write', {
      operations: [
        { op: 'doc_write', id: specialId, content: '# 周报\n更新后' },
      ],
    });
    assert.equal(r.isError, false, r.text);
    const expectedUrl = `https://preview.visuhive.com/ai-desk/item/${encoded}`;
    assert.equal(r.structuredContent.results[0].data.url, expectedUrl);
    assert.ok(r.text.includes(expectedUrl));
  } finally {
    if (prevBase === undefined) delete process.env.AIDESK_PUBLIC_BASE;
    else process.env.AIDESK_PUBLIC_BASE = prevBase;
  }
});

test('visuhive_batch_write 元数据 5 新 op：group_create + doc_create / item_move_group / item_rename / item_archive / item_unarchive 同批联动与 update_time 单调推进', async () => {
  // 设一个未来时间验证严格单调推进（+1000ms）
  const initM = w.vault.read('notebook.json');
  initM.update_time = '2099-05-01T10:00:00.000Z';
  w.vault.seed('notebook.json', initM);

  const r = await w.call('visuhive_batch_write', {
    operations: [
      { op: 'group_create', title: '历史归档专题' },
      { op: 'doc_create', title: '专题总览', content: '# 专题总览', group: '历史归档专题', ref_id: 'topic_doc' },
      { op: 'item_move_group', id: 'doc_d9bbdc', group: '历史归档专题' },
      { op: 'item_rename', id: 'doc_d9bbdc', new_title: '自动化工具-已归档整理' },
      { op: 'item_archive', id: 'doc_d9bbdc' },
    ],
  });

  assert.equal(r.isError, false, r.text);
  assert.equal(r.structuredContent.total, 5);
  const newGroupId = r.structuredContent.results[0].data.id;
  const newDocId = r.structuredContent.results[1].data.id;
  assert.match(newGroupId, /^group_[0-9a-f]{6}$/);
  assert.equal(r.structuredContent.results[2].data.url, 'https://visuhive.com/ai-desk/item/doc_d9bbdc');
  assert.equal(r.structuredContent.results[3].data.url, 'https://visuhive.com/ai-desk/item/doc_d9bbdc');
  assert.equal(r.structuredContent.results[4].data.url, 'https://visuhive.com/ai-desk/item/doc_d9bbdc');

  const m = w.vault.read('notebook.json');
  assert.equal(m.update_time, '2099-05-01T10:00:01.000Z', '原 update_time >= Date.now() 时必须严格推进 +1000ms');
  assert.ok(m.groups.some((g) => g.id === newGroupId && g.title === '历史归档专题'));
  const created = m.items.find((i) => i.id === newDocId);
  assert.equal(created.group, newGroupId);

  const archived = m.items.find((i) => i.id === 'doc_d9bbdc');
  assert.equal(archived.title, '自动化工具-已归档整理');
  assert.equal(archived.group, newGroupId, '归档必须保留原分组');
  assert.equal(archived.archived, true);
  assert.ok(typeof archived.archived_at === 'string' && archived.archived_at.length > 0);
  assert.ok(!(m.deleted || []).includes('doc_d9bbdc'), '归档绝不能写入 deleted');
  assert.ok(w.vault.read('doc_d9bbdc').text.includes('公式渲染'), '底层文档密文必须 100% 保留');

  // 幂等归档 + 取消归档恢复原分组
  const r2 = await w.call('visuhive_batch_write', {
    operations: [
      { op: 'item_archive', id: 'doc_d9bbdc' },
      { op: 'item_unarchive', id: 'doc_d9bbdc' },
    ],
  });
  assert.equal(r2.isError, false, r2.text);
  assert.equal(r2.structuredContent.results[0].data.already_archived, true);
  const m2 = w.vault.read('notebook.json');
  const restored = m2.items.find((i) => i.id === 'doc_d9bbdc');
  assert.equal('archived' in restored, false);
  assert.equal('archived_at' in restored, false);
  assert.equal(restored.group, newGroupId);

  // 原自定义分组被删除后，取消归档自动回退到 doc / sheet 默认组
  m2.items.find((i) => i.id === 'doc_d9bbdc').archived = true;
  m2.items.find((i) => i.id === 'doc_d9bbdc').archived_at = '2026-12-25T00:00:00.000Z';
  m2.groups = m2.groups.filter((g) => g.id !== newGroupId);
  m2.deleted_groups = [...(m2.deleted_groups || []), newGroupId];
  w.vault.seed('notebook.json', m2);

  const r3 = await w.call('visuhive_batch_write', {
    operations: [{ op: 'item_unarchive', id: 'doc_d9bbdc' }],
  });
  assert.equal(r3.isError, false, r3.text);
  const m3 = w.vault.read('notebook.json');
  assert.equal(m3.items.find((i) => i.id === 'doc_d9bbdc').group, 'doc');
});

test('visuhive_batch_write 元数据操作硬拦截：plan 防归档、read/secret 权限硬拒、非文件分组/非法标题与 Phase 1 零落盘', async () => {
  const putsBefore = puts().length;
  const manifestBefore = w.vault.read('notebook.json');

  // 1. plan 禁止归档（哪怕前面有合法操作也整批 0 落盘）
  const rPlan = await w.call('visuhive_batch_write', {
    operations: [
      { op: 'group_create', title: '不该落地分组' },
      { op: 'item_archive', id: 'plan' },
    ],
  });
  assert.equal(rPlan.isError, true);
  assert.match(rPlan.text, /plan.*禁止归档|计划表格.*禁止归档/);
  assert.equal(puts().length, putsBefore);
  assert.deepEqual(w.vault.read('notebook.json'), manifestBefore);

  // 2. read 条目所有写元数据 op 一律拒绝
  for (const op of [
    { op: 'item_archive', id: 'doc_ro0001' },
    { op: 'item_unarchive', id: 'doc_ro0001' },
    { op: 'item_move_group', id: 'doc_ro0001', group: 'doc' },
    { op: 'item_rename', id: 'doc_ro0001', new_title: '偷改只读' },
  ]) {
    const r = await w.call('visuhive_batch_write', { operations: [op] });
    assert.equal(r.isError, true);
    assert.match(r.text, /只读/);
  }

  // 3. secret 条目按不存在拒绝
  for (const op of [
    { op: 'item_archive', id: 'doc_se0001' },
    { op: 'item_move_group', id: 'doc_se0001', group: 'doc' },
    { op: 'item_rename', id: 'doc_se0001', new_title: '偷改保密' },
  ]) {
    const r = await w.call('visuhive_batch_write', { operations: [op] });
    assert.equal(r.isError, true);
    assert.match(r.text, /没有这一项/);
  }

  // 4. 禁止移入非文件分组 schedule / hub / agent，禁止空标题与 >40 字标题，禁止重复/非法内置分组
  const rBadGroup = await w.call('visuhive_batch_write', {
    operations: [{ op: 'item_move_group', id: 'notebook.md', group: 'schedule' }],
  });
  assert.equal(rBadGroup.isError, true);
  assert.match(rBadGroup.text, /非文件分组/);

  const rEmptyTitle = await w.call('visuhive_batch_write', {
    operations: [{ op: 'item_rename', id: 'notebook.md', new_title: '   ' }],
  });
  assert.equal(rEmptyTitle.isError, true);

  const rLongTitle = await w.call('visuhive_batch_write', {
    operations: [{ op: 'item_rename', id: 'notebook.md', new_title: '甲'.repeat(41) }],
  });
  assert.equal(rLongTitle.isError, true);
  assert.match(rLongTitle.text, /40/);

  const rDupGroup = await w.call('visuhive_batch_write', {
    operations: [{ op: 'group_create', title: '工作' }],
  });
  assert.equal(rDupGroup.isError, true);
  assert.match(rDupGroup.text, /已存在/);

  const rBuiltinGroupId = await w.call('visuhive_batch_write', {
    operations: [{ op: 'group_create', title: '伪装', id: 'schedule' }],
  });
  assert.equal(rBuiltinGroupId.isError, true);
  assert.match(rBuiltinGroupId.text, /内置保留/);

  assert.equal(puts().length, putsBefore);
  assert.deepEqual(w.vault.read('notebook.json'), manifestBefore);
});

test('visuhive_batch_write 元数据操作撞 409 Conflict：自动重读最新清单重演并推进 update_time', async () => {
  let once = true;
  w.vault.beforePut = (key) => {
    if (key === 'notebook.json' && once) {
      once = false;
      const m = w.vault.read('notebook.json');
      m.update_time = '2099-08-08T00:00:00.000Z';
      m.items.push({ id: 'doc_peer99', kind: 'doc', title: '别处并发新建', group: 'doc' });
      w.vault.seed('notebook.json', m);
    }
  };

  const r = await w.call('visuhive_batch_write', {
    operations: [
      { op: 'group_create', title: '并发专题' },
      { op: 'item_move_group', id: 'notebook.md', group: '并发专题' },
      { op: 'item_archive', id: 'notebook.md' },
    ],
  });

  assert.equal(r.isError, false, r.text);
  const latest = w.vault.read('notebook.json');
  assert.equal(latest.update_time, '2099-08-08T00:00:01.000Z');
  assert.ok(latest.items.some((i) => i.id === 'doc_peer99'), '并发改动不能丢失');
  const groupId = r.structuredContent.results[0].data.id;
  const doc = latest.items.find((i) => i.id === 'notebook.md');
  assert.equal(doc.group, groupId);
  assert.equal(doc.archived, true);
});
