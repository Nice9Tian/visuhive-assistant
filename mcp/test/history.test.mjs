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
  computeDocDiff,
  computeTableDiff,
  createEmptyLedger,
  extractDocChangeSpans,
  extractTableChangeSpans,
  historyKey,
  reconstructVersion,
  seal,
  summarizeChangeLocation,
  summarizeDiffLocation,
  summarizeNewPayloadLocation,
  unseal,
} from '../index.mjs';
import { mergeLedgers, normalizeLedger } from '../history.mjs';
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
      ...(v > 1 ? { writer: { kind: 'assistant', agentId: 'cloud-main' },
        sourceRef: { agentId: 'cloud-main', runId: `run_${v}`, messageId: `msg_${v}` } } : {}),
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
    assert vh_history.normalize_ledger(doc_ledger, "doc_interop", "doc") == doc_ledger
    if v > 1:
        assert doc_ledger["commits"][v-1]["sourceRef"]["runId"] == f"run_{v}"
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
        writer={"kind": "dreamer", "agentId": "win-desktop"}, summary=f"Py 第 {v} 版",
        source_ref={"agentId": "win-desktop", "runId": f"run_{v}"}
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
  assert.deepEqual(normalizeLedger(decodedPyDoc, 'doc_from_py', 'doc'), decodedPyDoc);
  assert.deepEqual(decodedPyDoc.commits[20].writer, { kind: 'dreamer', agentId: 'win-desktop' });
  assert.deepEqual(decodedPyDoc.commits[20].sourceRef, { agentId: 'win-desktop', runId: 'run_21' });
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

test('精确改动行号与行范围纯函数（文档新建/局部修改/纯删除/多处溢出 + 表格行列单元格）', () => {
  // 1. 新建文档 v1
  assert.deepEqual(summarizeNewPayloadLocation('doc', { text: '' }), {
    location: '空文档（新建）',
    statsText: '+0 / -0 行',
    spans: [],
  });
  assert.equal(summarizeNewPayloadLocation('doc', { text: '只有一行' }).location, '第 1 行（新建）');
  assert.equal(summarizeNewPayloadLocation('doc', { text: '只有一行' }).statsText, '+1 / -0 行');
  const lines120 = Array.from({ length: 120 }, (_, i) => `L${i + 1}`);
  const new120 = summarizeNewPayloadLocation('doc', { text: lines120.join('\n') });
  assert.equal(new120.location, '第 1~120 行（新建）');
  assert.equal(new120.statsText, '+120 / -0 行');

  // 2. 修改 100~106 行，即使 Unified Diff contextLines=3，行号仍严格为 第 100~106 行
  const edited120 = [...lines120];
  for (let i = 99; i <= 105; i += 1) edited120[i] = `NEW_${i + 1}`;
  const docDiff = computeDocDiff(lines120.join('\n'), edited120.join('\n'), {
    fromVersion: 1,
    toVersion: 2,
    contextLines: 3,
  });
  assert.equal(docDiff.hunks[0].newStart, 97, 'Unified Diff hunk 确实含 3 行上下文');
  const loc = summarizeDiffLocation('doc', docDiff);
  assert.equal(loc.location, '第 100~106 行');
  assert.equal(loc.statsText, '+7 / -7 行');
  assert.equal(extractDocChangeSpans(docDiff).length, 1);

  // 3. 纯删除（单行与连续多行）
  const del1 = lines120.filter((_, i) => i !== 49);
  const diffDel1 = computeDocDiff(lines120.join('\n'), del1.join('\n'), { contextLines: 3 });
  assert.equal(summarizeDiffLocation('doc', diffDel1).location, '原第 50 行删除');
  assert.equal(summarizeDiffLocation('doc', diffDel1).statsText, '+0 / -1 行');

  const del3 = lines120.filter((_, i) => i < 49 || i > 51);
  const diffDel3 = computeDocDiff(lines120.join('\n'), del3.join('\n'), { contextLines: 3 });
  assert.equal(summarizeDiffLocation('doc', diffDel3).location, '原第 50~52 行删除');
  assert.equal(summarizeDiffLocation('doc', diffDel3).statsText, '+0 / -3 行');

  // 4. 超过 4 处不相邻改动区间时截断并追加「等 N 处」
  const multiEdit = [...lines120];
  for (const idx of [1, 10, 20, 30, 40, 50]) multiEdit[idx] = `CHANGED_${idx + 1}`;
  const diffMulti = computeDocDiff(lines120.join('\n'), multiEdit.join('\n'), { contextLines: 2 });
  assert.equal(
    summarizeDiffLocation('doc', diffMulti).location,
    '第 2 行、第 11 行、第 21 行、第 31 行 等 6 处',
  );

  // 5. 无变化
  const sameDiff = computeDocDiff('a\nb', 'a\nb');
  assert.equal(summarizeDiffLocation('doc', sameDiff).location, '无行级变化');

  // 6. 表格新建与修改/增删/表头变更
  const newTbl = summarizeChangeLocation('sheet', {
    payload: { cols: ['A', 'B', 'C'], rows: [['1', '2', '3'], ['4', '5', '6']] },
  });
  assert.equal(newTbl.location, '新建表格（3 列，2 行）');
  assert.equal(newTbl.statsText, '+2 行');

  const baseRows = Array.from({ length: 105 }, (_, i) => [`R${i + 1}`, `V${i + 1}`]);
  const nextRows = baseRows.map((r) => [...r]);
  nextRows[99][1] = 'V100_new';
  nextRows[100][1] = 'V101_new';
  nextRows.push(['R106', 'V106'], ['R107', 'V107']);
  const tblDiff = computeTableDiff(
    { cols: ['名', '值'], rows: baseRows },
    { cols: ['名称', '值'], rows: nextRows },
  );
  assert.equal(extractTableChangeSpans(tblDiff).length, 3);
  const tblLoc = summarizeChangeLocation('sheet', { diff: tblDiff });
  assert.equal(tblLoc.location, '表头、第 100~101 行、新增第 106~107 行');
  assert.equal(tblLoc.statsText, '表头变更，+2 / -0 / ~2 行（2 处单元格）');
});

