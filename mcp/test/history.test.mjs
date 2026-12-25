import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CHECKPOINT_INTERVAL,
  HISTORY_FORMAT,
  appendCommitToLedger,
  createEmptyLedger,
  historyKey,
  reconstructVersion,
  seal,
  unseal,
} from '../index.mjs';
import { startWorld, seedSample } from './fakes.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VH_ACCOUNT_DIR = path.resolve(HERE, '../../windows/extension/visuhive_account');

function findPython() {
  const candidates = [
    process.env.WINAUTO_PYTHON,
    path.join(os.homedir(), '.venvs', 'visuhive-assistant', 'bin', 'python'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'WinAuto', 'venv', 'Scripts', 'python.exe'),
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

const PY = findPython();

let w;
beforeEach(async () => {
  w = await startWorld({ perMinute: 500 });
  seedSample(w);
});
afterEach(() => w.close());

test('核心回归：连续 65 次写入突破 Vault 50 版裁剪后，第 1/15/21 版仍可 100% 逐字无损 Diff 与回滚', async () => {
  // 创建新文档（version 1）
  const v1Text = [
    '# 项目路线图',
    '',
    '## 阶段 1',
    '- 初始基线内容 alpha',
    '- 保留行 A',
    '- 保留行 B',
    '- 结尾标记',
  ].join('\n');

  const createRes = await w.call('visuhive_batch_write', {
    operations: [
      { op: 'doc_create', title: '路线图', content: v1Text, summary: '初始化项目路线图' },
    ],
  });
  assert.equal(createRes.isError, false, createRes.text);
  const docId = createRes.structuredContent.results[0].data.id;

  const expectedByVersion = new Map();
  expectedByVersion.set(1, v1Text);

  // 连续再写入 64 次局部修改，总计达到 65 版（超出 Vault 50 版上限）
  for (let ver = 2; ver <= 65; ver += 1) {
    const prevMarker = ver === 2 ? '初始基线内容 alpha' : `迭代进度 step-${ver - 1}`;
    const nextMarker = `迭代进度 step-${ver}`;
    const explicitSummary = ver % 10 === 0 ? `里程碑第 ${ver} 版检查点` : undefined;
    const patchRes = await w.call('visuhive_batch_write', {
      operations: [
        {
          op: 'doc_patch',
          id: docId,
          old_text: prevMarker,
          new_text: nextMarker,
          ...(explicitSummary ? { summary: explicitSummary } : {}),
        },
      ],
    });
    assert.equal(patchRes.isError, false, `v${ver} failed: ${patchRes.text}`);
    expectedByVersion.set(ver, w.vault.read(docId).text);
  }

  // 1. 验证 Fake Vault 确实严格只保留了最近 50 版（v1..v15 均已被 Vault 裁剪，直接查 Vault 返回 404）
  const rawVaultVersions = w.vault.itemVersions.get(docId);
  assert.equal(rawVaultVersions.length, 50, 'Fake Vault 必须严格只保留最近 50 版');
  assert.equal(rawVaultVersions[0].version, 16, 'Vault 最早保留版应为 v16');
  assert.equal(rawVaultVersions.at(-1).version, 65, 'Vault 最新版应为 v65');

  // 确认 hist_<id> 未写入 notebook.json
  const manifest = w.vault.read('notebook.json');
  assert.ok(!manifest.items.some((i) => String(i.id).startsWith('hist_')), 'hist_<id> 绝不可写入 notebook.json');

  // 确认 hist_<id> 采用 Checkpoint + Delta 混合存储而非全部全量快照
  const ledger = w.vault.read(historyKey(docId));
  assert.equal(ledger.format, HISTORY_FORMAT);
  assert.equal(ledger.commits.length, 65);
  assert.ok(ledger.commits.some((c) => c.mode === 'checkpoint'));
  assert.ok(ledger.commits.some((c) => c.mode === 'delta'));

  // 2. visuhive_notebook_history 可完整列出全部 65 版及显式/自动摘要
  const histRes = await w.call('visuhive_notebook_history', { id: docId, limit: 100 });
  assert.equal(histRes.isError, false, histRes.text);
  assert.match(histRes.text, /\| v65 \|/);
  assert.match(histRes.text, /\| v21 \|/);
  assert.match(histRes.text, /\| v15 \|/);
  assert.match(histRes.text, /\| v1 \|.*初始化项目路线图/);
  assert.match(histRes.text, /里程碑第 20 版检查点/);
  assert.match(histRes.text, /在线 MCP · Gemini/);

  // 3. visuhive_notebook_diff 跨越已裁剪的 v1 → v65（以及 v15 → v21、默认 HEAD）
  const diff1To65 = await w.call('visuhive_notebook_diff', {
    id: docId,
    from_version: 1,
    to_version: 65,
  });
  assert.equal(diff1To65.isError, false, diff1To65.text);
  assert.match(diff1To65.text, /--- v1\n\+\+\+ v65/);
  assert.match(diff1To65.text, /-.*初始基线内容 alpha/);
  assert.match(diff1To65.text, /\+.*迭代进度 step-65/);

  const diff15To21 = await w.call('visuhive_notebook_diff', {
    id: docId,
    from_version: 15,
    to_version: 21,
  });
  assert.equal(diff15To21.isError, false, diff15To21.text);
  assert.match(diff15To21.text, /-.*迭代进度 step-15/);
  assert.match(diff15To21.text, /\+.*迭代进度 step-21/);

  const diffHead = await w.call('visuhive_notebook_diff', { id: docId, from_version: 1 });
  assert.equal(diffHead.isError, false, diffHead.text);
  assert.match(diffHead.text, /对比版本：v1 → v65/);

  // 4. item_rollback 逐字无损回滚到已被 Vault 裁掉的 v1、v15、v21
  for (const targetVer of [1, 15, 21]) {
    const rb = await w.call('visuhive_batch_write', {
      operations: [{ op: 'item_rollback', id: docId, target_version: targetVer }],
    });
    assert.equal(rb.isError, false, `rollback v${targetVer} failed: ${rb.text}`);
    assert.match(rb.text, new RegExp(`https://visuhive\\.com/ai-desk/item/${docId}`));
    assert.equal(
      w.vault.read(docId).text,
      expectedByVersion.get(targetVer),
      `回滚到 v${targetVer} 必须 100% 逐字无损一致`,
    );
  }

  // 验证回滚提交本身也记入了历史摘要
  const histAfter = await w.call('visuhive_notebook_history', { id: docId, limit: 5 });
  assert.match(histAfter.text, /回滚至第 21 版/);
  assert.match(histAfter.text, /回滚至第 15 版/);
  assert.match(histAfter.text, /回滚至第 1 版/);
});

test('表格 65 次连续修改：行列单元格 Diff 与超 50 版无损回滚', async () => {
  const expectedRows = new Map();
  expectedRows.set(1, structuredClone(w.vault.read('plan')));

  for (let i = 2; i <= 65; i += 1) {
    const r = await w.call('visuhive_batch_write', {
      operations: [
        {
          op: 'table_update_row',
          id: 'plan',
          row: 2,
          cells: { 备注: `备注-${i}`, 状态: i % 2 === 0 ? '进行中' : '待办' },
        },
      ],
    });
    assert.equal(r.isError, false, r.text);
    expectedRows.set(i, structuredClone(w.vault.read('plan')));
  }

  assert.equal(w.vault.itemVersions.get('plan').length, 50);

  // 追加 1 行（v66）
  const appendRes = await w.call('visuhive_batch_write', {
    operations: [
      { op: 'table_append_rows', id: 'plan', rows: [['待办', '新任务', '12-20', '追加行']] },
    ],
  });
  assert.equal(appendRes.isError, false, appendRes.text);

  // 对比 v1 与 v66：包含单元格变更与新增行
  const diffRes = await w.call('visuhive_notebook_diff', { id: 'plan', from_version: 1, to_version: 66 });
  assert.equal(diffRes.isError, false, diffRes.text);
  assert.match(diffRes.text, /\[行 2 · 备注\]: 旧备注 → 备注-65/);
  assert.match(diffRes.text, /\[新增 第 3 行\].*新任务/);

  // 回滚到 v1（已被 Vault 裁剪）与 v15
  const rb1 = await w.call('visuhive_batch_write', {
    operations: [{ op: 'item_rollback', id: 'plan', target_version: 1, summary: '恢复初始计划表' }],
  });
  assert.equal(rb1.isError, false, rb1.text);
  assert.deepEqual(w.vault.read('plan'), expectedRows.get(1));

  const rb15 = await w.call('visuhive_batch_write', {
    operations: [{ op: 'item_rollback', id: 'plan', target_version: 15 }],
  });
  assert.equal(rb15.isError, false, rb15.text);
  assert.deepEqual(w.vault.read('plan'), expectedRows.get(15));

  const hist = await w.call('visuhive_notebook_history', { id: 'plan', limit: 5 });
  assert.match(hist.text, /恢复初始计划表/);
  assert.match(hist.text, /回滚至第 15 版/);
});

test('分层保留窗口裁剪：超过 200 版后最近 200 版全保留、首版与早期 Checkpoint 零断链', () => {
  let ledger = createEmptyLedger('doc_prune', 'doc');
  const snapshots = new Map();

  for (let v = 1; v <= 245; v += 1) {
    const text = `Line 1\nLine 2\nVersion=${v}\nTail line`;
    snapshots.set(v, text);
    ledger = appendCommitToLedger(ledger, {
      version: v,
      updatedAt: 1_764_550_000_000 + v * 60_000,
      writer: { kind: 'mcp', name: 'Test' },
      summary: `提交 ${v}`,
      payload: { text },
    });
  }

  assert.ok(ledger.commits.length <= 300, `总提交数应 <= 300，实际 ${ledger.commits.length}`);
  // 首版必须保留为 checkpoint 且无损还原
  assert.equal(ledger.commits[0].version, 1);
  assert.equal(ledger.commits[0].mode, 'checkpoint');
  assert.equal(reconstructVersion(ledger, 1).payload.text, snapshots.get(1));

  // 最近 200 版（v46..v245）全部完整保留且 100% 无损
  for (let v = 46; v <= 245; v += 1) {
    const rec = reconstructVersion(ledger, v);
    assert.ok(rec, `最近 200 版中的 v${v} 不应丢失`);
    assert.equal(rec.payload.text, snapshots.get(v));
  }

  // 早期 Checkpoint（例如第 21 版）仍保留且无损
  const v21 = reconstructVersion(ledger, CHECKPOINT_INTERVAL + 1);
  assert.ok(v21, '早期 Checkpoint v21 应保留');
  assert.equal(v21.payload.text, snapshots.get(CHECKPOINT_INTERVAL + 1));

  // 账本中每一条留存记录都必须可无损还原（零断链）
  for (const c of ledger.commits) {
    const rec = reconstructVersion(ledger, c.version);
    assert.ok(rec, `v${c.version} 还原失败`);
    assert.equal(rec.payload.text, snapshots.get(c.version));
  }
});

test('权限与安全隔离：secret 零泄露、read 禁回滚、墓碑禁回滚与遗留条目自动回填', async () => {
  // 1. secret 条目调用 history / diff / item_rollback 全部报「没有这一项」且绝不访问 Vault
  w.stats.vaultCalls.length = 0;
  const secHist = await w.call('visuhive_notebook_history', { id: 'doc_se0001' });
  assert.equal(secHist.isError, true);
  assert.match(secHist.text, /没有这一项/);

  const secDiff = await w.call('visuhive_notebook_diff', { id: '密码本', from_version: 1 });
  assert.equal(secDiff.isError, true);
  assert.match(secDiff.text, /没有这一项/);

  const secRb = await w.call('visuhive_batch_write', {
    operations: [{ op: 'item_rollback', id: 'sheet_se01', target_version: 1 }],
  });
  assert.equal(secRb.isError, true);
  assert.match(secRb.text, /没有这一项/);
  assert.ok(
    !w.stats.vaultCalls.some((c) => c.includes('doc_se0001') || c.includes('sheet_se01')),
    `secret 条目绝不可向 Vault 发任何请求：${w.stats.vaultCalls.join(', ')}`,
  );

  // 2. read 只读条目：允许 history/diff，硬拒绝 item_rollback 且零写入
  w.vault.seed('doc_ro0001', { text: '只读规章第二版' });
  const roHist = await w.call('visuhive_notebook_history', { id: 'doc_ro0001' });
  assert.equal(roHist.isError, false, roHist.text);
  assert.match(roHist.text, /\| v2 \|/);
  assert.match(roHist.text, /\| v1 \|/);

  const roDiff = await w.call('visuhive_notebook_diff', { id: 'doc_ro0001', from_version: 1, to_version: 2 });
  assert.equal(roDiff.isError, false, roDiff.text);
  assert.match(roDiff.text, /只读规章第二版/);

  w.stats.vaultCalls.length = 0;
  const roRb = await w.call('visuhive_batch_write', {
    operations: [{ op: 'item_rollback', id: 'doc_ro0001', target_version: 1 }],
  });
  assert.equal(roRb.isError, true);
  assert.match(roRb.text, /只读/);
  assert.equal(w.stats.vaultCalls.filter((c) => c.startsWith('PUT ')).length, 0);

  // 3. 不能回滚到删除墓碑版本
  const tombVer = w.vault.seedDeleted('notebook.md');
  w.vault.seed('notebook.md', { text: '# 复活后的笔记\n内容' });
  w.stats.vaultCalls.length = 0;
  const tombRb = await w.call('visuhive_batch_write', {
    operations: [{ op: 'item_rollback', id: 'notebook.md', target_version: tombVer }],
  });
  assert.equal(tombRb.isError, true);
  assert.match(tombRb.text, /删除记录/);
  assert.equal(w.stats.vaultCalls.filter((c) => c.startsWith('PUT ')).length, 0);

  // 4. 既有无 hist_<id> 的旧条目：首次 history/diff 自动读 Vault versions，写入时自动回填 hist_<id>
  w.vault.seed('doc_d9bbdc', { text: '# Issues\n\n### 1. 窗口吸附\n已修复 v2' });
  w.vault.seed('doc_d9bbdc', { text: '# Issues\n\n### 1. 窗口吸附\n已修复 v3' });
  assert.equal(w.vault.read(historyKey('doc_d9bbdc')), null, '写入前尚无 hist_doc_d9bbdc');

  const legacyHist = await w.call('visuhive_notebook_history', { id: 'doc_d9bbdc' });
  assert.equal(legacyHist.isError, false, legacyHist.text);
  assert.match(legacyHist.text, /\| v3 \|/);
  assert.match(legacyHist.text, /\| v1 \|/);

  const legacyDiff = await w.call('visuhive_notebook_diff', { id: 'doc_d9bbdc', from_version: 1, to_version: 3 });
  assert.equal(legacyDiff.isError, false, legacyDiff.text);
  assert.match(legacyDiff.text, /已修复 v3/);

  const writeAfterLegacy = await w.call('visuhive_batch_write', {
    operations: [{ op: 'doc_append', id: 'doc_d9bbdc', text: '新增第四版', summary: '追记第四版' }],
  });
  assert.equal(writeAfterLegacy.isError, false, writeAfterLegacy.text);

  const backfilled = w.vault.read(historyKey('doc_d9bbdc'));
  assert.ok(backfilled, '写入后应自动生成并回填 hist_doc_d9bbdc');
  assert.deepEqual(backfilled.commits.map((c) => c.version), [1, 2, 3, 4]);
  assert.equal(backfilled.commits[0].summary, '历史同步快照');
  assert.equal(backfilled.commits[3].summary, '追记第四版');
});

test('hist_<id> 并发 409 冲突自动重读合并重试，不丢提交也不影响主条目写入', async () => {
  // 先产生一版建立 hist_notebook.md
  await w.call('visuhive_batch_write', {
    operations: [{ op: 'doc_append', id: 'notebook.md', text: '第二版' }],
  });

  // 注入一次 hist_notebook.md PUT 前的并发抢写
  let injected = false;
  w.vault.beforePut = (key) => {
    if (key === historyKey('notebook.md') && !injected) {
      injected = true;
      const curLedger = w.vault.read(historyKey('notebook.md'));
      const concurrent = appendCommitToLedger(curLedger, {
        version: 99,
        updatedAt: Date.now(),
        writer: { kind: 'notebook', name: 'OtherPC' },
        summary: '并发写入的记录',
        payload: { text: '并发版本 99 内容' },
      });
      w.vault.seed(historyKey('notebook.md'), concurrent);
    }
  };

  const r = await w.call('visuhive_batch_write', {
    operations: [{ op: 'doc_append', id: 'notebook.md', text: '第三版', summary: '本地第三版' }],
  });
  assert.equal(r.isError, false, r.text);
  assert.equal(injected, true, '应触发了 hist_<id> 并发冲突注入');

  const mergedLedger = w.vault.read(historyKey('notebook.md'));
  const versions = mergedLedger.commits.map((c) => c.version);
  assert.ok(versions.includes(99), '合并后应保留并发写入的 v99');
  assert.ok(mergedLedger.commits.some((c) => c.summary === '本地第三版'), '合并后应包含本次提交');
});

test('Node ↔ Python 跨端 hist_<id> 加密增量账本双向互解互写（文档 + 表格）', { skip: !PY && '没有 WINAUTO_PYTHON' }, () => {
  const dataKey = randomBytes(32);
  const keyId = 'dk_cross_hist';
  const accountId = 'acc_cross_1';

  // 1. Node 构建 25 版文档账本与 25 版表格账本（跨 Checkpoint 周期 1..25）并加密
  let docLedger = createEmptyLedger('doc_interop', 'doc');
  const expectedDocs = {};
  for (let v = 1; v <= 25; v += 1) {
    const text = `# 跨端文档\n段落 A\n当前计数=${v}\n中文 emoji 🚀 行 ${v}`;
    expectedDocs[v] = text;
    docLedger = appendCommitToLedger(docLedger, {
      version: v,
      updatedAt: 1_764_550_000_000 + v * 1000,
      writer: { kind: 'mcp', name: 'NodeMCP' },
      summary: `Node 第 ${v} 版`,
      payload: { text },
    });
  }

  let tableLedger = createEmptyLedger('table_interop', 'table');
  const expectedTables = {};
  for (let v = 1; v <= 25; v += 1) {
    const payload = {
      cols: ['状态', '任务', '备注'],
      rows: [
        ['完成', '基线行', '固定'],
        [v % 2 === 0 ? '进行中' : '待办', `任务-${v}`, `多行\n备注 ${v}`],
      ],
    };
    expectedTables[v] = payload;
    tableLedger = appendCommitToLedger(tableLedger, {
      version: v,
      updatedAt: 1_764_550_000_000 + v * 1000,
      writer: { kind: 'mcp', name: 'NodeMCP' },
      summary: `Node 表格第 ${v} 版`,
      payload,
    });
  }

  const sealedDocHist = seal(docLedger, {
    dataKey,
    keyId,
    accountId,
    itemKey: historyKey('doc_interop'),
  });
  const sealedTableHist = seal(tableLedger, {
    dataKey,
    keyId,
    accountId,
    itemKey: historyKey('table_interop'),
  });

  // 2. Python 解密 Node 密文、还原 v1/v12/v21/v25 校验一致，再由 Python 构建新的 25 版文档/表格账本并加密回传 Node
  const pyScript = `
import base64, json, sys
sys.path.insert(0, sys.argv[1])
import vh_crypto, vh_history

req = json.loads(sys.stdin.read())
dk = base64.urlsafe_b64decode(req["dataKey"] + "==")

# 校验 Node -> Python 文档账本
doc_ledger = vh_crypto.unseal(req["sealedDocHist"], data_key=dk, key_id=req["keyId"], account_id=req["accountId"], item_key="hist_doc_interop")
for v in (1, 12, 21, 25):
    rec = vh_history.reconstruct_version(doc_ledger, v)
    assert rec is not None, f"doc v{v} missing"
    assert rec[1]["text"] == req["expectedDocs"][str(v)], f"doc v{v} mismatch"

# 校验 Node -> Python 表格账本
tbl_ledger = vh_crypto.unseal(req["sealedTableHist"], data_key=dk, key_id=req["keyId"], account_id=req["accountId"], item_key="hist_table_interop")
for v in (1, 12, 21, 25):
    rec = vh_history.reconstruct_version(tbl_ledger, v)
    assert rec is not None, f"table v{v} missing"
    assert rec[1] == req["expectedTables"][str(v)], f"table v{v} mismatch"

# Python -> Node 反向构建 25 版文档与表格账本并加密
py_doc = vh_history.create_empty_ledger("doc_from_py", "doc")
py_doc_expected = {}
for v in range(1, 26):
    txt = f"# Python 写入\\n基线\\n步进={v}\\r\\n保留 CRLF {v}"
    py_doc_expected[str(v)] = txt
    py_doc = vh_history.append_commit_to_ledger(
        py_doc, version=v, payload={"text": txt}, updated_at=1764550000000 + v * 1000,
        writer={"kind": "notebook", "name": "Desktop"}, summary=f"Py 第 {v} 版"
    )

py_tbl = vh_history.create_empty_ledger("tbl_from_py", "table")
py_tbl_expected = {}
for v in range(1, 26):
    tbl = {"cols": ["列A", "列B"], "rows": [["固定", "0"], [f"行-{v}", f"值-{v}"]]}
    py_tbl_expected[str(v)] = tbl
    py_tbl = vh_history.append_commit_to_ledger(
        py_tbl, version=v, payload=tbl, updated_at=1764550000000 + v * 1000,
        writer={"kind": "notebook", "name": "Desktop"}, summary=f"Py 表格 {v}"
    )

out = {
    "sealedPyDoc": vh_crypto.seal(py_doc, data_key=dk, key_id=req["keyId"], account_id=req["accountId"], item_key="hist_doc_from_py"),
    "sealedPyTbl": vh_crypto.seal(py_tbl, data_key=dk, key_id=req["keyId"], account_id=req["accountId"], item_key="hist_tbl_from_py"),
    "pyDocExpected": py_doc_expected,
    "pyTblExpected": py_tbl_expected,
}
print(json.dumps(out, ensure_ascii=False))
`;

  const stdout = execFileSync(PY, ['-c', pyScript, VH_ACCOUNT_DIR], {
    input: JSON.stringify({
      dataKey: dataKey.toString('base64url'),
      keyId,
      accountId,
      sealedDocHist,
      sealedTableHist,
      expectedDocs,
      expectedTables,
    }),
    encoding: 'utf8',
  });

  const pyRes = JSON.parse(stdout);
  const decodedPyDoc = unseal(pyRes.sealedPyDoc, {
    dataKey,
    keyId,
    accountId,
    itemKey: historyKey('doc_from_py'),
  });
  const decodedPyTbl = unseal(pyRes.sealedPyTbl, {
    dataKey,
    keyId,
    accountId,
    itemKey: historyKey('tbl_from_py'),
  });

  for (const v of [1, 12, 21, 25]) {
    assert.equal(
      reconstructVersion(decodedPyDoc, v).payload.text,
      pyRes.pyDocExpected[String(v)],
      `Python -> Node 文档 v${v} 必须逐字节一致（含 CRLF）`,
    );
    assert.deepEqual(
      reconstructVersion(decodedPyTbl, v).payload,
      pyRes.pyTblExpected[String(v)],
      `Python -> Node 表格 v${v} 必须完全一致`,
    );
  }
});
