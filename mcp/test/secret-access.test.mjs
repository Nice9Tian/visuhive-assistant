import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  SECRET_ACCESS_KEY,
  SECRET_HISTORY_RETENTION_MS,
  SECRET_TICKET_TTL_MS,
  approveSecretAccessRequest,
  findActiveSecretTicket,
  loadSecretAccessLedger,
  pruneSecretAccessRecords,
  rejectSecretAccessRequest,
  requestSecretRead,
  revokeSecretAccessTicket,
  visuhiveNotebookReadTool,
} from '../index.mjs';
import { startWorld, seedSample } from './fakes.mjs';

let nowMs;
let w;

function makeDirectStore(world) {
  return {
    async read(key) {
      const it = world.vault.items.get(key);
      if (!it || it.deleted) {
        return { version: it?.version ?? 0, exists: false, payload: null };
      }
      return { version: it.version, exists: true, payload: world.vault.read(key) };
    },
    async write(key, baseVersion, payload) {
      const cur = world.vault.items.get(key);
      if ((cur?.version ?? 0) !== baseVersion) {
        const err = new Error('conflict');
        err.isConflict = true;
        throw err;
      }
      const version = world.vault.seed(key, payload);
      return { version };
    },
    isConflict: (err) => Boolean(err?.isConflict),
  };
}

beforeEach(async () => {
  nowMs = Date.parse('2026-12-26T00:00:00.000Z');
  w = await startWorld({ now: () => nowMs });
  seedSample(w);
});

afterEach(() => w.close());

test('未批准前精确点名 secret 条目零正文泄露，连续 5 次重复点名幂等合并为 1 张 pending 卡且不碰 notebook.json', async () => {
  const manifestBefore = structuredClone(w.vault.read('notebook.json'));
  const manifestVerBefore = w.vault.items.get('notebook.json').version;

  let firstReqId = null;
  for (let i = 0; i < 5; i += 1) {
    nowMs += 1000;
    const ref = i % 2 === 0 ? 'doc_se0001' : '密码本';
    const res = await w.call('visuhive_notebook_read', { id: ref });
    assert.equal(res.isError, true);
    assert.match(res.text, /该条目受保密保护，已向用户的 AI Desk（https:\/\/visuhive\.com\/ai-desk\/）发送临时读取申请（请求密钥：Gemini）/);
    assert.doesNotMatch(res.text, /银行密码|苹果123/);

    const ledger = w.vault.read(SECRET_ACCESS_KEY);
    assert.ok(ledger, '应写入加密 secret_access.json');
    assert.equal(ledger.format, 'vh-secret-access-v1');
    const pending = ledger.records.filter((r) => r.itemId === 'doc_se0001' && r.keyId === 'login_mcp_1');
    assert.equal(pending.length, 1, `第 ${i + 1} 次调用后应严格保持 1 张 pending 卡`);
    assert.equal(pending[0].status, 'pending');
    assert.equal(pending[0].itemTitle, '密码本');
    assert.equal(pending[0].itemKind, 'doc');
    assert.equal(pending[0].keyName, 'Gemini');
    if (firstReqId === null) firstReqId = pending[0].id;
    else assert.equal(pending[0].id, firstReqId, '重复申请应复用同一 pending 记录 id');
  }

  // 绝不发 GET doc_se0001，也不改写 notebook.json
  assert.ok(!w.stats.vaultCalls.includes('GET doc_se0001'));
  assert.equal(w.vault.items.get('notebook.json').version, manifestVerBefore);
  assert.deepEqual(w.vault.read('notebook.json'), manifestBefore);
});

test('同名 secret 条目防枚举：多个同名 secret 标题返回「没有这一项」且不创建申请卡', async () => {
  const m = w.vault.read('notebook.json');
  m.items.push({ id: 'doc_se0002', kind: 'doc', title: '密码本', group: 'doc', access: 'secret' });
  w.vault.seed('notebook.json', m);
  w.vault.seed('doc_se0002', { text: '第二份密码' });

  const r = await w.call('visuhive_notebook_read', { id: '密码本' });
  assert.equal(r.isError, true);
  assert.match(r.text, /没有这一项：密码本/);
  assert.equal(w.vault.read(SECRET_ACCESS_KEY), null);
  assert.ok(!w.stats.vaultCalls.includes('GET doc_se0001'));
  assert.ok(!w.stats.vaultCalls.includes('GET doc_se0002'));
});