test('visuhive_notebook_recent_changes：跨文档精确行号回归（A.md 第 100~106 行、B.md 第 100~101 行、表格指定行）与长 Diff 截断', async () => {
  let clock = 1_764_600_000_000;
  const tw = await startWorld({ perMinute: 500, now: () => (clock += 2000) });
  try {
    seedSample(tw);
    const makeDocLines = (prefix, count) => Array.from({ length: count }, (_, i) => `${prefix}-line-${i + 1}`).join('\n');

    // 1. 新建 120 行的 A.md、110 行的 B.md
    const createDocs = await tw.call('visuhive_batch_write', {
      operations: [
        { op: 'doc_create', title: 'A.md', content: makeDocLines('A', 120), summary: '初始化 A.md' },
        { op: 'doc_create', title: 'B.md', content: makeDocLines('B', 110), summary: '初始化 B.md' },
      ],
    });
    assert.equal(createDocs.isError, false, createDocs.text);
    const idA = createDocs.structuredContent.results[0].data.id;
    const idB = createDocs.structuredContent.results[1].data.id;

    // 2. 修改 A.md 第 100~106 行
    const oldChunkA = Array.from({ length: 7 }, (_, i) => `A-line-${100 + i}`).join('\n');
    const newChunkA = Array.from({ length: 7 }, (_, i) => `A-UPDATED-${100 + i}`).join('\n');
    const editA = await tw.call('visuhive_batch_write', {
      operations: [
        { op: 'doc_patch', id: idA, old_text: oldChunkA, new_text: newChunkA, summary: '改写 A 第 100~106 行' },
      ],
    });
    assert.equal(editA.isError, false, editA.text);

    // 3. 修改 B.md 第 100~101 行
    const editB = await tw.call('visuhive_batch_write', {
      operations: [
        {
          op: 'doc_patch',
          id: idB,
          old_text: 'B-line-100\nB-line-101',
          new_text: 'B-UPDATED-100\nB-UPDATED-101',
          summary: '改写 B 第 100~101 行',
        },
      ],
    });
    assert.equal(editB.isError, false, editB.text);

    // 4. 修改计划表第 2 行
    const editPlan = await tw.call('visuhive_batch_write', {
      operations: [
        { op: 'table_update_row', id: 'plan', row: 2, cells: { 状态: '进行中', 备注: '已启动' }, summary: '更新计划表第 2 行' },
      ],
    });
    assert.equal(editPlan.isError, false, editPlan.text);

    // 5. 一次调用获取跨文档最近改动（默认 include_diff=true, context_lines=2）
    const res = await tw.call('visuhive_notebook_recent_changes', { limit: 10 });
    assert.equal(res.isError, false, res.text);

    // 校验精确行号（绝不受 context_lines=2 影响膨胀成 98~108 / 98~103）
    assert.match(res.text, new RegExp(`\\| 1 \\|.*计划表格 \\(\`plan\`\\) \\| 计划表格 \\| v1 → v2 \\| 第 2 行 \\| \\+0 / -0 / ~1 行（2 处单元格） \\|`));
    assert.match(res.text, new RegExp(`\\| 2 \\|.*B\\.md \\(\`${idB}\`\\) \\| Markdown 文档 \\| v1 → v2 \\| 第 100~101 行 \\| \\+2 / -2 行 \\|`));
    assert.match(res.text, new RegExp(`\\| 3 \\|.*A\\.md \\(\`${idA}\`\\) \\| Markdown 文档 \\| v1 → v2 \\| 第 100~106 行 \\| \\+7 / -7 行 \\|`));
    assert.doesNotMatch(res.text, /第 98~108 行|第 98~103 行/);

    // 校验 Diff 详情与直达链接
    assert.match(res.text, new RegExp(`在线查看：https://visuhive\\.com/ai-desk/item/${idA}`));
    assert.match(res.text, /-A-line-100/);
    assert.match(res.text, /\+A-UPDATED-106/);
    assert.match(res.text, /-B-line-100/);
    assert.match(res.text, /\+B-UPDATED-101/);
    assert.match(res.text, /\[行 2 · 备注\]: 旧备注 → 已启动/);

    // 校验 120 行新建文档的 Diff 自动截断至前 80 行并给出提示
    assert.match(res.text, /已截断前 80 行/);

    // 6. include_diff=false 仅返回总览表，不含 diff 代码块与详情小节
    const noDiff = await tw.call('visuhive_notebook_recent_changes', { limit: 5, include_diff: false });
    assert.equal(noDiff.isError, false, noDiff.text);
    assert.match(noDiff.text, /第 100~106 行/);
    assert.match(noDiff.text, /第 100~101 行/);
    assert.doesNotMatch(noDiff.text, /```diff/);
    assert.doesNotMatch(noDiff.text, /^### 1\./m);

    // 7. kind 过滤（doc / sheet / plan）
    const onlyDoc = await tw.call('visuhive_notebook_recent_changes', { limit: 10, kind: 'doc', include_diff: false });
    assert.equal(onlyDoc.isError, false, onlyDoc.text);
    assert.match(onlyDoc.text, /A\.md/);
    assert.match(onlyDoc.text, /B\.md/);
    assert.doesNotMatch(onlyDoc.text, /\| 计划表格 \|/);
    assert.doesNotMatch(onlyDoc.text, /\| 表格 \|/);

    const onlyPlan = await tw.call('visuhive_notebook_recent_changes', { limit: 10, kind: 'plan', include_diff: false });
    assert.equal(onlyPlan.isError, false, onlyPlan.text);
    assert.match(onlyPlan.text, /计划表格 \(`plan`\)/);
    assert.doesNotMatch(onlyPlan.text, /A\.md|B\.md/);

    const onlySheet = await tw.call('visuhive_notebook_recent_changes', { limit: 10, kind: 'sheet', include_diff: false });
    assert.equal(onlySheet.isError, false, onlySheet.text);
    assert.match(onlySheet.text, /表格 \(`table`\)/);
    assert.doesNotMatch(onlySheet.text, /A\.md|计划表格 \(`plan`\)/);

    // 8. 归档过滤：归档 A.md 后，默认隐藏；include_archived=true 与 archived_only=true 可见并标 [已归档]
    const archRes = await tw.call('visuhive_batch_write', {
      operations: [{ op: 'item_archive', id: idA }],
    });
    assert.equal(archRes.isError, false, archRes.text);

    const defAfterArch = await tw.call('visuhive_notebook_recent_changes', { limit: 10, include_diff: false });
    assert.equal(defAfterArch.isError, false, defAfterArch.text);
    assert.doesNotMatch(defAfterArch.text, new RegExp(idA));
    assert.match(defAfterArch.text, new RegExp(idB));

    const incArch = await tw.call('visuhive_notebook_recent_changes', { limit: 10, include_archived: true, include_diff: false });
    assert.equal(incArch.isError, false, incArch.text);
    assert.match(incArch.text, new RegExp(`\\[已归档\\] A\\.md \\(\`${idA}\`\\)`));
    assert.match(incArch.text, new RegExp(idB));

    const onlyArch = await tw.call('visuhive_notebook_recent_changes', { limit: 10, archived_only: true, include_diff: false });
    assert.equal(onlyArch.isError, false, onlyArch.text);
    assert.match(onlyArch.text, new RegExp(`\\[已归档\\] A\\.md \\(\`${idA}\`\\)`));
    assert.doesNotMatch(onlyArch.text, new RegExp(idB));
  } finally {
    await tw.close();
  }
});

