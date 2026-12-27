import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { itemUrl } from '../index.mjs';
import { startWorld, seedSample } from './fakes.mjs';

let w;
beforeEach(async () => { w = await startWorld(); seedSample(w); });
afterEach(() => w.close());

test('tools/list：只暴露 6 个只读记事本工具 + visuhive_batch_write，下线旧单步写工具，并校验注解', async () => {
  const res = await w.rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(res.status, 200);
  const tools = res.body.result.tools;
  const byName = new Map(tools.map((t) => [t.name, t]));

  for (const name of [
    'visuhive_notebook_list',
    'visuhive_notebook_read',
    'visuhive_notebook_search',
    'visuhive_notebook_history',
    'visuhive_notebook_diff',
    'visuhive_notebook_recent_changes',
  ]) {
    assert.ok(byName.has(name), `缺少只读工具 ${name}`);
    assert.equal(byName.get(name).annotations.readOnlyHint, true, `${name} readOnlyHint`);
    assert.equal(byName.get(name).annotations.destructiveHint, false, `${name} destructiveHint`);
  }

  assert.ok(byName.has('visuhive_batch_write'), '应暴露统一 visuhive_batch_write');
  assert.equal(byName.get('visuhive_batch_write').annotations.readOnlyHint, false);
  assert.equal(byName.get('visuhive_batch_write').annotations.destructiveHint, true);

  for (const retired of [
    'visuhive_doc_write',
    'visuhive_doc_append',
    'visuhive_doc_create',
    'visuhive_table_set_cell',
    'visuhive_table_append_row',
  ]) {
    assert.ok(!byName.has(retired), `旧单步写工具 ${retired} 应已下线`);
  }
});

test('本地静态 Token 模式（sec_...）下记事本工具与记事本批量写入优雅隐藏不报错', async () => {
  const initRes = await w.rpc(
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { key: w.staticToken, route: 'assistant' },
  );
  assert.equal(initRes.status, 200);
  assert.equal(initRes.body.result.instructions, undefined);

  const listRes = await w.rpc(
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { key: w.staticToken, route: 'assistant' },
  );
  assert.equal(listRes.status, 200);
  const names = listRes.body.result.tools.map((t) => t.name);
  assert.ok(!names.includes('visuhive_notebook_list'));
  assert.ok(!names.includes('visuhive_notebook_read'));
  assert.ok(!names.includes('visuhive_notebook_search'));
  assert.ok(!names.includes('visuhive_notebook_history'));
  assert.ok(!names.includes('visuhive_notebook_diff'));
  assert.ok(!names.includes('visuhive_notebook_recent_changes'));
  assert.ok(!names.includes('visuhive_batch_write'));
});

test('visuhive_notebook_list：列 id、类型、名字、分组、权限、在线链接；保密和已删除不出现', async () => {
  const r = await w.call('visuhive_notebook_list', {});
  assert.equal(r.isError, false);
  assert.match(r.text, /\| table \| 表格 \| 表格 \| 表格 \| 读写 \| https:\/\/visuhive\.com\/ai-desk\/item\/table \|/);
  assert.match(r.text, /\| plan \| 计划表格 \| 计划表格 \| 表格 \| 读写 \| https:\/\/visuhive\.com\/ai-desk\/item\/plan \|/);
  assert.match(r.text, /\| notebook\.md \| Markdown 文档 \| 文档 \| MD \| 读写 \| https:\/\/visuhive\.com\/ai-desk\/item\/notebook\.md \|/);
  assert.match(r.text, /\| doc_ro0001 \| Markdown 文档 \| 规章 \| 工作 \| 只读 \| https:\/\/visuhive\.com\/ai-desk\/item\/doc_ro0001 \|/);
  assert.doesNotMatch(r.text, /doc_se0001|密码本|sheet_se01|工资|doc_gone01/);
});