test('Fail-Closed：缺失或空 keyId 时直接硬拒，不写 secret_access.json 且绝不放行正文', async () => {
  const manifest = w.vault.read('notebook.json');
  const calls = [];
  const fakeVault = {
    account: w.account,
    keyId: '',
    keyName: '',
    async read(key) {
      calls.push(`READ ${key}`);
      if (key === 'notebook.json') return { version: 1, exists: true, payload: manifest };
      throw new Error(`Unexpected read of ${key}`);
    },
    async write(key) {
      calls.push(`WRITE ${key}`);
      throw new Error(`Unexpected write of ${key}`);
    },
  };

  await assert.rejects(
    () => visuhiveNotebookReadTool.handler({ id: 'doc_se0001' }, { vault: fakeVault, now: () => nowMs }),
    (err) => {
      assert.equal(err.code, 'SECRET_LOCKED');
      assert.match(err.message, /缺少独立密钥标识/);
      return true;
    },
  );
  assert.deepEqual(calls, ['READ notebook.json']);
});

test('严格绑定 auth.keyId：批准 key_gemini 后 5 分钟内可分片多次只读，同账号 key_other（共用 dataKey.keyId）依然硬拒', async () => {
  // 注册两把同账号但不同 keyId 的 mcpk（底层共享同一把 dataKey.keyId = dk_test）
  const geminiSecret = `mcpk_${randomBytes(24).toString('base64url')}`;
  const otherSecret = `mcpk_${randomBytes(24).toString('base64url')}`;
  w.secrets.set(geminiSecret, { keyId: 'key_gemini', keyName: 'Gemini Web' });
  w.secrets.set(otherSecret, { keyId: 'key_other', keyName: 'Other Client' });

  // 写入多行保密文档与保密表格，验证 start_line / end_line 分片多次读取
  w.vault.seed('doc_se0001', {
    text: '第一行：银行账号\n第二行：卡号 6222\n第三行：支行名称\n第四行：备注信息',
  });
  w.vault.seed('sheet_se01', {
    cols: ['人', '工资'],
    rows: [
      ['张三', '苹果9000'],
      ['李四', '橘子12000'],
      ['王五', '香蕉15000'],
    ],
  });

  // 1. key_gemini 发起 doc_se0001 与 sheet_se01 读取申请
  const reqDoc = await w.call('visuhive_notebook_read', { id: 'doc_se0001' }, { key: geminiSecret });
  assert.equal(reqDoc.isError, true);
  assert.match(reqDoc.text, /请求密钥：Gemini Web/);

  const reqSheet = await w.call('visuhive_notebook_read', { id: 'sheet_se01' }, { key: geminiSecret });
  assert.equal(reqSheet.isError, true);

  // 2. 在账本中批准 key_gemini 的这两张请求
  const store = makeDirectStore(w);
  const ledgerBefore = w.vault.read(SECRET_ACCESS_KEY);
  const docRec = ledgerBefore.records.find((r) => r.itemId === 'doc_se0001' && r.keyId === 'key_gemini');
  const sheetRec = ledgerBefore.records.find((r) => r.itemId === 'sheet_se01' && r.keyId === 'key_gemini');
  assert.ok(docRec && sheetRec);

  await approveSecretAccessRequest(store, docRec.id, { now: () => nowMs });
  await approveSecretAccessRequest(store, sheetRec.id, { now: () => nowMs });

  // 3. 批准后 20 秒：key_gemini 可多次分片只读 doc 与 sheet，且头部标明剩余秒数
  nowMs += 20_000;
  const slice1 = await w.call('visuhive_notebook_read', { id: 'doc_se0001', start_line: 1, end_line: 2 }, { key: geminiSecret });
  assert.equal(slice1.isError, false);
  assert.match(slice1.text, /^\[保密 · 临时只读放行中（剩余 280 秒）\]/);
  assert.match(slice1.text, /第一行：银行账号\n第二行：卡号 6222/);
  assert.doesNotMatch(slice1.text, /第三行：支行名称/);

  const slice2 = await w.call('visuhive_notebook_read', { id: 'doc_se0001', start_line: 3, end_line: 4 }, { key: geminiSecret });
  assert.equal(slice2.isError, false);
  assert.match(slice2.text, /第三行：支行名称\n第四行：备注信息/);

  const sheetSlice = await w.call('visuhive_notebook_read', { id: 'sheet_se01', start_line: 2, end_line: 3 }, { key: geminiSecret });
  assert.equal(sheetSlice.isError, false);
  assert.match(sheetSlice.text, /^\[保密 · 临时只读放行中（剩余 280 秒）\]/);
  assert.match(sheetSlice.text, /李四.*橘子12000/);
  assert.match(sheetSlice.text, /王五.*香蕉15000/);
  assert.doesNotMatch(sheetSlice.text, /张三/);

  // 4. 关键安全断言：同一账号下共享同一个 dataKey.keyId 的 key_other 依然被硬拒！
  const callsBeforeOther = w.stats.vaultCalls.length;
  const otherRead = await w.call('visuhive_notebook_read', { id: 'doc_se0001' }, { key: otherSecret });
  assert.equal(otherRead.isError, true);
  assert.match(otherRead.text, /该条目受保密保护.*请求密钥：Other Client/);
  assert.doesNotMatch(otherRead.text, /银行账号|6222/);
  const otherVaultCalls = w.stats.vaultCalls.slice(callsBeforeOther);
  assert.ok(!otherVaultCalls.includes('GET doc_se0001'), '未获批的 key_other 绝不可读取密文正文');

  // 5. 票据生效期间，list / search / history / diff 依然 0 泄露 secret 条目
  for (const listArgs of [{}, { include_archived: true }, { archived_only: true }]) {
    const l = await w.call('visuhive_notebook_list', listArgs, { key: geminiSecret });
    assert.equal(l.isError, false);
    assert.doesNotMatch(l.text, /doc_se0001|密码本|sheet_se01|工资/);
  }

  const searchRes = await w.call('visuhive_notebook_search', { query: '银行账号' }, { key: geminiSecret });
  assert.equal(searchRes.isError, false);
  assert.match(searchRes.text, /没找到「银行账号」/);
  assert.doesNotMatch(searchRes.text, /doc_se0001|6222|第一行/);

  const histRes = await w.call('visuhive_notebook_history', { id: 'doc_se0001' }, { key: geminiSecret });
  assert.equal(histRes.isError, true);
  assert.match(histRes.text, /没有这一项/);

  const diffRes = await w.call('visuhive_notebook_diff', { id: 'doc_se0001', from_version: 1 }, { key: geminiSecret });
  assert.equal(diffRes.isError, true);
  assert.match(diffRes.text, /没有这一项/);

  // 6. 票据生效期间，key_gemini 调用 visuhive_batch_write 所有写操作对 secret 条目全部硬拒且 0 写入
  const writeOps = [
    { op: 'doc_write', id: 'doc_se0001', content: '篡改' },
    { op: 'doc_append', id: 'doc_se0001', text: '追加' },
    { op: 'doc_patch', id: 'doc_se0001', old_text: '银行账号', new_text: '被改' },
    { op: 'table_update_row', id: 'sheet_se01', row: 1, cells: { 工资: '0' } },
    { op: 'table_append_rows', id: 'sheet_se01', rows: [['黑客', '99999']] },
    { op: 'item_archive', id: 'doc_se0001' },
    { op: 'item_unarchive', id: 'doc_se0001' },
    { op: 'item_rename', id: 'doc_se0001', new_title: '偷改名' },
    { op: 'item_move_group', id: 'doc_se0001', group: 'grp_a' },
    { op: 'item_rollback', id: 'doc_se0001', target_version: 1 },
  ];
  const docVerBefore = w.vault.items.get('doc_se0001').version;
  const sheetVerBefore = w.vault.items.get('sheet_se01').version;
  for (const op of writeOps) {
    const wr = await w.call('visuhive_batch_write', { operations: [op] }, { key: geminiSecret });
    assert.equal(wr.isError, true, `${op.op} 应对 secret 硬拒`);
    assert.match(wr.text, /没有这一项/);
  }
  assert.equal(w.vault.items.get('doc_se0001').version, docVerBefore);
  assert.equal(w.vault.items.get('sheet_se01').version, sheetVerBefore);
});