test('visuhive_notebook_recent_changes：保密条目零泄露、高频非记事本键抗噪与 O(K) 请求效率', async () => {
  let clock = 1_764_700_000_000;
  const tw = await startWorld({ perMinute: 500, now: () => (clock += 1000) });
  try {
    seedSample(tw);

    // 1. 清单中放置 25 个未改动的普通文档（较早时间戳）
    const manifest = tw.vault.read('notebook.json');
    const idleIds = [];
    for (let i = 1; i <= 25; i += 1) {
      const id = `doc_idle_${String(i).padStart(2, '0')}`;
      idleIds.push(id);
      manifest.items.push({ id, kind: 'doc', title: `静默文档-${i}`, group: 'doc', access: 'write' });
      tw.vault.seed(id, { text: `静默内容 ${i}\n第二行` }, { updatedAt: 1_764_650_000_000 + i * 100 });
    }
    tw.vault.seed('notebook.json', manifest, { updatedAt: clock += 1000 });

    // 2. 通过 MCP 写入 2 个活跃文档的改动（形成 hist_<id>）
    const patch1 = await tw.call('visuhive_batch_write', {
      operations: [{ op: 'doc_append', id: 'notebook.md', text: '活跃追记 A', summary: '追记活跃文档 A' }],
    });
    assert.equal(patch1.isError, false, patch1.text);

    const patch2 = await tw.call('visuhive_batch_write', {
      operations: [{ op: 'doc_append', id: 'doc_d9bbdc', text: '活跃追记 B', summary: '追记 Issues 文档' }],
    });
    assert.equal(patch2.isError, false, patch2.text);

    // 3. 写入最新的保密条目改动（绝不能出现在结果或任何 Vault 查询参数里）
    tw.vault.seed('doc_se0001', { text: '绝密最新口令 XYZ-999' }, { updatedAt: clock += 5000 });
    tw.vault.seed('sheet_se01', { cols: ['人', '工资'], rows: [['张三', '绝密99999']] }, { updatedAt: clock += 5000 });

    // 4. 向 Vault 连续高频写入 60 次非记事本键 assistant_session.json（时间戳最新）
    for (let i = 1; i <= 60; i += 1) {
      tw.vault.seed('assistant_session.json', { turn: i, ts: clock }, { updatedAt: clock += 1000 });
    }

    // 5. 清空调用统计，执行 visuhive_notebook_recent_changes({ limit: 5 })
    tw.stats.vaultCalls.length = 0;
    tw.stats.vaultRequests.length = 0;

    const res = await tw.call('visuhive_notebook_recent_changes', { limit: 5 });
    assert.equal(res.isError, false, res.text);

    // 准确返回记事本改动，不被 60 次 assistant_session.json 淹没
    assert.match(res.text, /追记 Issues 文档/);
    assert.match(res.text, /追记活跃文档 A/);
    assert.doesNotMatch(res.text, /assistant_session\.json/);

    // 保密条目零泄露（输出与网络请求均零出现）
    assert.doesNotMatch(res.text, /doc_se0001|密码本|XYZ-999|sheet_se01|工资|绝密99999/);
    assert.ok(
      !tw.stats.vaultRequests.some((r) => r.includes('doc_se0001') || r.includes('sheet_se01')),
      `secret 条目绝不可出现在任何 Vault 请求中：${tw.stats.vaultRequests.join(', ')}`,
    );

    // O(K) 请求效率验证：使用了 GET versions，只读取入选条目的 hist_<id>，绝不碰 25 个静默文档
    assert.ok(tw.stats.vaultCalls.includes('GET versions'), `应调用 GET versions：${tw.stats.vaultCalls.join(', ')}`);
    assert.ok(tw.stats.vaultCalls.includes('GET hist_doc_d9bbdc'));
    assert.ok(tw.stats.vaultCalls.includes('GET hist_notebook.md'));
    for (const idleId of idleIds) {
      assert.ok(
        !tw.stats.vaultCalls.some((c) => c.includes(idleId)),
        `不应读取未入选静默文档 ${idleId}：${tw.stats.vaultCalls.join(', ')}`,
      );
    }
  } finally {
    await tw.close();
  }
});