test('visuhive_notebook_read：支持全文阅读、标题匹配以及 start_line / end_line 分段切片', async () => {
  // 文档全文与切片
  const docFull = await w.call('visuhive_notebook_read', { id: 'notebook.md' });
  assert.equal(docFull.isError, false);
  assert.match(docFull.text, /在线查看：https:\/\/visuhive\.com\/ai-desk\/item\/notebook\.md/);
  assert.match(docFull.text, /# 笔记\n\n第一段\n苹果三个\n第五行/);

  const docSlice = await w.call('visuhive_notebook_read', { id: 'notebook.md', start_line: 3, end_line: 4 });
  assert.equal(docSlice.isError, false);
  assert.match(docSlice.text, /在线查看：https:\/\/visuhive\.com\/ai-desk\/item\/notebook\.md/);
  assert.match(docSlice.text, /行范围：第 3–4 行（共 5 行）/);
  assert.ok(docSlice.text.endsWith('第一段\n苹果三个'));

  // 表格全文与按数据行切片（保留真实 1-based 行号）
  const tFull = await w.call('visuhive_notebook_read', { id: 'table' });
  assert.match(tFull.text, /在线查看：https:\/\/visuhive\.com\/ai-desk\/item\/table/);
  assert.match(tFull.text, /列：1=时间，2=项目，3=备注/);
  assert.match(tFull.text, /\| 2 \| 12-02 \| 写 \\\| 报告 \| 第一行<br>第二行 \|/);

  const tSlice = await w.call('visuhive_notebook_read', { id: 'table', start_line: 2, end_line: 3 });
  assert.equal(tSlice.isError, false);
  assert.match(tSlice.text, /行范围：第 2–3 行（共 3 行）/);
  assert.doesNotMatch(tSlice.text, /\| 1 \| 12-01/);
  assert.match(tSlice.text, /\| 2 \| 12-02 \| 写 \\\| 报告/);
  assert.match(tSlice.text, /\| 3 \| 12-03 \| 复盘 \| 晚间 \|/);

  // 标题查找与越界/非法区间校验
  const byTitle = await w.call('visuhive_notebook_read', { id: '规章' });
  assert.equal(byTitle.isError, false);
  assert.match(byTitle.text, /不许迟到/);

  const badRange = await w.call('visuhive_notebook_read', { id: 'notebook.md', start_line: 4, end_line: 2 });
  assert.equal(badRange.isError, true);
  assert.match(badRange.text, /end_line 不能小于 start_line/);

  const outOfRange = await w.call('visuhive_notebook_read', { id: 'notebook.md', start_line: 99 });
  assert.equal(outOfRange.isError, true);
  assert.match(outOfRange.text, /超出文档总行数/);
});

test('保密项隔离：未获批时精确点名 read 零正文泄露并发送审批申请，search 视同不存在且绝不向保险箱发正文 GET 请求', async () => {
  const r1 = await w.call('visuhive_notebook_read', { id: 'doc_se0001' });
  assert.equal(r1.isError, true);
  assert.match(r1.text, /该条目受保密保护.*发送临时读取申请/);
  assert.doesNotMatch(r1.text, /银行密码|苹果123/);

  const r2 = await w.call('visuhive_notebook_read', { id: '密码本' });
  assert.equal(r2.isError, true);
  assert.match(r2.text, /该条目受保密保护.*发送临时读取申请/);
  assert.doesNotMatch(r2.text, /银行密码|苹果123/);

  const s = await w.call('visuhive_notebook_search', { query: '苹果' });
  assert.equal(s.isError, false);
  assert.match(s.text, /notebook\.md/);
  assert.doesNotMatch(s.text, /doc_se0001|sheet_se01|银行|9000/);
  assert.ok(!w.stats.vaultCalls.includes('GET doc_se0001'));
  assert.ok(!w.stats.vaultCalls.includes('GET sheet_se01'));
});

test('visuhive_notebook_search：大小写不敏感、给行列号、空串报错、解不开的项跳过并提示', async () => {
  const t = await w.call('visuhive_notebook_search', { query: '报告' });
  assert.match(t.text, /「表格」（id=table） 第 2 行第 2 列（项目）：写 \| 报告/);

  const none = await w.call('visuhive_notebook_search', { query: '不存在的词' });
  assert.match(none.text, /没找到/);

  const empty = await w.call('visuhive_notebook_search', { query: '   ' });
  assert.equal(empty.isError, true);

  // 破坏一条密文的 kid，搜索应跳过该条并正常返回其它命中
  const it = w.vault.items.get('doc_ro0001');
  const env = JSON.parse(it.data);
  env.kid = 'dk_other';
  it.data = JSON.stringify(env);

  const readBad = await w.call('visuhive_notebook_read', { id: 'doc_ro0001' });
  assert.equal(readBad.isError, true);
  assert.match(readBad.text, /另一把钥匙/);

  const searchAfter = await w.call('visuhive_notebook_search', { query: '苹果' });
  assert.equal(searchAfter.isError, false);
  assert.match(searchAfter.text, /notebook\.md/);
  assert.match(searchAfter.text, /解不开，没搜：规章/);
});

test('访问凭证在保险箱返回 401 时自动触发 reauth() 重试一次', async () => {
  // 先发一次请求拿到缓存的 accessToken，然后把该 accessToken 吊销
  const first = await w.call('visuhive_notebook_list', {});
  assert.equal(first.isError, false);
  assert.equal(w.stats.resolves, 1);
  for (const tok of w.tokens.values()) tok.revoked = true;

  const second = await w.call('visuhive_notebook_read', { id: 'notebook.md' });
  assert.equal(second.isError, false);
  assert.match(second.text, /苹果三个/);
  assert.equal(w.stats.resolves, 2, '401 后应触发一次 reauth 重新向账号服务换证');
});

test('没有清单时清晰提示尚未同步', async () => {
  w.vault.items.delete('notebook.json');
  const r = await w.call('visuhive_notebook_list', {});
  assert.equal(r.isError, true);
  assert.match(r.text, /还没有同步/);
});

test('深链编码与 AIDESK_PUBLIC_BASE 覆盖（含普通 id、空格、中文与特殊字符）', async () => {
  const specialId = '学习 计划/2026#Q1';
  const encodedSpecial = encodeURIComponent(specialId);
  assert.equal(itemUrl('plan'), 'https://visuhive.com/ai-desk/item/plan');
  assert.equal(itemUrl(specialId), `https://visuhive.com/ai-desk/item/${encodedSpecial}`);
  assert.equal(itemUrl('plan', 'https://staging.visuhive.com/ai-desk///'), 'https://staging.visuhive.com/ai-desk/item/plan');

  const m = w.vault.read('notebook.json');
  m.items.push({ id: specialId, kind: 'doc', title: '中文计划', group: 'doc', access: 'write' });
  w.vault.seed('notebook.json', m);
  w.vault.seed(specialId, { text: '# 计划内容' });

  const prevBase = process.env.AIDESK_PUBLIC_BASE;
  process.env.AIDESK_PUBLIC_BASE = 'https://dev.visuhive.com/ai-desk/';
  try {
    const listRes = await w.call('visuhive_notebook_list', {});
    assert.equal(listRes.isError, false);
    assert.ok(listRes.text.includes(`https://dev.visuhive.com/ai-desk/item/${encodedSpecial}`));
    assert.ok(listRes.text.includes('https://dev.visuhive.com/ai-desk/item/plan'));

    const readRes = await w.call('visuhive_notebook_read', { id: specialId });
    assert.equal(readRes.isError, false);
    assert.ok(readRes.text.includes(`在线查看：https://dev.visuhive.com/ai-desk/item/${encodedSpecial}`));
  } finally {
    if (prevBase === undefined) delete process.env.AIDESK_PUBLIC_BASE;
    else process.env.AIDESK_PUBLIC_BASE = prevBase;
  }
});

test('归档隔离：list / search 默认隐藏已归档，支持 include_archived / archived_only，read 支持直接读非保密已归档项', async () => {
  const m = w.vault.read('notebook.json');
  m.items.push(
    {
      id: 'doc_arch01',
      kind: 'doc',
      title: '历史会议纪要',
      group: 'grp_a',
      access: 'write',
      archived: true,
      archived_at: '2026-12-20T08:00:00.000Z',
    },
    {
      id: 'doc_arch_sec',
      kind: 'doc',
      title: '保密归档日志',
      group: 'doc',
      access: 'secret',
      archived: true,
      archived_at: '2026-12-20T09:00:00.000Z',
    },
  );
  w.vault.seed('notebook.json', m);
  w.vault.seed('doc_arch01', { text: '# 历史会议\n归档专属关键词：星云计划' });
  w.vault.seed('doc_arch_sec', { text: '# 保密归档\n星云计划绝密' });

  // 1. 默认 list 隐藏已归档并在尾部给轻量提示，不暴露 secret 归档项
  const listDefault = await w.call('visuhive_notebook_list', {});
  assert.equal(listDefault.isError, false);
  assert.doesNotMatch(listDefault.text, /doc_arch01|历史会议纪要|doc_arch_sec|保密归档日志/);
  assert.match(listDefault.text, /另有 1 项在归档箱中.*include_archived=true.*archived_only=true/);

  // 2. include_archived=true 同时包含活跃与已归档，标注 [已归档] 与原分组，仍隐藏 secret
  const listAll = await w.call('visuhive_notebook_list', { include_archived: true });
  assert.equal(listAll.isError, false);
  assert.match(listAll.text, /\| doc_arch01 \| Markdown 文档 \| \[已归档\] 历史会议纪要 \| 工作 \| 读写 \|/);
  assert.match(listAll.text, /\| notebook\.md \|/);
  assert.doesNotMatch(listAll.text, /doc_arch_sec|保密归档日志/);

  // 3. archived_only=true 仅列归档箱（优先级高于 include_archived）
  const listOnly = await w.call('visuhive_notebook_list', { archived_only: true });
  assert.equal(listOnly.isError, false);
  assert.match(listOnly.text, /\| doc_arch01 \| Markdown 文档 \| \[已归档\] 历史会议纪要 \| 工作 \| 读写 \|/);
  assert.doesNotMatch(listOnly.text, /\| notebook\.md \|/);
  assert.doesNotMatch(listOnly.text, /doc_arch_sec|保密归档日志/);

  // 4. 默认 search 跳过已归档，且不读已归档条目密文
  const callsBefore = w.stats.vaultCalls.length;
  const searchDefault = await w.call('visuhive_notebook_search', { query: '星云计划' });
  assert.equal(searchDefault.isError, false);
  assert.match(searchDefault.text, /没找到「星云计划」/);
  assert.match(searchDefault.text, /已跳过归档箱中的 1 项/);
  const searchCalls = w.stats.vaultCalls.slice(callsBefore);
  assert.ok(!searchCalls.includes('GET doc_arch01'));
  assert.ok(!searchCalls.includes('GET doc_arch_sec'));

  // 5. include_archived=true / archived_only=true 搜索归档箱，仍隔离 secret
  const searchArch = await w.call('visuhive_notebook_search', { query: '星云计划', archived_only: true });
  assert.equal(searchArch.isError, false);
  assert.match(searchArch.text, /「历史会议纪要」（id=doc_arch01，\[已归档\]） 第 2 行：归档专属关键词：星云计划/);
  assert.doesNotMatch(searchArch.text, /doc_arch_sec|绝密/);

  // 6. read 按精确 id 允许直接读非 secret 已归档条目，并在头部注明 [已归档]
  const readArch = await w.call('visuhive_notebook_read', { id: 'doc_arch01' });
  assert.equal(readArch.isError, false);
  assert.match(readArch.text, /^\[已归档\] 「历史会议纪要」（id=doc_arch01，Markdown 文档，分组「工作」，读写）/);
  assert.match(readArch.text, /星云计划/);

  // secret 归档条目未获批时仍不可读且零正文泄露
  const readArchSec = await w.call('visuhive_notebook_read', { id: 'doc_arch_sec' });
  assert.equal(readArchSec.isError, true);
  assert.match(readArchSec.text, /该条目受保密保护.*发送临时读取申请/);
  assert.doesNotMatch(readArchSec.text, /绝密/);
  assert.ok(!w.stats.vaultCalls.includes('GET doc_arch_sec'));

  // 7. 同名标题时优先匹配活跃项，均归档或多活跃项时提示区分归档状态
  const m2 = w.vault.read('notebook.json');
  m2.items.push({
    id: 'doc_dup_arch',
    kind: 'doc',
    title: '文档',
    group: 'doc',
    access: 'write',
    archived: true,
    archived_at: '2026-12-21T00:00:00.000Z',
  });
  w.vault.seed('notebook.json', m2);
  w.vault.seed('doc_dup_arch', { text: '已归档同名' });
  const readPreferActive = await w.call('visuhive_notebook_read', { id: '文档' });
  assert.equal(readPreferActive.isError, false);
  assert.match(readPreferActive.text, /id=notebook\.md/);
});