test('超时（> 5 分钟）与立即锁回（revoke）后立即恢复拦截，拒绝后可重新发起申请', async () => {
  const store = makeDirectStore(w);

  // 1. 申请 -> 批准
  const r0 = await w.call('visuhive_notebook_read', { id: 'doc_se0001' });
  assert.equal(r0.isError, true);
  const req1 = w.vault.read(SECRET_ACCESS_KEY).records[0];
  await approveSecretAccessRequest(store, req1.id, { now: () => nowMs });

  // 2. 4 分 59 秒仍可读
  nowMs += SECRET_TICKET_TTL_MS - 1000;
  const okNearEnd = await w.call('visuhive_notebook_read', { id: 'doc_se0001' });
  assert.equal(okNearEnd.isError, false);
  assert.match(okNearEnd.text, /银行密码 苹果123/);

  // 3. 恰好达到 5 分钟（now >= expiresAt）：立即恢复拦截并生成新 pending 申请
  nowMs += 1000;
  const blockedAfterExpiry = await w.call('visuhive_notebook_read', { id: 'doc_se0001' });
  assert.equal(blockedAfterExpiry.isError, true);
  assert.match(blockedAfterExpiry.text, /该条目受保密保护.*发送临时读取申请/);
  assert.doesNotMatch(blockedAfterExpiry.text, /银行密码/);

  const req2 = w.vault.read(SECRET_ACCESS_KEY).records.find((r) => r.itemId === 'doc_se0001' && r.keyId === 'login_mcp_1');
  assert.equal(req2.status, 'pending');
  assert.notEqual(req2.id, req1.id, '过期后再次申请应生成新记录 id');

  // 4. 批准 req2 -> 可读 -> 立即 revoke 锁回 -> 立刻拦截
  await approveSecretAccessRequest(store, req2.id, { now: () => nowMs });
  const ok2 = await w.call('visuhive_notebook_read', { id: 'doc_se0001' });
  assert.equal(ok2.isError, false);

  await revokeSecretAccessTicket(store, req2.id, { now: () => nowMs });
  const blockedAfterRevoke = await w.call('visuhive_notebook_read', { id: 'doc_se0001' });
  assert.equal(blockedAfterRevoke.isError, true);
  assert.doesNotMatch(blockedAfterRevoke.text, /银行密码/);

  // 5. 拒绝后再申请应重新变为 pending
  const req3 = w.vault.read(SECRET_ACCESS_KEY).records.find((r) => r.itemId === 'doc_se0001' && r.keyId === 'login_mcp_1');
  assert.equal(req3.status, 'pending');
  await rejectSecretAccessRequest(store, req3.id, { now: () => nowMs });
  const { ledger: afterReject } = await loadSecretAccessLedger(store, nowMs);
  assert.equal(findActiveSecretTicket(afterReject, 'doc_se0001', 'login_mcp_1', nowMs), null);
  assert.equal(afterReject.records.find((r) => r.id === req3.id).status, 'rejected');
});