test('visuhive_notebook_recent_changes：旧版 Vault 404 自动回退、>100 keys 分片、Unreadable 与前置版本裁剪优雅降级', async () => {
  let clock = 1_764_800_000_000;
  const tw = await startWorld({ perMinute: 500, now: () => (clock += 2000) });
  try {
    seedSample(tw);

    // 准备 105 个较老的普通文档以验证 >100 keys 分片 + 404 回退上限剪枝
    const manifest = tw.vault.read('notebook.json');
    for (let i = 1; i <= 105; i += 1) {
      const id = `doc_bulk_${String(i).padStart(3, '0')}`;
      manifest.items.push({ id, kind: 'doc', title: `批量文档-${i}`, group: 'doc', access: 'write' });
      tw.vault.seed(id, { text: `批量内容 ${i}` }, { updatedAt: 1_764_700_000_000 + i * 10 });
    }
    // 再加 1 个无 hist_<id> 且连续写入 52 次被裁剪掉 v1..v2 的遗留文档（只保留 v3..v52）
    manifest.items.push({ id: 'doc_pruned', kind: 'doc', title: '裁剪文档', group: 'doc', access: 'write' });
    // 再加 1 个密钥不匹配的文档
    manifest.items.push({ id: 'doc_badkey', kind: 'doc', title: '坏密钥文档', group: 'doc', access: 'write' });
    tw.vault.seed('notebook.json', manifest, { updatedAt: clock += 1000 });

    // 创建目标文档并修改第 10~11 行
    const baseLines = Array.from({ length: 20 }, (_, i) => `FB-${i + 1}`).join('\n');
    const created = await tw.call('visuhive_batch_write', {
      operations: [{ op: 'doc_create', title: '回退测试.md', content: baseLines, summary: '创建回退测试文档' }],
    });
    assert.equal(created.isError, false, created.text);
    const fbId = created.structuredContent.results[0].data.id;

    const patched = await tw.call('visuhive_batch_write', {
      operations: [
        { op: 'doc_patch', id: fbId, old_text: 'FB-10\nFB-11', new_text: 'FB-10-NEW\nFB-11-NEW', summary: '改第 10~11 行' },
      ],
    });
    assert.equal(patched.isError, false, patched.text);

    // 1. >100 keys 分片请求（总可见 key > 110，应拆成 2 次 GET /api/vault/versions）
    tw.stats.vaultCalls.length = 0;
    const chunkedRes = await tw.call('visuhive_notebook_recent_changes', { limit: 3, include_diff: false });
    assert.equal(chunkedRes.isError, false, chunkedRes.text);
    const getVersionsCount = tw.stats.vaultCalls.filter((c) => c === 'GET versions').length;
    assert.equal(getVersionsCount, 2, `超过 100 个 key 应分 2 批调用 GET versions，实际 ${getVersionsCount}`);
    assert.match(chunkedRes.text, /回退测试\.md.*v1 → v2 \| 第 10~11 行 \| \+2 \/ -2 行/);

    // 2. 开启旧版 Vault 404 开关：自动经 GET /api/vault/items + 剪枝 GET <key>/versions 回退
    tw.vault.disableGlobalVersionsEndpoint = true;
    tw.stats.vaultCalls.length = 0;
    const fallbackRes = await tw.call('visuhive_notebook_recent_changes', { limit: 3 });
    assert.equal(fallbackRes.isError, false, fallbackRes.text);
    assert.ok(tw.stats.vaultCalls.includes('GET versions (404)'));
    assert.ok(tw.stats.vaultCalls.includes('GET items'), '404 后应自动回退到 GET items');
    assert.match(fallbackRes.text, /回退测试\.md.*v1 → v2 \| 第 10~11 行 \| \+2 \/ -2 行/);
    assert.match(fallbackRes.text, /\+FB-10-NEW/);
    // 验证剪枝生效：fetchLimit=Math.max(limit*3,50)=50，收集满 50 条后提前终止，跳过剩余 60+ 个更旧文档（远小于全部 105 个）
    const bulkVersionCalls = tw.stats.vaultCalls.filter((c) => c.startsWith('GET doc_bulk_') && c.endsWith('/versions')).length;
    assert.ok(bulkVersionCalls > 0 && bulkVersionCalls < 50, `回退剪枝应在凑满 fetchLimit(50) 后提前终止，实际扫描旧文档数：${bulkVersionCalls}`);

    // 3. 恢复全局版本接口，测试 Unreadable 优雅降级与前置版本裁剪优雅降级
    tw.vault.disableGlobalVersionsEndpoint = false;

    // 3a. 写入 52 版无账本的 doc_pruned（Vault 只保留 v3..v52，把 v3 时间调到最新以测试 v3 前置 v2 已裁剪）
    for (let v = 1; v <= 52; v += 1) {
      tw.vault.seed('doc_pruned', { text: `pruned-v${v}` }, { updatedAt: 1_764_750_000_000 + v * 10 });
    }
    const prunedRows = tw.vault.itemVersions.get('doc_pruned');
    assert.equal(prunedRows[0].version, 3, 'v1..v2 已被 Vault 裁剪');
    prunedRows[0].updatedAt = clock += 10_000;

    // 3b. 写入一条坏密钥文档（最新时间戳）
    tw.vault.seed('doc_badkey', { text: '密文内容' }, { updatedAt: clock += 10_000 });
    const badMeta = tw.vault.itemVersions.get('doc_badkey')[0];
    const badEnv = JSON.parse(badMeta.data);
    badEnv.kid = 'dk_wrong_key';
    badMeta.data = JSON.stringify(badEnv);

    const degradedRes = await tw.call('visuhive_notebook_recent_changes', { limit: 4 });
    assert.equal(degradedRes.isError, false, degradedRes.text);
    assert.match(degradedRes.text, /坏密钥文档 \(`doc_badkey`\).*内容无法解密/);
    assert.match(degradedRes.text, /裁剪文档 \(`doc_pruned`\).*前置版本已裁剪/);
    assert.match(degradedRes.text, /回退测试\.md.*第 10~11 行/);

    // 4. 验证当单个热文档已有 >= 50 条最新记录时，404 回退剪枝完全不扫描任何旧批量文档（0 次）
    tw.vault.disableGlobalVersionsEndpoint = true;
    for (let k = 1; k <= 50; k += 1) {
      tw.vault.seed(fbId, { text: `FB-hot-${k}` }, { updatedAt: clock += 100 });
    }
    tw.stats.vaultCalls.length = 0;
    const hotFallbackRes = await tw.call('visuhive_notebook_recent_changes', { limit: 3, include_diff: false });
    assert.equal(hotFallbackRes.isError, false, hotFallbackRes.text);
    const hotBulkCalls = tw.stats.vaultCalls.filter((c) => c.startsWith('GET doc_bulk_') && c.endsWith('/versions')).length;
    assert.equal(hotBulkCalls, 0, `热文档已凑满 50 版时应 0 次扫描旧文档，实际：${hotBulkCalls}`);
  } finally {
    await tw.close();
  }
});