test('409 CAS 重试合并与 24 小时已终结历史自动清理 + 100 条上限', async () => {
  // 模拟写入 secret_access.json 时首次遇到并发 409（另一个 key 抢先写入）
  let injected = false;
  w.vault.beforePut = (key) => {
    if (key === SECRET_ACCESS_KEY && !injected) {
      injected = true;
      w.vault.seed(SECRET_ACCESS_KEY, {
        format: 'vh-secret-access-v1',
        updatedAt: nowMs,
        records: [
          {
            id: 'sreq_concurrent_other',
            itemId: 'sheet_se01',
            itemTitle: '工资',
            itemKind: 'sheet',
            keyId: 'key_concurrent',
            keyName: 'Concurrent Client',
            status: 'pending',
            requestedAt: nowMs,
            updatedAt: nowMs,
            approvedAt: null,
            expiresAt: null,
            revokedAt: null,
          },
        ],
      });
    }
  };

  const res = await w.call('visuhive_notebook_read', { id: 'doc_se0001' });
  assert.equal(res.isError, true);
  assert.match(res.text, /发送临时读取申请/);

  // 两条并发申请都完整保留
  const ledger = w.vault.read(SECRET_ACCESS_KEY);
  assert.equal(ledger.records.length, 2);
  assert.ok(ledger.records.some((r) => r.id === 'sreq_concurrent_other'));
  assert.ok(ledger.records.some((r) => r.itemId === 'doc_se0001' && r.keyId === 'login_mcp_1'));

  // 验证 24 小时过期历史清理 + 100 条上限（优先保留 pending 与活跃 approved）
  const oldTs = nowMs - SECRET_HISTORY_RETENTION_MS - 10_000;
  const freshTs = nowMs - 60_000;
  const synthetic = [
    { id: 'sreq_old_rej', itemId: 'i1', itemTitle: 't1', itemKind: 'doc', keyId: 'k1', keyName: 'K1', status: 'rejected', requestedAt: oldTs, updatedAt: oldTs, approvedAt: null, expiresAt: null, revokedAt: null },
    { id: 'sreq_old_rev', itemId: 'i2', itemTitle: 't2', itemKind: 'doc', keyId: 'k2', keyName: 'K2', status: 'revoked', requestedAt: oldTs, updatedAt: oldTs, approvedAt: oldTs, expiresAt: oldTs, revokedAt: oldTs },
    { id: 'sreq_old_exp', itemId: 'i3', itemTitle: 't3', itemKind: 'doc', keyId: 'k3', keyName: 'K3', status: 'approved', requestedAt: oldTs, updatedAt: oldTs, approvedAt: oldTs, expiresAt: oldTs + 1000, revokedAt: null },
    { id: 'sreq_keep_pending', itemId: 'i4', itemTitle: 't4', itemKind: 'doc', keyId: 'k4', keyName: 'K4', status: 'pending', requestedAt: oldTs, updatedAt: oldTs, approvedAt: null, expiresAt: null, revokedAt: null },
    { id: 'sreq_keep_active', itemId: 'i5', itemTitle: 't5', itemKind: 'doc', keyId: 'k5', keyName: 'K5', status: 'approved', requestedAt: freshTs, updatedAt: freshTs, approvedAt: freshTs, expiresAt: nowMs + 120_000, revokedAt: null },
  ];
  for (let i = 0; i < 120; i += 1) {
    synthetic.push({
      id: `sreq_hist_${i}`,
      itemId: `hist_item_${i}`,
      itemTitle: `H${i}`,
      itemKind: 'doc',
      keyId: 'k_hist',
      keyName: 'Hist',
      status: 'rejected',
      requestedAt: freshTs + i,
      updatedAt: freshTs + i,
      approvedAt: null,
      expiresAt: null,
      revokedAt: null,
    });
  }
  const pruned = pruneSecretAccessRecords(synthetic, nowMs);
  assert.equal(pruned.length, 100);
  assert.ok(!pruned.some((r) => r.id === 'sreq_old_rej'));
  assert.ok(!pruned.some((r) => r.id === 'sreq_old_rev'));
  assert.ok(!pruned.some((r) => r.id === 'sreq_old_exp'));
  assert.ok(pruned.some((r) => r.id === 'sreq_keep_pending'));
  assert.ok(pruned.some((r) => r.id === 'sreq_keep_active'));
});

test('并发竞争保护：requestSecretRead 写入前若另一端恰好已批准，绝不覆盖回 pending', async () => {
  const store = makeDirectStore(w);
  const first = await requestSecretRead(
    store,
    { itemId: 'doc_se0001', itemTitle: '密码本', itemKind: 'doc', keyId: 'login_mcp_1', keyName: 'Gemini' },
    { now: () => nowMs },
  );
  await approveSecretAccessRequest(store, first.record.id, { now: () => nowMs });

  const again = await requestSecretRead(
    store,
    { itemId: 'doc_se0001', itemTitle: '密码本', itemKind: 'doc', keyId: 'login_mcp_1', keyName: 'Gemini' },
    { now: () => nowMs },
  );
  assert.ok(again.activeTicket);
  assert.equal(again.activeTicket.status, 'approved');
});