test('board source metadata survives delta, checkpoint and CAS merge; invalid identifiers are omitted', () => {
  const key = 'assistant_shareboard_cloud-main';
  let ledger = createEmptyLedger(key, 'doc');
  const prefix = 'same\n'.repeat(200);
  for (let version = 1; version <= 22; version++) {
    const agentId = version === 1 ? '../bad' : 'cloud-main';
    ledger = appendCommitToLedger(ledger, {
      version, payload: { text: prefix + version }, writer: { kind: 'assistant', agentId },
      sourceRef: { agentId, runId: 'run_1', messageId: 'bad\n', extra: 'drop' },
    });
  }
  ledger = mergeLedgers(ledger, normalizeLedger(ledger, key, 'doc'));
  assert.deepEqual(ledger.commits[0].writer, { kind: 'assistant' });
  assert.ok(!('sourceRef' in ledger.commits[0]));
  assert.equal(ledger.commits[20].mode, 'checkpoint');
  assert.equal(ledger.commits[21].mode, 'delta');
  assert.deepEqual(ledger.commits[21].sourceRef, { agentId: 'cloud-main', runId: 'run_1' });
  assert.match(computeDocDiff(...[21, 22].map(v => reconstructVersion(ledger, v).payload.text)).unified, /\+22/);
});
