import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import net from 'node:net';
import { test } from 'node:test';
import { CHUNK_PLAIN_BYTES, sealBlobChunk } from '../../mcp/blob-crypto.mjs';
import { createAiDeskServer } from '../server/bff.mjs';
import { getFileGroups } from '../../assistant/src/protocol/index.ts';
import { startAiDeskWorld } from './helpers.mjs';

async function apiJson(origin, pathname, { method = 'GET', headers = {}, body } = {}) {
  const res = await fetch(`${origin}${pathname}`, {
    method,
    headers,
    body,
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    text,
    json: text ? JSON.parse(text) : null,
  };
}

test('healthz 无需 Cookie 返回 200 ok', async () => {
  const world = await startAiDeskWorld();
  try {
    const res = await apiJson(world.bffOrigin, '/api/ai-desk/healthz');
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { ok: true });
    assert.equal(world.stats.sessionExchangeCalls, 0);
  } finally {
    await world.close();
  }
});

test('无 Cookie 或非法格式 vh_session 统一回 401 not-logged-in', async () => {
  const world = await startAiDeskWorld();
  try {
    for (const cookie of [undefined, 'other=123', 'vh_session=short', 'vh_session=bad!chars$12345678901234']) {
      const headers = cookie ? { cookie } : {};
      const r1 = await apiJson(world.bffOrigin, '/api/ai-desk/bootstrap', { headers });
      assert.equal(r1.status, 401);
      assert.equal(r1.json.ok, false);
      assert.equal(r1.json.code, 'not-logged-in');

      const r2 = await apiJson(world.bffOrigin, '/api/ai-desk/items/plan', { headers });
      assert.equal(r2.status, 401);
      assert.equal(r2.json.code, 'not-logged-in');
    }
    assert.equal(world.stats.sessionExchangeCalls, 0);
  } finally {
    await world.close();
  }
});

test('bootstrap 空 Vault（无 notebook.json）安全返回空清单不报错', async () => {
  const world = await startAiDeskWorld({ seedDefault: false });
  try {
    const res = await apiJson(world.bffOrigin, '/api/ai-desk/bootstrap', {
      headers: { cookie: `vh_session=${world.sessionToken}` },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.deepEqual(res.json.account, world.account);
    assert.equal(typeof res.json.csrfToken, 'string');
    assert.ok(res.json.csrfToken.length >= 32);
    assert.equal(res.json.head, 0);
    assert.equal(res.json.updateTime, null);
    assert.deepEqual(res.json.groups, []);
    assert.deepEqual(res.json.items, []);
  } finally {
    await world.close();
  }
});

test('bootstrap 解密全部 write/read/secret 条目，过滤已删条目与非文件分组，且绝不泄露密钥', async () => {
  const world = await startAiDeskWorld();
  try {
    const res = await apiJson(world.bffOrigin, '/api/ai-desk/bootstrap', {
      headers: {
        cookie: `vh_session=${world.sessionToken}`,
        origin: 'https://visuhive.com',
        'x-real-ip': '203.0.113.1',
      },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.head, world.vault.head);
    assert.equal(res.json.updateTime, '2026-12-14 08:30:00');

    // 分组过滤了 schedule 和 deleted_groups 中的 grp_gone
    assert.deepEqual(
      res.json.groups.map((g) => g.id),
      ['sheet', 'doc', 'grp_work'],
    );

    // 保留全部非删除条目（含 read 与 secret），过滤 doc_deleted
    const ids = res.json.items.map((i) => i.id);
    assert.deepEqual(ids, ['plan', 'table', 'notebook.md', 'doc_readonly', 'doc_secret', 'sheet_unwritten']);
    assert.equal(res.json.items.find((i) => i.id === 'doc_readonly').access, 'read');
    assert.equal(res.json.items.find((i) => i.id === 'doc_secret').access, 'secret');
    assert.equal(res.json.items.find((i) => i.id === 'plan').version, 1);
    assert.equal(res.json.items.find((i) => i.id === 'sheet_unwritten').version, 0);

    // 安全铁律：响应与日志绝不含 dataKey、accessToken、sessionToken、internalSecret
    const keyB64 = world.dataKey.key.toString('base64url');
    const serializedHeaders = JSON.stringify(Object.fromEntries(res.headers.entries()));
    const combinedOutput = `${res.text}\n${serializedHeaders}\n${world.logs.join('\n')}`;
    assert.ok(!combinedOutput.includes(keyB64), '响应/头/日志泄露了 dataKey');
    assert.ok(!combinedOutput.includes(world.sessionToken), '响应/头/日志泄露了 sessionToken');
    assert.ok(!combinedOutput.includes(world.internalSecret), '响应/头/日志泄露了 internalSecret');
    for (const tok of world.accessTokens.keys()) {
      assert.ok(!combinedOutput.includes(tok), '响应/头/日志泄露了 accessToken');
    }

    // BFF 调 account 内部接口时未转发浏览器 Cookie / Origin / X-Real-IP
    assert.deepEqual(world.stats.leakedForbiddenHeaders, []);
  } finally {
    await world.close();
  }
});

test('manifest?ifHead 命中时不重拉解密，条目变更后返回 changed: true', async () => {
  const world = await startAiDeskWorld();
  try {
    const cookie = `vh_session=${world.sessionToken}`;
    const boot = await apiJson(world.bffOrigin, '/api/ai-desk/bootstrap', { headers: { cookie } });
    const head1 = boot.json.head;
    const callsBefore = world.stats.vaultCalls.length;

    const unchanged = await apiJson(world.bffOrigin, `/api/ai-desk/manifest?ifHead=${head1}`, {
      headers: { cookie },
    });
    assert.equal(unchanged.status, 200);
    assert.deepEqual(unchanged.json, { ok: true, changed: false, head: head1 });

    // 确认仅查了 LIST，没有下载 notebook.json
    const newCalls = world.stats.vaultCalls.slice(callsBefore);
    assert.deepEqual(newCalls, [`LIST ifHead=${head1}`]);

    // 模拟另一端更新了某张表，推进了 Vault head
    world.vault.seed('table', { cols: ['分类', '物品'], rows: [['水果', '香蕉']] });
    const changed = await apiJson(world.bffOrigin, `/api/ai-desk/manifest?ifHead=${head1}`, {
      headers: { cookie },
    });
    assert.equal(changed.status, 200);
    assert.equal(changed.json.changed, true);
    assert.equal(changed.json.head, world.vault.head);
    assert.equal(changed.json.items.find((i) => i.id === 'table').version, 2);
  } finally {
    await world.close();
  }
});

test('GET items/:id 解密表格、文档、保密项，空条目兜底，不存在或已删返回 404', async () => {
  const world = await startAiDeskWorld();
  try {
    const cookie = `vh_session=${world.sessionToken}`;

    const planRes = await apiJson(world.bffOrigin, '/api/ai-desk/items/plan', { headers: { cookie } });
    assert.equal(planRes.status, 200);
    assert.equal(planRes.json.item.kind, 'plan');
    assert.deepEqual(planRes.json.item.payload.cols, ['状态', '任务', '时间', '备注']);
    assert.equal(planRes.json.item.payload.rows.length, 2);

    const docRes = await apiJson(world.bffOrigin, '/api/ai-desk/items/notebook.md', { headers: { cookie } });
    assert.equal(docRes.status, 200);
    assert.equal(docRes.json.item.kind, 'doc');
    assert.ok(docRes.json.item.payload.text.includes('$E=mc^2$'));

    // 保密条目对人类本人照常可读
    const secretRes = await apiJson(world.bffOrigin, '/api/ai-desk/items/doc_secret', { headers: { cookie } });
    assert.equal(secretRes.status, 200);
    assert.equal(secretRes.json.item.access, 'secret');
    assert.ok(secretRes.json.item.payload.text.includes('私人备忘'));

    // 清单存在但 Vault 尚未落盘的条目安全兜底
    const emptyRes = await apiJson(world.bffOrigin, '/api/ai-desk/items/sheet_unwritten', { headers: { cookie } });
    assert.equal(emptyRes.status, 200);
    assert.equal(emptyRes.json.item.version, 0);
    assert.deepEqual(emptyRes.json.item.payload, { cols: [], rows: [] });

    // 已删或不存在条目返回 404
    const deletedRes = await apiJson(world.bffOrigin, '/api/ai-desk/items/doc_deleted', { headers: { cookie } });
    assert.equal(deletedRes.status, 404);
    assert.equal(deletedRes.json.code, 'not-found');

    const missingRes = await apiJson(world.bffOrigin, '/api/ai-desk/items/no_such_item', { headers: { cookie } });
    assert.equal(missingRes.status, 404);
  } finally {
    await world.close();
  }
});

test('PUT items/:id 严格执行写保护四件套、参数校验、密文回写、保留额外键、不改 notebook.json 与 409 冲突', async () => {
  const world = await startAiDeskWorld();
  try {
    const cookie = `vh_session=${world.sessionToken}`;
    const boot = await apiJson(world.bffOrigin, '/api/ai-desk/bootstrap', { headers: { cookie } });
    const csrf = boot.json.csrfToken;
    const goodOrigin = world.bffOrigin;
    const manifestVersionBefore = world.vault.getMeta('notebook.json').version;
    const manifestBefore = world.vault.readDecrypted('notebook.json');

    // 1. 跨源 Origin 被拒 403
    const badOrigin = await apiJson(world.bffOrigin, '/api/ai-desk/items/plan', {
      method: 'PUT',
      headers: {
        cookie,
        origin: 'https://evil.example',
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'x-csrf-token': csrf,
      },
      body: JSON.stringify({ baseVersion: 1, payload: { cols: ['状态', '任务', '时间', '备注'], rows: [] } }),
    });
    assert.equal(badOrigin.status, 403);
    assert.equal(badOrigin.json.code, 'bad-origin');

    // 2. Sec-Fetch-Site: cross-site 被拒 403
    const badFetchSite = await apiJson(world.bffOrigin, '/api/ai-desk/items/plan', {
      method: 'PUT',
      headers: {
        cookie,
        origin: goodOrigin,
        'sec-fetch-site': 'cross-site',
        'content-type': 'application/json',
        'x-csrf-token': csrf,
      },
      body: JSON.stringify({ baseVersion: 1, payload: { cols: ['状态', '任务', '时间', '备注'], rows: [] } }),
    });
    assert.equal(badFetchSite.status, 403);
    assert.equal(badFetchSite.json.code, 'bad-fetch-site');

    // 3. 缺少或错误 x-csrf-token 被拒 403
    const badCsrf = await apiJson(world.bffOrigin, '/api/ai-desk/items/plan', {
      method: 'PUT',
      headers: {
        cookie,
        origin: goodOrigin,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'x-csrf-token': 'wrong-csrf-token',
      },
      body: JSON.stringify({ baseVersion: 1, payload: { cols: ['状态', '任务', '时间', '备注'], rows: [] } }),
    });
    assert.equal(badCsrf.status, 403);
    assert.equal(badCsrf.json.code, 'bad-csrf');

    // 4. 非 application/json 被拒 415
    const badCt = await apiJson(world.bffOrigin, '/api/ai-desk/items/plan', {
      method: 'PUT',
      headers: {
        cookie,
        origin: goodOrigin,
        'sec-fetch-site': 'same-origin',
        'content-type': 'text/plain',
        'x-csrf-token': csrf,
      },
      body: '{}',
    });
    assert.equal(badCt.status, 415);

    // 5. 超过 4 MiB 请求体被拒 413
    const hugeBody = JSON.stringify({ baseVersion: 1, payload: { text: 'x'.repeat(4 * 1024 * 1024 + 100) } });
    const tooLarge = await apiJson(world.bffOrigin, '/api/ai-desk/items/notebook.md', {
      method: 'PUT',
      headers: {
        cookie,
        origin: goodOrigin,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'x-csrf-token': csrf,
      },
      body: hugeBody,
    });
    assert.equal(tooLarge.status, 413);
    assert.equal(tooLarge.json.code, 'payload-too-large');

    // 6. 非法 plan 表头被拒 400 bad-plan-columns
    const badPlan = await apiJson(world.bffOrigin, '/api/ai-desk/items/plan', {
      method: 'PUT',
      headers: {
        cookie,
        origin: goodOrigin,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'x-csrf-token': csrf,
      },
      body: JSON.stringify({
        baseVersion: 1,
        payload: { cols: ['状态', '名称', '时间', '备注'], rows: [['待办', 'A', '10:00', '']] },
      }),
    });
    assert.equal(badPlan.status, 400);
    assert.equal(badPlan.json.code, 'bad-plan-columns');

    // 7. 正常写入计划表：Vault 密文可被 mcp/crypto.mjs 解密，保留额外键 colWidths，version + 1，且未修改 notebook.json
    const nextPayload = {
      cols: ['状态', '任务', '时间', '备注'],
      rows: [
        ['待办', '准备第一阶段上线清单', '10:00', '对齐契约'],
        ['完成', '验证 Vault 密文互通', '09:15', '已通过'],
        ['进行中', '联调手机网页', '15:30, 线上', '测试逗号转义'],
      ],
    };
    const okPut = await apiJson(world.bffOrigin, '/api/ai-desk/items/plan', {
      method: 'PUT',
      headers: {
        cookie,
        origin: goodOrigin,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'x-csrf-token': csrf,
      },
      body: JSON.stringify({ baseVersion: 1, payload: nextPayload }),
    });
    assert.equal(okPut.status, 200);
    assert.equal(okPut.json.ok, true);
    assert.equal(okPut.json.item.version, 2);
    assert.equal(okPut.json.item.writer.name, 'AI Desk Web');
    assert.deepEqual(okPut.json.item.payload, nextPayload);

    // 验证真实 Vault 密文解密结果 + 保留原 colWidths
    const decryptedPlan = world.vault.readDecrypted('plan');
    assert.deepEqual(decryptedPlan.cols, nextPayload.cols);
    assert.deepEqual(decryptedPlan.rows, nextPayload.rows);
    assert.deepEqual(decryptedPlan.colWidths, [90, 220, 120, 200]);

    // 确认 notebook.json 版本与 update_time 未被修改
    assert.equal(world.vault.getMeta('notebook.json').version, manifestVersionBefore);
    assert.deepEqual(world.vault.readDecrypted('notebook.json'), manifestBefore);

    // 8. 用过期的 baseVersion=1 再次写入，触发 409 conflict
    const conflict = await apiJson(world.bffOrigin, '/api/ai-desk/items/plan', {
      method: 'PUT',
      headers: {
        cookie,
        origin: goodOrigin,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'x-csrf-token': csrf,
      },
      body: JSON.stringify({ baseVersion: 1, payload: nextPayload }),
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json.ok, false);
    assert.equal(conflict.json.code, 'conflict');
    assert.equal(conflict.json.currentVersion, 2);
  } finally {
    await world.close();
  }
});

test('会话缓存命中减少换钥次数；网站退出登录后 Vault 401 立刻清缓存并拦截为 401', async () => {
  let fakeNow = 1_760_000_000_000;
  const world = await startAiDeskWorld({ now: () => fakeNow });
  try {
    const cookie = `vh_session=${world.sessionToken}`;

    // 第一次请求触发换钥
    const r1 = await apiJson(world.bffOrigin, '/api/ai-desk/bootstrap', { headers: { cookie } });
    assert.equal(r1.status, 200);
    assert.equal(world.stats.sessionExchangeCalls, 1);

    // 短期缓存内第二次请求复用缓存，不再调用 account 换钥
    fakeNow += 10_000;
    const r2 = await apiJson(world.bffOrigin, '/api/ai-desk/items/plan', { headers: { cookie } });
    assert.equal(r2.status, 200);
    assert.equal(world.stats.sessionExchangeCalls, 1);

    // 模拟用户在网站点击退出登录：父会话与子登录被吊销
    world.revokeSession();

    // 下一次请求：缓存中的 accessToken 撞 Vault 401 -> 立刻清缓存并重查 account -> 返回 401 not-logged-in
    const r3 = await apiJson(world.bffOrigin, '/api/ai-desk/items/plan', { headers: { cookie } });
    assert.equal(r3.status, 401);
    assert.equal(r3.json.code, 'not-logged-in');
    assert.equal(world.stats.sessionExchangeCalls, 2);
    assert.equal(world.bff.sessionCache.size, 0);
  } finally {
    await world.close();
  }
});

test('mcp-blobs：MCP 密钥鉴权分块上传、替换清理、按块下载、413 超块拦截与记事本导出（拒绝 secret）', async () => {
  const world = await startAiDeskWorld();
  try {
    const authHeader = { authorization: `Bearer ${world.mcpKey}` };

    // 1. 无效或缺失 Bearer 密钥 -> 401
    const noAuth = await apiJson(world.bffOrigin, '/api/ai-desk/mcp-blobs/upload-init', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fileName: 'a.txt', size: 10 }),
    });
    assert.equal(noAuth.status, 401);

    const badAuth = await apiJson(world.bffOrigin, '/api/ai-desk/mcp-blobs/upload-init', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer mcpk_invalid_key_0000000' },
      body: JSON.stringify({ fileName: 'a.txt', size: 10 }),
    });
    assert.equal(badAuth.status, 401);

    // 2. 分块上传一个带 preview 的 PPTX（> 4 MiB，共 2 块）
    const plainPptx = randomBytes(CHUNK_PLAIN_BYTES + 4096);
    const shaPptx = createHash('sha256').update(plainPptx).digest('hex');
    const previewPdf = Buffer.from('%PDF-1.4\n%slides preview\n%%EOF\n');

    const init = await apiJson(world.bffOrigin, '/api/ai-desk/mcp-blobs/upload-init', {
      method: 'POST',
      headers: { ...authHeader, 'content-type': 'application/json' },
      body: JSON.stringify({
        fileName: 'roadmap.pptx',
        title: '路线图',
        mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        size: plainPptx.length,
        sha256: shaPptx,
        group: '规划',
        previewSize: previewPdf.length,
      }),
    });
    assert.equal(init.status, 200);
    assert.equal(init.json.chunkCount, 2);
    assert.equal(init.json.chunkPlainBytes, CHUNK_PLAIN_BYTES);
    assert.ok(init.json.previewUploadId);
    assert.ok(init.json.previewBlobId);

    // 超出 4 MiB 单块上限立即拒绝 413
    const overChunkRes = await fetch(
      `${world.bffOrigin}/api/ai-desk/mcp-blobs/upload-chunk/${encodeURIComponent(init.json.uploadId)}/0?blobId=${encodeURIComponent(init.json.blobId)}&isLast=0`,
      {
        method: 'PUT',
        headers: { ...authHeader, 'content-type': 'application/octet-stream' },
        body: Buffer.alloc(CHUNK_PLAIN_BYTES + 1),
      },
    );
    assert.equal(overChunkRes.status, 413);

    // 正常分 2 块上传主文件 + 1 块上传预览 PDF
    for (let i = 0; i < 2; i++) {
      const start = i * CHUNK_PLAIN_BYTES;
      const slice = plainPptx.subarray(start, Math.min(plainPptx.length, start + CHUNK_PLAIN_BYTES));
      const putRes = await apiJson(
        world.bffOrigin,
        `/api/ai-desk/mcp-blobs/upload-chunk/${encodeURIComponent(init.json.uploadId)}/${i}?blobId=${encodeURIComponent(init.json.blobId)}&isLast=${i === 1 ? 1 : 0}`,
        {
          method: 'PUT',
          headers: { ...authHeader, 'content-type': 'application/octet-stream' },
          body: slice,
        },
      );
      assert.equal(putRes.status, 200);
      assert.equal(putRes.json.chunk.nextChunk, i + 1);
    }

    const putPrev = await apiJson(
      world.bffOrigin,
      `/api/ai-desk/mcp-blobs/upload-chunk/${encodeURIComponent(init.json.previewUploadId)}/0?blobId=${encodeURIComponent(init.json.previewBlobId)}&isLast=1`,
      {
        method: 'PUT',
        headers: { ...authHeader, 'content-type': 'application/octet-stream' },
        body: previewPdf,
      },
    );
    assert.equal(putPrev.status, 200);

    const complete = await apiJson(world.bffOrigin, '/api/ai-desk/mcp-blobs/upload-complete', {
      method: 'POST',
      headers: { ...authHeader, 'content-type': 'application/json' },
      body: JSON.stringify({
        uploadId: init.json.uploadId,
        blobId: init.json.blobId,
        fileName: 'roadmap.pptx',
        title: '路线图',
        mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        size: plainPptx.length,
        sha256: shaPptx,
        group: '规划',
        previewUploadId: init.json.previewUploadId,
        previewBlobId: init.json.previewBlobId,
        previewSize: previewPdf.length,
      }),
    });
    assert.equal(complete.status, 200);
    assert.equal(complete.json.ok, true);
    assert.equal(complete.json.url, `https://visuhive.com/ai-desk/file/${complete.json.file.id}`);
    assert.equal(complete.json.usage.blobCount, 2);

    // 验证 MCP 密钥缓存生效（除一次无效 key 外，有效 key 仅调用 1 次 resolve）
    assert.equal(world.stats.mcpResolveCalls, 2);

    // 3. 按块解密下载并逐字节比对
    const meta = await apiJson(world.bffOrigin, `/api/ai-desk/mcp-blobs/files/${encodeURIComponent(complete.json.file.id)}`, {
      headers: authHeader,
    });
    assert.equal(meta.status, 200);
    assert.equal(meta.json.file.sha256, shaPptx);

    const c0 = Buffer.from(
      await (await fetch(`${world.bffOrigin}/api/ai-desk/mcp-blobs/files/${encodeURIComponent(complete.json.file.id)}/chunk/0`, { headers: authHeader })).arrayBuffer(),
    );
    const c1 = Buffer.from(
      await (await fetch(`${world.bffOrigin}/api/ai-desk/mcp-blobs/files/${encodeURIComponent(complete.json.file.id)}/chunk/1`, { headers: authHeader })).arrayBuffer(),
    );
    assert.ok(Buffer.concat([c0, c1]).equals(plainPptx));

    // 4. replaceId 覆盖替换且不传 preview：旧主 blob 与旧 previewBlobId 均应清理
    const v2Plain = Buffer.from('v2 pptx content');
    const v2Sha = createHash('sha256').update(v2Plain).digest('hex');
    const init2 = await apiJson(world.bffOrigin, '/api/ai-desk/mcp-blobs/upload-init', {
      method: 'POST',
      headers: { ...authHeader, 'content-type': 'application/json' },
      body: JSON.stringify({
        fileName: 'roadmap-v2.pptx',
        size: v2Plain.length,
        replaceId: complete.json.file.id,
      }),
    });
    assert.equal(init2.status, 200);
    await apiJson(
      world.bffOrigin,
      `/api/ai-desk/mcp-blobs/upload-chunk/${encodeURIComponent(init2.json.uploadId)}/0?blobId=${encodeURIComponent(init2.json.blobId)}&isLast=1`,
      { method: 'PUT', headers: { ...authHeader, 'content-type': 'application/octet-stream' }, body: v2Plain },
    );
    const comp2 = await apiJson(world.bffOrigin, '/api/ai-desk/mcp-blobs/upload-complete', {
      method: 'POST',
      headers: { ...authHeader, 'content-type': 'application/json' },
      body: JSON.stringify({
        uploadId: init2.json.uploadId,
        blobId: init2.json.blobId,
        fileName: 'roadmap-v2.pptx',
        size: v2Plain.length,
        sha256: v2Sha,
        replaceId: complete.json.file.id,
      }),
    });
    assert.equal(comp2.status, 200);
    assert.equal(world.vault.blobs.has(init.json.blobId), false, '旧主 blob 应已清理');
    assert.equal(world.vault.blobs.has(init.json.previewBlobId), false, '旧 previewBlobId 应已清理');
    assert.equal(world.vault.blobs.size, 1);

    // 5. notebook-export：表格输出 RFC 4180 CSV、文档输出 Markdown、严格拒绝 secret
    const csvRes = await fetch(`${world.bffOrigin}/api/ai-desk/mcp-blobs/notebook-export/table`, { headers: authHeader });
    assert.equal(csvRes.status, 200);
    const csvText = await csvRes.text();
    assert.equal(csvText.split('\n')[0], '分类,物品,数量,备注');
    assert.match(csvText, /"笔记本, A5"/);

    const secretRes = await apiJson(world.bffOrigin, '/api/ai-desk/mcp-blobs/notebook-export/doc_secret', {
      headers: authHeader,
    });
    assert.equal(secretRes.status, 404);
    assert.deepEqual(world.stats.leakedForbiddenHeaders, []);
  } finally {
    await world.close();
  }
});

test('浏览器文件接口：多块跨边界 HTTP Range 206/416 流式解密、html/svg 防存储型 XSS 强制 attachment、PATCH 与 DELETE', async () => {
  const world = await startAiDeskWorld();
  try {
    const cookie = `vh_session=${world.sessionToken}`;
    const boot = await apiJson(world.bffOrigin, '/api/ai-desk/bootstrap', { headers: { cookie } });
    const csrf = boot.json.csrfToken;
    const goodOrigin = world.bffOrigin;

    // 构造 3 块大 PDF（8 MiB + 100 KiB）用于跨块 Range 切片测试
    const bigPdf = randomBytes(2 * CHUNK_PLAIN_BYTES + 102_400);
    const pdfFile = world.vault.seedFile({
      id: 'file_bigpdf0001',
      title: '多块大 PDF',
      fileName: 'report.pdf',
      mimeType: 'application/pdf',
      content: bigPdf,
      group: '文档',
    });

    // 构造危险 HTML 与 SVG 与 PPTX（含 PDF 预览）与 0 字节文件
    const htmlFile = world.vault.seedFile({
      id: 'file_evilhtml01',
      title: '危险网页',
      fileName: 'poc.html',
      mimeType: 'text/html',
      content: Buffer.from('<script>alert(1)</script>'),
    });
    const svgFile = world.vault.seedFile({
      id: 'file_evilsvg001',
      title: '矢量图',
      fileName: 'icon.svg',
      mimeType: 'image/svg+xml',
      content: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'),
    });
    const pptxPreviewPdf = Buffer.from('%PDF-1.4\n%pptx-inline-preview\n%%EOF\n');
    const pptxFile = world.vault.seedFile({
      id: 'file_slides0001',
      title: '演示文稿',
      fileName: '季度汇报.pptx',
      mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      content: Buffer.from('PK\x03\x04fake-pptx-bytes'),
      previewContent: pptxPreviewPdf,
    });
    const emptyFile = world.vault.seedFile({
      id: 'file_empty00001',
      title: '空文件',
      fileName: 'empty.txt',
      mimeType: 'text/plain',
      content: Buffer.alloc(0),
    });

    // 1. GET /api/ai-desk/files 返回全部文件与配额
    const listRes = await apiJson(world.bffOrigin, '/api/ai-desk/files', { headers: { cookie } });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json.files.length, 5);
    assert.ok(listRes.json.usage.usedBytes > bigPdf.length);

    // 2. 跨块 Range：跨越 chunk 0 -> chunk 1（4_194_304 边界）
    const callsBeforeR1 = world.stats.vaultCalls.length;
    const r1Start = CHUNK_PLAIN_BYTES - 100;
    const r1End = CHUNK_PLAIN_BYTES + 199;
    const r1 = await fetch(`${world.bffOrigin}/api/ai-desk/files/${pdfFile.id}/content?disposition=inline`, {
      headers: { cookie, range: `bytes=${r1Start}-${r1End}` },
    });
    assert.equal(r1.status, 206);
    assert.equal(r1.headers.get('accept-ranges'), 'bytes');
    assert.equal(r1.headers.get('content-range'), `bytes ${r1Start}-${r1End}/${bigPdf.length}`);
    assert.equal(r1.headers.get('content-length'), String(r1End - r1Start + 1));
    assert.match(r1.headers.get('content-disposition'), /^inline;/);
    assert.equal(r1.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(r1.headers.get('content-security-policy').includes('sandbox'));
    const r1Buf = Buffer.from(await r1.arrayBuffer());
    assert.ok(r1Buf.equals(bigPdf.subarray(r1Start, r1End + 1)), '跨 chunk 0->1 解密切片必须逐字节一致');
    // 确认只向 Vault 请求了 chunks=0..1，没有拉 chunk 2！
    assert.ok(
      world.stats.vaultCalls.slice(callsBeforeR1).some((c) => c.includes(`GET blob:${pdfFile.blobId} chunks=0..1`)),
    );

    // 3. 跨块 Range：跨越 chunk 1 -> chunk 2，确认未拉 chunk 0
    const callsBeforeR2 = world.stats.vaultCalls.length;
    const r2Start = 2 * CHUNK_PLAIN_BYTES - 50;
    const r2End = 2 * CHUNK_PLAIN_BYTES + 120;
    const r2 = await fetch(`${world.bffOrigin}/api/ai-desk/files/${pdfFile.id}/content`, {
      headers: { cookie, range: `bytes=${r2Start}-${r2End}` },
    });
    assert.equal(r2.status, 206);
    assert.ok(Buffer.from(await r2.arrayBuffer()).equals(bigPdf.subarray(r2Start, r2End + 1)));
    assert.ok(
      world.stats.vaultCalls.slice(callsBeforeR2).some((c) => c.includes(`GET blob:${pdfFile.blobId} chunks=1..2`)),
    );

    // 4. 后缀 Range 与越界 416
    const suffixRes = await fetch(`${world.bffOrigin}/api/ai-desk/files/${pdfFile.id}/content`, {
      headers: { cookie, range: 'bytes=-64' },
    });
    assert.equal(suffixRes.status, 206);
    assert.equal(suffixRes.headers.get('content-range'), `bytes ${bigPdf.length - 64}-${bigPdf.length - 1}/${bigPdf.length}`);
    assert.ok(Buffer.from(await suffixRes.arrayBuffer()).equals(bigPdf.subarray(bigPdf.length - 64)));

    const badRange = await fetch(`${world.bffOrigin}/api/ai-desk/files/${pdfFile.id}/content`, {
      headers: { cookie, range: `bytes=${bigPdf.length + 10}-` },
    });
    assert.equal(badRange.status, 416);
    assert.equal(badRange.headers.get('content-range'), `bytes */${bigPdf.length}`);

    // 5. 防存储型 XSS 硬红线：HTML / SVG / PPTX 即使传 ?disposition=inline 也强制 attachment + nosniff
    for (const dangerous of [htmlFile, svgFile, pptxFile]) {
      const res = await fetch(
        `${world.bffOrigin}/api/ai-desk/files/${dangerous.id}/content?disposition=inline`,
        { headers: { cookie } },
      );
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-disposition'), /^attachment;/, `${dangerous.fileName} 必须强制 attachment`);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    }

    // 6. PDF 请求 ?disposition=attachment 时强制下载；PPTX 请求 ?preview=1 允许 inline 渲染 PDF 预览件
    const pdfAtt = await fetch(
      `${world.bffOrigin}/api/ai-desk/files/${pdfFile.id}/content?disposition=attachment`,
      { headers: { cookie } },
    );
    assert.equal(pdfAtt.status, 200);
    assert.match(pdfAtt.headers.get('content-disposition'), /^attachment;/);

    const pptxPrevRes = await fetch(
      `${world.bffOrigin}/api/ai-desk/files/${pptxFile.id}/content?disposition=inline&preview=1`,
      { headers: { cookie } },
    );
    assert.equal(pptxPrevRes.status, 200);
    assert.equal(pptxPrevRes.headers.get('content-type'), 'application/pdf');
    assert.match(pptxPrevRes.headers.get('content-disposition'), /^inline;/);
    assert.equal(pptxPrevRes.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(Buffer.from(await pptxPrevRes.arrayBuffer()).equals(pptxPreviewPdf));

    // 7. 0 字节文件整文件流式返回 200（0 字节），带 Range 返回 416
    const emptyOk = await fetch(`${world.bffOrigin}/api/ai-desk/files/${emptyFile.id}/content`, { headers: { cookie } });
    assert.equal(emptyOk.status, 200);
    assert.equal(emptyOk.headers.get('content-length'), '0');
    assert.equal((await emptyOk.arrayBuffer()).byteLength, 0);
    const emptyRange = await fetch(`${world.bffOrigin}/api/ai-desk/files/${emptyFile.id}/content`, {
      headers: { cookie, range: 'bytes=0-0' },
    });
    assert.equal(emptyRange.status, 416);

    // 8. PATCH 与 DELETE（含 CSRF 拦截）
    const patchNoCsrf = await apiJson(world.bffOrigin, `/api/ai-desk/files/${pptxFile.id}`, {
      method: 'PATCH',
      headers: {
        cookie,
        origin: goodOrigin,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'x-csrf-token': 'bad',
      },
      body: JSON.stringify({ title: '改名失败' }),
    });
    assert.equal(patchNoCsrf.status, 403);

    const patchOk = await apiJson(world.bffOrigin, `/api/ai-desk/files/${pptxFile.id}`, {
      method: 'PATCH',
      headers: {
        cookie,
        origin: goodOrigin,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'x-csrf-token': csrf,
      },
      body: JSON.stringify({ title: '最终版汇报 PPT', group: '重点', summary: '已终审' }),
    });
    assert.equal(patchOk.status, 200);
    assert.equal(patchOk.json.file.title, '最终版汇报 PPT');
    assert.equal(patchOk.json.file.group, '重点');
    assert.equal(patchOk.json.file.summary, '已终审');

    const delOk = await apiJson(world.bffOrigin, `/api/ai-desk/files/${pptxFile.id}`, {
      method: 'DELETE',
      headers: {
        cookie,
        origin: goodOrigin,
        'sec-fetch-site': 'same-origin',
        'x-csrf-token': csrf,
      },
    });
    assert.equal(delOk.status, 200);
    assert.equal(delOk.json.deleted, true);
    assert.equal(world.vault.blobs.has(pptxFile.blobId), false);
    assert.equal(world.vault.blobs.has(pptxFile.previewBlobId), false);
  } finally {
    await world.close();
  }
});

test('review 修复 1：/api/account/internal/mcp/resolve 无 ok:true 且 accessExpiresAt 为 ISO 字符串时正常解析并缓存', async () => {
  let fakeNow = 1_760_000_000_000;
  const world = await startAiDeskWorld({ now: () => fakeNow });
  try {
    // 切换为 ISO-8601 字符串格式返回 accessExpiresAt（且无 ok:true）
    world.mcpSecrets.get(world.mcpKey).isoExpiresAt = true;
    const authHeader = { authorization: `Bearer ${world.mcpKey}` };

    const init1 = await apiJson(world.bffOrigin, '/api/ai-desk/mcp-blobs/upload-init', {
      method: 'POST',
      headers: { ...authHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ fileName: 'iso.txt', size: 5 }),
    });
    assert.equal(init1.status, 200);
    assert.equal(world.stats.mcpResolveCalls, 1);

    // 30s 后仍在缓存窗口内（accessExpiresAt - 20s = +100s），命中缓存不再调 resolve
    fakeNow += 30_000;
    const init2 = await apiJson(world.bffOrigin, '/api/ai-desk/mcp-blobs/upload-init', {
      method: 'POST',
      headers: { ...authHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ fileName: 'iso2.txt', size: 5 }),
    });
    assert.equal(init2.status, 200);
    assert.equal(world.stats.mcpResolveCalls, 1);

    // 超过 accessExpiresAt - 20s 后缓存过期，重新 resolve
    fakeNow += 80_000;
    const init3 = await apiJson(world.bffOrigin, '/api/ai-desk/mcp-blobs/upload-init', {
      method: 'POST',
      headers: { ...authHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ fileName: 'iso3.txt', size: 5 }),
    });
    assert.equal(init3.status, 200);
    assert.equal(world.stats.mcpResolveCalls, 2);
  } finally {
    await world.close();
  }
});

test('review 修复 2：raw TCP 客户端中途断连立即触发 AbortSignal 中断上游 Vault 请求并 cancel ReadableStream', async () => {
  const world = await startAiDeskWorld();
  // 构造 2 块（>4 MiB）文件，第一块立即可读，第二块挂起等待下游继续拉取
  const totalPlain = CHUNK_PLAIN_BYTES + 4096;
  const chunk0Plain = Buffer.alloc(CHUNK_PLAIN_BYTES, 0x41);
  const blobId = `blob_${'e'.repeat(32)}`;
  const frame0 = sealBlobChunk(chunk0Plain, {
    dataKey: world.dataKey.key,
    keyId: world.dataKey.keyId,
    accountId: world.account.id,
    blobId,
    chunkIndex: 0,
    isLast: false,
  });

  world.vault.seed('files.json', {
    version: 1,
    updatedAt: new Date().toISOString(),
    files: [
      {
        id: 'file_earlyclose1',
        blobId,
        title: '流式大文件',
        fileName: 'stream.pdf',
        mimeType: 'application/pdf',
        size: totalPlain,
        sha256: '0'.repeat(64),
        previewBlobId: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ],
  });

  let upstreamCanceled = false;
  let upstreamAborted = false;
  let resolveBoth;
  const bothDone = new Promise((r) => { resolveBoth = r; });
  const checkBoth = () => {
    if (upstreamCanceled && upstreamAborted) resolveBoth();
  };

  // 自定义 fetchImpl：拦截 /api/vault/blobs/<blobId> 返回可控慢流，其余透传到真实测试上游
  const instrumentedFetch = async (url, init = {}) => {
    const urlStr = String(url);
    if (urlStr.includes(`/api/vault/blobs/${blobId}`)) {
      if (init.signal) {
        if (init.signal.aborted) {
          upstreamAborted = true;
          checkBoth();
        } else {
          init.signal.addEventListener('abort', () => {
            upstreamAborted = true;
            checkBoth();
          }, { once: true });
        }
      }
      let sentChunk0 = false;
      const body = new ReadableStream({
        pull(controller) {
          if (!sentChunk0) {
            sentChunk0 = true;
            controller.enqueue(frame0);
            return;
          }
          // 模拟上游后续块缓慢到达，保持流处于打开挂起态直到客户端断连取消
          return new Promise(() => {});
        },
        cancel() {
          upstreamCanceled = true;
          checkBoth();
        },
      });
      return new Response(body, {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'x-vault-blob-size-plain': String(totalPlain),
          'x-vault-blob-size-enc': String(totalPlain + 2 * 41),
          'x-vault-blob-chunk-count': '2',
          'x-vault-blob-start-chunk': '0',
          'x-vault-blob-end-chunk': '1',
        },
      });
    }
    return fetch(url, init);
  };

  const bff = createAiDeskServer({
    accountUrl: world.accountOrigin,
    vaultUrl: world.vaultOrigin,
    internalSecret: world.internalSecret,
    allowedOrigins: ['https://visuhive.com'],
    fetchImpl: instrumentedFetch,
  });
  const addr = await bff.listen(0, '127.0.0.1');

  try {
    await new Promise((resolve, reject) => {
      const socket = net.connect(addr.port, '127.0.0.1', () => {
        socket.write(
          `GET /api/ai-desk/files/file_earlyclose1/content HTTP/1.1\r\n`
          + `Host: 127.0.0.1:${addr.port}\r\n`
          + `Cookie: vh_session=${world.sessionToken}\r\n`
          + `Connection: close\r\n\r\n`,
        );
      });
      let receivedBytes = 0;
      socket.on('data', (chunk) => {
        receivedBytes += chunk.length;
        // 收到响应头与首批明文字节后，立即暴力断开 TCP 连接
        if (receivedBytes > 256) {
          socket.destroy();
          resolve();
        }
      });
      socket.on('error', reject);
    });

    await Promise.race([
      bothDone,
      new Promise((_, reject) => setTimeout(
        () => reject(new Error(`超时未取消上游流：upstreamCanceled=${upstreamCanceled}, upstreamAborted=${upstreamAborted}`)),
        3000,
      )),
    ]);

    assert.equal(upstreamCanceled, true, '客户端断连后应立即 cancel 上游 ReadableStream');
    assert.equal(upstreamAborted, true, '客户端断连后应立即 abort 上游 Vault fetch signal');
  } finally {
    await bff.close();
    await world.close();
  }
});

test('review 修复 3：mimeType 严格 RFC 格式校验，拒绝含 \\r\\n/非法字符写入且读取时安全回退不 500', async () => {
  const world = await startAiDeskWorld();
  try {
    const authHeader = { authorization: `Bearer ${world.mcpKey}` };
    const cookie = `vh_session=${world.sessionToken}`;

    // 1. upload-init 拒绝含 CRLF 或非法空格的 mimeType（返回 400 bad-mime-type）
    for (const badMime of ['text/plain\r\nX-Injected: yes', 'not a mime', 'image/png\nSet-Cookie: a=1', 'bad/type/extra']) {
      const r = await apiJson(world.bffOrigin, '/api/ai-desk/mcp-blobs/upload-init', {
        method: 'POST',
        headers: { ...authHeader, 'content-type': 'application/json' },
        body: JSON.stringify({ fileName: 'demo.bin', size: 4, mimeType: badMime }),
      });
      assert.equal(r.status, 400, `非法 mimeType 应返回 400: ${JSON.stringify(badMime)}`);
      assert.equal(r.json.code, 'bad-mime-type');
    }

    // 2. upload-complete 同样拒绝非法 mimeType
    const init = await apiJson(world.bffOrigin, '/api/ai-desk/mcp-blobs/upload-init', {
      method: 'POST',
      headers: { ...authHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ fileName: 'demo.bin', size: 4 }),
    });
    assert.equal(init.status, 200);
    await apiJson(
      world.bffOrigin,
      `/api/ai-desk/mcp-blobs/upload-chunk/${encodeURIComponent(init.json.uploadId)}/0?blobId=${encodeURIComponent(init.json.blobId)}&isLast=1`,
      { method: 'PUT', headers: { ...authHeader, 'content-type': 'application/octet-stream' }, body: Buffer.from('test') },
    );
    const badComplete = await apiJson(world.bffOrigin, '/api/ai-desk/mcp-blobs/upload-complete', {
      method: 'POST',
      headers: { ...authHeader, 'content-type': 'application/json' },
      body: JSON.stringify({
        uploadId: init.json.uploadId,
        blobId: init.json.blobId,
        fileName: 'demo.bin',
        size: 4,
        sha256: createHash('sha256').update('test').digest('hex'),
        mimeType: 'application/pdf\r\nX-Injected: evil',
      }),
    });
    assert.equal(badComplete.status, 400);
    assert.equal(badComplete.json.code, 'bad-mime-type');

    // 3. 即使 files.json 中已有历史/异常含 \r\n 的 mimeType，content 接口安全回退 application/octet-stream + attachment，绝不 500
    const badFile = world.vault.seedFile({
      id: 'file_badmime0001',
      title: '异常 MIME 文件',
      fileName: 'weird.bin',
      mimeType: 'application/pdf\r\nX-Injected: pwned',
      content: Buffer.from('hello safe bytes'),
    });

    const contentRes = await fetch(
      `${world.bffOrigin}/api/ai-desk/files/${badFile.id}/content?disposition=inline`,
      { headers: { cookie } },
    );
    assert.equal(contentRes.status, 200);
    assert.equal(contentRes.headers.get('content-type'), 'application/octet-stream');
    assert.equal(contentRes.headers.get('x-injected'), null);
    assert.match(contentRes.headers.get('content-disposition'), /^attachment;/);
    assert.equal(contentRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await contentRes.text(), 'hello safe bytes');
  } finally {
    await world.close();
  }
});

test('独立记忆空间 API (/api/ai-desk/memories*)：CRUD、CSRF、ID 校验、409 乐观锁与记事本/文件严格隔离', async () => {
  const world = await startAiDeskWorld();
  try {
    const cookie = `vh_session=${world.sessionToken}`;
    const boot = await apiJson(world.bffOrigin, '/api/ai-desk/bootstrap', {
      headers: { cookie },
    });
    assert.equal(boot.status, 200);
    const csrfToken = boot.json.csrfToken;
    const writeHeaders = {
      cookie,
      origin: world.bffOrigin,
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
      'x-csrf-token': csrfToken,
    };

    // 先记录记事本与文件状态，验证全程零污染
    world.vault.seedFile({
      id: 'file_iso0000001',
      title: '隔离校验文件',
      fileName: 'iso.txt',
      mimeType: 'text/plain',
      content: Buffer.from('unchanged'),
    });
    const nbBefore = structuredClone(world.vault.readDecrypted('notebook.json'));
    const nbVerBefore = world.vault.getMeta('notebook.json').version;
    const filesBefore = structuredClone(world.vault.readDecrypted('files.json'));
    const filesVerBefore = world.vault.getMeta('files.json').version;

    // 1. 初始空列表
    const list0 = await apiJson(world.bffOrigin, '/api/ai-desk/memories', {
      headers: { cookie },
    });
    assert.equal(list0.status, 200);
    assert.deepEqual(list0.json, { ok: true, memories: [] });

    // 2. CSRF 防护：缺 X-CSRF-Token 或错误 Origin 均 403
    const noCsrf = await apiJson(world.bffOrigin, '/api/ai-desk/memories', {
      method: 'POST',
      headers: {
        cookie,
        origin: world.bffOrigin,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ title: '未带 CSRF' }),
    });
    assert.equal(noCsrf.status, 403);
    assert.equal(noCsrf.json.code, 'bad-csrf');

    const badOrigin = await apiJson(world.bffOrigin, '/api/ai-desk/memories', {
      method: 'POST',
      headers: {
        ...writeHeaders,
        origin: 'https://evil.example',
      },
      body: JSON.stringify({ title: '跨源写入' }),
    });
    assert.equal(badOrigin.status, 403);
    assert.equal(badOrigin.json.code, 'bad-origin');

    // 3. 严格 ID 校验：拦截路径穿越与读取 notebook.json / files.json / doc_*
    for (const badId of ['notebook.json', 'files.json', 'doc_readonly', 'plan', 'mem_ab', 'mem_BAD', '..%2Fnotebook.json']) {
      const rGet = await apiJson(world.bffOrigin, `/api/ai-desk/memories/${badId}`, {
        headers: { cookie },
      });
      assert.equal(rGet.status, 400, `GET 非法 memory id 应返回 400: ${badId}`);
      assert.equal(rGet.json.code, 'bad-memory-id');

      const rPut = await apiJson(world.bffOrigin, `/api/ai-desk/memories/${badId}`, {
        method: 'PUT',
        headers: writeHeaders,
        body: JSON.stringify({ title: 'hack', baseVersion: 1 }),
      });
      assert.equal(rPut.status, 400, `PUT 非法 memory id 应返回 400: ${badId}`);
      assert.equal(rPut.json.code, 'bad-memory-id');

      const rDel = await apiJson(world.bffOrigin, `/api/ai-desk/memories/${badId}`, {
        method: 'DELETE',
        headers: {
          cookie,
          origin: world.bffOrigin,
          'sec-fetch-site': 'same-origin',
          'x-csrf-token': csrfToken,
        },
      });
      assert.equal(rDel.status, 400, `DELETE 非法 memory id 应返回 400: ${badId}`);
      assert.equal(rDel.json.code, 'bad-memory-id');
    }

    // 4. POST 新建两条记忆（含超限 413 校验）
    const tooBig = await apiJson(world.bffOrigin, '/api/ai-desk/memories', {
      method: 'POST',
      headers: writeHeaders,
      body: JSON.stringify({ title: '超大', content: 'x'.repeat(256 * 1024 + 1) }),
    });
    assert.equal(tooBig.status, 413);
    assert.equal(tooBig.json.code, 'content-too-large');

    const c1 = await apiJson(world.bffOrigin, '/api/ai-desk/memories', {
      method: 'POST',
      headers: writeHeaders,
      body: JSON.stringify({
        title: '普通项目记忆',
        category: 'project',
        tags: ['VisuHive', 'visuhive', '架构'],
        summary: '第一行\n第二行',
        pinned: false,
        content: '# 项目说明\n服务端托管密钥的落盘加密。',
      }),
    });
    assert.equal(c1.status, 201);
    assert.equal(c1.json.ok, true);
    assert.equal(c1.json.version, 1);
    assert.match(c1.json.memory.id, /^mem_[a-f0-9]{12}$/);
    assert.deepEqual(c1.json.memory.tags, ['VisuHive', '架构']);
    assert.equal(c1.json.memory.summary, '第一行 第二行');

    const c2 = await apiJson(world.bffOrigin, '/api/ai-desk/memories', {
      method: 'POST',
      headers: writeHeaders,
      body: JSON.stringify({
        title: '核心偏好',
        category: 'preferences',
        tags: ['语言'],
        summary: '始终用简体中文',
        pinned: true,
        content: '- 用简体中文回复\n- $E=mc^2$',
      }),
    });
    assert.equal(c2.status, 201);
    const id1 = c1.json.memory.id;
    const id2 = c2.json.memory.id;

    // 5. GET 列表：置顶优先排序
    const list1 = await apiJson(world.bffOrigin, '/api/ai-desk/memories', {
      headers: { cookie },
    });
    assert.equal(list1.status, 200);
    assert.deepEqual(list1.json.memories.map((m) => m.id), [id2, id1]);

    // 6. GET 单条记忆
    const g2 = await apiJson(world.bffOrigin, `/api/ai-desk/memories/${id2}`, {
      headers: { cookie },
    });
    assert.equal(g2.status, 200);
    assert.equal(g2.json.version, 1);
    assert.equal(g2.json.memory.content, '- 用简体中文回复\n- $E=mc^2$');

    // 7. PUT 正常更新 + 409 乐观锁冲突
    const u1 = await apiJson(world.bffOrigin, `/api/ai-desk/memories/${id1}`, {
      method: 'PUT',
      headers: writeHeaders,
      body: JSON.stringify({
        baseVersion: 1,
        title: '重要项目记忆',
        pinned: true,
        content: '# 项目说明\n已更新版本。',
      }),
    });
    assert.equal(u1.status, 200);
    assert.equal(u1.json.version, 2);
    assert.equal(u1.json.memory.title, '重要项目记忆');
    assert.equal(u1.json.memory.pinned, true);

    const conflict = await apiJson(world.bffOrigin, `/api/ai-desk/memories/${id1}`, {
      method: 'PUT',
      headers: writeHeaders,
      body: JSON.stringify({
        baseVersion: 1,
        content: '陈旧草稿',
      }),
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json.code, 'conflict');
    assert.equal(conflict.json.currentVersion, 2);

    // 8. DELETE 删除记忆（含 CSRF 校验）
    const delNoCsrf = await apiJson(world.bffOrigin, `/api/ai-desk/memories/${id1}`, {
      method: 'DELETE',
      headers: { cookie, origin: world.bffOrigin },
    });
    assert.equal(delNoCsrf.status, 403);

    const delOk = await apiJson(world.bffOrigin, `/api/ai-desk/memories/${id1}`, {
      method: 'DELETE',
      headers: {
        cookie,
        origin: world.bffOrigin,
        'sec-fetch-site': 'same-origin',
        'x-csrf-token': csrfToken,
      },
    });
    assert.equal(delOk.status, 200);
    assert.deepEqual(delOk.json, { ok: true, deleted: true, id: id1 });
    assert.equal(world.vault.readDecrypted(id1), null);
    assert.equal(world.vault.getMeta(id1)?.deleted, true);

    const afterDelGet = await apiJson(world.bffOrigin, `/api/ai-desk/memories/${id1}`, {
      headers: { cookie },
    });
    assert.equal(afterDelGet.status, 404);

    // 9. 验证记事本与文件数据完全未受影响
    assert.deepEqual(world.vault.readDecrypted('notebook.json'), nbBefore);
    assert.equal(world.vault.getMeta('notebook.json').version, nbVerBefore);
    assert.deepEqual(world.vault.readDecrypted('files.json'), filesBefore);
    assert.equal(world.vault.getMeta('files.json').version, filesVerBefore);
  } finally {
    await world.close();
  }
});

test('createAiDeskServer：未传 allowedOrigins 时支持 AIDESK_ALLOWED_ORIGINS 环境变量覆盖', async () => {
  const prevAllowed = process.env.AIDESK_ALLOWED_ORIGINS;
  const world = await startAiDeskWorld({ startBff: false });
  let envBff;
  try {
    process.env.AIDESK_ALLOWED_ORIGINS = 'https://desk.selfhosted.example,https://alt.selfhosted.example';
    envBff = createAiDeskServer({
      accountUrl: world.accountOrigin,
      vaultUrl: world.vaultOrigin,
      internalSecret: world.internalSecret,
    });
    const addr = await envBff.listen(0, '127.0.0.1');
    const bffOrigin = `http://127.0.0.1:${addr.port}`;
    const cookie = `vh_session=${world.sessionToken}`;

    const boot = await apiJson(bffOrigin, '/api/ai-desk/bootstrap', {
      headers: { cookie },
    });
    assert.equal(boot.status, 200);
    const csrfToken = boot.json.csrfToken;

    const allowedRes = await apiJson(bffOrigin, '/api/ai-desk/memories', {
      method: 'POST',
      headers: {
        cookie,
        origin: 'https://desk.selfhosted.example',
        'x-csrf-token': csrfToken,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ title: 'EnvAllowedMemory', content: 'ok' }),
    });
    assert.equal(allowedRes.status, 201);

    const rejectedRes = await apiJson(bffOrigin, '/api/ai-desk/memories', {
      method: 'POST',
      headers: {
        cookie,
        origin: 'https://visuhive.com',
        'x-csrf-token': csrfToken,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ title: 'ShouldReject', content: 'nope' }),
    });
    assert.equal(rejectedRes.status, 403);
    assert.equal(rejectedRes.json.code, 'bad-origin');
  } finally {
    if (prevAllowed === undefined) {
      delete process.env.AIDESK_ALLOWED_ORIGINS;
    } else {
      process.env.AIDESK_ALLOWED_ORIGINS = prevAllowed;
    }
    if (envBff) await envBff.close();
    await world.close();
  }
});

test('PATCH /api/ai-desk/items/:id 与 POST /api/ai-desk/groups：归档/恢复、移动分组、重命名、新建分组、plan 防归档、人类可管 read/secret 与 update_time 单调推进', async () => {
  const world = await startAiDeskWorld();
  try {
    const cookie = `vh_session=${world.sessionToken}`;
    const boot = await apiJson(world.bffOrigin, '/api/ai-desk/bootstrap', {
      headers: { cookie },
    });
    assert.equal(boot.status, 200);
    const csrfToken = boot.json.csrfToken;
    const writeHeaders = {
      cookie,
      origin: world.bffOrigin,
      'sec-fetch-site': 'same-origin',
      'x-csrf-token': csrfToken,
      'content-type': 'application/json',
    };

    // 设一个未来时间验证单调推进（+1000ms）
    const initM = world.vault.readDecrypted('notebook.json');
    initM.update_time = '2099-06-01T12:00:00.000Z';
    world.vault.seed('notebook.json', initM);

    // 1. 缺少 CSRF 拒绝
    const noCsrf = await apiJson(world.bffOrigin, '/api/ai-desk/groups', {
      method: 'POST',
      headers: { cookie, origin: world.bffOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ title: '新分组' }),
    });
    assert.equal(noCsrf.status, 403);

    // 2. 新建自定义分组
    const createGrp = await apiJson(world.bffOrigin, '/api/ai-desk/groups', {
      method: 'POST',
      headers: writeHeaders,
      body: JSON.stringify({ title: '阶段归档' }),
    });
    assert.equal(createGrp.status, 201);
    assert.equal(createGrp.json.ok, true);
    const newGid = createGrp.json.group.id;
    assert.match(newGid, /^group_[0-9a-f]{6}$/);
    assert.equal(createGrp.json.updateTime, '2099-06-01T12:00:01.000Z');

    // 重复分组标题返回 409
    const dupGrp = await apiJson(world.bffOrigin, '/api/ai-desk/groups', {
      method: 'POST',
      headers: writeHeaders,
      body: JSON.stringify({ title: '阶段归档' }),
    });
    assert.equal(dupGrp.status, 409);

    // 3. plan 禁止归档
    const archPlan = await apiJson(world.bffOrigin, '/api/ai-desk/items/plan', {
      method: 'PATCH',
      headers: writeHeaders,
      body: JSON.stringify({ archived: true }),
    });
    assert.equal(archPlan.status, 400);
    assert.equal(archPlan.json.code, 'plan-cannot-archive');

    // 4. 禁止移入非文件分组 schedule
    const badMove = await apiJson(world.bffOrigin, '/api/ai-desk/items/notebook.md', {
      method: 'PATCH',
      headers: writeHeaders,
      body: JSON.stringify({ group: 'schedule' }),
    });
    assert.equal(badMove.status, 400);

    // 5. 人类本人允许管理 access="read" / "secret" 条目：移动分组 + 重命名 + 归档
    const patchSecret = await apiJson(world.bffOrigin, '/api/ai-desk/items/doc_secret', {
      method: 'PATCH',
      headers: writeHeaders,
      body: JSON.stringify({ title: '私人备忘（已整理）', group: newGid, archived: true }),
    });
    assert.equal(patchSecret.status, 200);
    assert.equal(patchSecret.json.item.title, '私人备忘（已整理）');
    assert.equal(patchSecret.json.item.group, newGid);
    assert.equal(patchSecret.json.item.groupTitle, '阶段归档');
    assert.equal(patchSecret.json.item.archived, true);
    assert.ok(patchSecret.json.item.archivedAt);
    assert.equal(patchSecret.json.updateTime, '2099-06-01T12:00:02.000Z');

    // 验证不写入 deleted，且底层密文完整保留
    const mAfterArch = world.vault.readDecrypted('notebook.json');
    assert.ok(!(mAfterArch.deleted || []).includes('doc_secret'));
    assert.ok(world.vault.readDecrypted('doc_secret').text.length > 0);

    // GET 单条目应包含 archived / archivedAt 字段
    const getArchItem = await apiJson(world.bffOrigin, '/api/ai-desk/items/doc_secret', {
      headers: { cookie },
    });
    assert.equal(getArchItem.status, 200);
    assert.equal(getArchItem.json.item.archived, true);
    assert.ok(getArchItem.json.item.archivedAt);

    // 6. 取消归档恢复原分组
    const restoreSecret = await apiJson(world.bffOrigin, '/api/ai-desk/items/doc_secret', {
      method: 'PATCH',
      headers: writeHeaders,
      body: JSON.stringify({ archived: false }),
    });
    assert.equal(restoreSecret.status, 200);
    assert.equal(restoreSecret.json.item.archived, false);
    assert.equal(restoreSecret.json.item.archivedAt, null);
    assert.equal(restoreSecret.json.item.group, newGid);

    // 7. 若原自定义分组已删，恢复时自动回退到 doc / sheet
    const mDelGrp = world.vault.readDecrypted('notebook.json');
    mDelGrp.items.find((i) => i.id === 'doc_secret').archived = true;
    mDelGrp.items.find((i) => i.id === 'doc_secret').archived_at = '2026-12-25T00:00:00.000Z';
    mDelGrp.groups = mDelGrp.groups.filter((g) => g.id !== newGid);
    mDelGrp.deleted_groups = [...(mDelGrp.deleted_groups || []), newGid];
    world.vault.seed('notebook.json', mDelGrp);

    const restoreFallback = await apiJson(world.bffOrigin, '/api/ai-desk/items/doc_secret', {
      method: 'PATCH',
      headers: writeHeaders,
      body: JSON.stringify({ archived: false }),
    });
    assert.equal(restoreFallback.status, 200);
    assert.equal(restoreFallback.json.item.group, 'doc');
    assert.equal(restoreFallback.json.item.archived, false);
  } finally {
    await world.close();
  }
});

test('Web BFF 记事本历史、跨 50 版无损 Diff 与恢复（含 CSRF / CAS 409 校验）', async () => {
  const world = await startAiDeskWorld();
  try {
    const cookie = `vh_session=${world.sessionToken}`;
    const boot = await apiJson(world.bffOrigin, '/api/ai-desk/bootstrap', {
      headers: { cookie },
    });
    assert.equal(boot.status, 200);
    const csrfToken = boot.json.csrfToken;
    const writeHeaders = {
      cookie,
      origin: world.bffOrigin,
      'content-type': 'application/json',
      'x-csrf-token': csrfToken,
    };

    const initialDoc = await apiJson(world.bffOrigin, '/api/ai-desk/items/notebook.md', {
      headers: { cookie },
    });
    assert.equal(initialDoc.status, 200);
    const v1Text = initialDoc.json.item.payload.text;
    const expectedTexts = new Map([[1, v1Text]]);

    // 连续 64 次 PUT 更新，使版本推进至 v65（突破 Fake Vault 50 版上限）
    let curVer = initialDoc.json.item.version;
    for (let step = 2; step <= 65; step += 1) {
      const nextText = `${v1Text}\n\n迭代记录 step-${step}`;
      const putRes = await apiJson(world.bffOrigin, '/api/ai-desk/items/notebook.md', {
        method: 'PUT',
        headers: writeHeaders,
        body: JSON.stringify({
          baseVersion: curVer,
          payload: { text: nextText },
          ...(step === 15 ? { summary: '第 15 版显式里程碑摘要' } : {}),
        }),
      });
      assert.equal(putRes.status, 200, `PUT v${step} failed`);
      curVer = putRes.json.item.version;
      expectedTexts.set(curVer, nextText);
    }
    assert.equal(curVer, 65);
    assert.equal(world.vault.itemVersions.get('notebook.md').length, 50, 'Fake Vault 应严格只留最近 50 版');
    assert.equal(world.vault.itemVersions.get('notebook.md')[0].version, 16);

    // 1. GET /history 返回全部 65 版，含显式与自动摘要
    const histRes = await apiJson(world.bffOrigin, '/api/ai-desk/items/notebook.md/history?limit=100', {
      headers: { cookie },
    });
    assert.equal(histRes.status, 200);
    assert.equal(histRes.json.total, 65);
    assert.equal(histRes.json.versions[0].version, 65);
    assert.equal(histRes.json.versions.at(-1).version, 1);
    const v15Entry = histRes.json.versions.find((v) => v.version === 15);
    assert.equal(v15Entry.summary, '第 15 版显式里程碑摘要');

    // 2. GET /versions/1 与 /versions/15（已被 Vault 裁剪）经 hist_<id> 无损还原
    const v1Res = await apiJson(world.bffOrigin, '/api/ai-desk/items/notebook.md/versions/1', {
      headers: { cookie },
    });
    assert.equal(v1Res.status, 200);
    assert.equal(v1Res.json.source, 'ledger');
    assert.equal(v1Res.json.payload.text, expectedTexts.get(1));

    const v15Res = await apiJson(world.bffOrigin, '/api/ai-desk/items/notebook.md/versions/15', {
      headers: { cookie },
    });
    assert.equal(v15Res.status, 200);
    assert.equal(v15Res.json.payload.text, expectedTexts.get(15));

    // 3. GET /diff?from=1&to=65 返回结构化 Unified Diff
    const diffRes = await apiJson(world.bffOrigin, '/api/ai-desk/items/notebook.md/diff?from=1&to=65', {
      headers: { cookie },
    });
    assert.equal(diffRes.status, 200);
    assert.equal(diffRes.json.diff.kind, 'doc');
    assert.equal(diffRes.json.diff.identical, false);
    assert.match(diffRes.json.diff.unified, /\+迭代记录 step-65/);

    // 4. POST /restore 无 CSRF 被拒绝 403，过期 baseVersion 返回 409 Conflict
    const noCsrf = await apiJson(world.bffOrigin, '/api/ai-desk/items/notebook.md/restore', {
      method: 'POST',
      headers: { cookie, origin: world.bffOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ targetVersion: 1, baseVersion: 65 }),
    });
    assert.equal(noCsrf.status, 403);

    const staleCas = await apiJson(world.bffOrigin, '/api/ai-desk/items/notebook.md/restore', {
      method: 'POST',
      headers: writeHeaders,
      body: JSON.stringify({ targetVersion: 1, baseVersion: 10 }),
    });
    assert.equal(staleCas.status, 409);
    assert.equal(staleCas.json.currentVersion, 65);

    // 5. 合法 POST /restore 将已被 Vault 裁掉的 v1 无损恢复为新版本 v66
    const restoreRes = await apiJson(world.bffOrigin, '/api/ai-desk/items/notebook.md/restore', {
      method: 'POST',
      headers: writeHeaders,
      body: JSON.stringify({ targetVersion: 1, baseVersion: 65 }),
    });
    assert.equal(restoreRes.status, 200);
    assert.equal(restoreRes.json.restoredFrom, 1);
    assert.equal(restoreRes.json.item.version, 66);
    assert.equal(restoreRes.json.item.payload.text, expectedTexts.get(1));

    const histAfter = await apiJson(world.bffOrigin, '/api/ai-desk/items/notebook.md/history?limit=5', {
      headers: { cookie },
    });
    assert.equal(histAfter.json.versions[0].version, 66);
    assert.equal(histAfter.json.versions[0].summary, '回滚至第 1 版');
  } finally {
    await world.close();
  }
});

test('DELETE /api/ai-desk/items/:id：永久删除写入 deleted 墓碑、清理 Vault 正文与伴随历史账本 hist_<id>、拒绝 plan、404、CSRF 防护与并发 CAS 409 重试', async () => {
  const world = await startAiDeskWorld();
  try {
    const cookie = `vh_session=${world.sessionToken}`;
    const boot = await apiJson(world.bffOrigin, '/api/ai-desk/bootstrap', {
      headers: { cookie },
    });
    assert.equal(boot.status, 200);
    const csrfToken = boot.json.csrfToken;
    const deleteHeaders = {
      cookie,
      origin: world.bffOrigin,
      'sec-fetch-site': 'same-origin',
      'x-csrf-token': csrfToken,
    };

    // 先对 doc_readonly 做一次 PUT 更新以生成真实伴随历史账本 hist_doc_readonly
    const putRo = await apiJson(world.bffOrigin, '/api/ai-desk/items/doc_readonly', {
      method: 'PUT',
      headers: { ...deleteHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        baseVersion: world.vault.getMeta('doc_readonly').version,
        payload: { text: '# 团队规范\n\n已修订，准备归档后永久删除。' },
        summary: '归档前修订',
      }),
    });
    assert.equal(putRo.status, 200);
    assert.ok(world.vault.readDecrypted('hist_doc_readonly'), 'PUT 后应存在伴随历史账本 hist_doc_readonly');

    // 设置未来 update_time 以验证单调推进（+1000ms）
    const initManifest = world.vault.readDecrypted('notebook.json');
    initManifest.update_time = '2099-07-01T08:00:00.000Z';
    // 同时补充一个不同 id 但 kind === 'plan' 的保护测试项，验证双重校验
    initManifest.items.push({ id: 'plan_alias', kind: 'plan', title: '备用计划', group: 'sheet', access: 'write' });
    // 将 doc_readonly 标记为已归档
    const roEntry = initManifest.items.find((i) => i.id === 'doc_readonly');
    roEntry.archived = true;
    roEntry.archived_at = '2026-12-25T10:00:00.000Z';
    world.vault.seed('notebook.json', initManifest);

    // 1. CSRF / Origin / Sec-Fetch-Site / 未登录防护
    const badOrigin = await apiJson(world.bffOrigin, '/api/ai-desk/items/doc_readonly', {
      method: 'DELETE',
      headers: { ...deleteHeaders, origin: 'https://evil.example' },
    });
    assert.equal(badOrigin.status, 403);
    assert.equal(badOrigin.json.code, 'bad-origin');

    const badFetchSite = await apiJson(world.bffOrigin, '/api/ai-desk/items/doc_readonly', {
      method: 'DELETE',
      headers: { ...deleteHeaders, 'sec-fetch-site': 'cross-site' },
    });
    assert.equal(badFetchSite.status, 403);
    assert.equal(badFetchSite.json.code, 'bad-fetch-site');

    const badCsrf = await apiJson(world.bffOrigin, '/api/ai-desk/items/doc_readonly', {
      method: 'DELETE',
      headers: { cookie, origin: world.bffOrigin, 'sec-fetch-site': 'same-origin' },
    });
    assert.equal(badCsrf.status, 403);
    assert.equal(badCsrf.json.code, 'bad-csrf');

    const unauth = await apiJson(world.bffOrigin, '/api/ai-desk/items/doc_readonly', {
      method: 'DELETE',
      headers: { origin: world.bffOrigin, 'sec-fetch-site': 'same-origin', 'x-csrf-token': csrfToken },
    });
    assert.equal(unauth.status, 401);
    assert.equal(unauth.json.code, 'not-logged-in');

    // 2. 保护核心单例 plan（id === "plan" 与 kind === "plan" 均拒绝）
    const delPlan = await apiJson(world.bffOrigin, '/api/ai-desk/items/plan', {
      method: 'DELETE',
      headers: deleteHeaders,
    });
    assert.equal(delPlan.status, 400);
    assert.equal(delPlan.json.code, 'plan-cannot-delete');

    const delPlanKind = await apiJson(world.bffOrigin, '/api/ai-desk/items/plan_alias', {
      method: 'DELETE',
      headers: deleteHeaders,
    });
    assert.equal(delPlanKind.status, 400);
    assert.equal(delPlanKind.json.code, 'plan-cannot-delete');

    // 3. 不存在、已在 deleted 墓碑中、或保留键返回 404
    for (const missingId of ['no_such_item', 'doc_deleted', 'notebook.json', 'files.json', 'memory.json']) {
      const rMissing = await apiJson(world.bffOrigin, `/api/ai-desk/items/${encodeURIComponent(missingId)}`, {
        method: 'DELETE',
        headers: deleteHeaders,
      });
      assert.equal(rMissing.status, 404, `不存在/已删条目应返回 404: ${missingId}`);
      assert.equal(rMissing.json.code, 'not-found');
    }

    // 4. 成功删除已归档的 read 条目：写入 deleted 墓碑、从 items 移除、推进 update_time、同时清理主条目键与伴随历史账本键 hist_<id>
    const verBefore = world.vault.getMeta('notebook.json').version;
    const delRo = await apiJson(world.bffOrigin, '/api/ai-desk/items/doc_readonly', {
      method: 'DELETE',
      headers: deleteHeaders,
    });
    assert.equal(delRo.status, 200);
    assert.equal(delRo.json.ok, true);
    assert.equal(delRo.json.deleted, true);
    assert.equal(delRo.json.id, 'doc_readonly');
    assert.equal(delRo.json.version, verBefore + 1);
    assert.equal(delRo.json.updateTime, '2099-07-01T08:00:01.000Z');
    assert.ok(!delRo.json.items.some((i) => i.id === 'doc_readonly'));

    const mAfterRo = world.vault.readDecrypted('notebook.json');
    assert.ok(!mAfterRo.items.some((i) => i.id === 'doc_readonly'));
    assert.ok(mAfterRo.deleted.includes('doc_readonly'));
    assert.equal(mAfterRo.deleted.filter((id) => id === 'doc_readonly').length, 1);
    assert.equal(world.vault.readDecrypted('doc_readonly'), null);
    assert.equal(world.vault.getMeta('doc_readonly')?.deleted, true);
    assert.equal(world.vault.readDecrypted('hist_doc_readonly'), null, '伴随历史账本 hist_doc_readonly 应被一并清理');
    assert.equal(world.vault.getMeta('hist_doc_readonly')?.deleted, true, 'hist_doc_readonly 应标记 deleted');

    // 再次删除同一条目返回 404
    const delRoAgain = await apiJson(world.bffOrigin, '/api/ai-desk/items/doc_readonly', {
      method: 'DELETE',
      headers: deleteHeaders,
    });
    assert.equal(delRoAgain.status, 404);

    // 5. 允许删除 secret 条目（无 hist_ 键时忽略 404）与未写入底层 Vault 的空表（忽略主条目与 hist_ 404）
    assert.equal(world.vault.getMeta('hist_doc_secret'), null);
    const delSecret = await apiJson(world.bffOrigin, '/api/ai-desk/items/doc_secret', {
      method: 'DELETE',
      headers: deleteHeaders,
    });
    assert.equal(delSecret.status, 200);
    assert.equal(delSecret.json.deleted, true);
    assert.equal(world.vault.readDecrypted('doc_secret'), null);
    assert.equal(world.vault.getMeta('doc_secret')?.deleted, true);

    assert.equal(world.vault.getMeta('sheet_unwritten'), null);
    const delUnwritten = await apiJson(world.bffOrigin, '/api/ai-desk/items/sheet_unwritten', {
      method: 'DELETE',
      headers: deleteHeaders,
    });
    assert.equal(delUnwritten.status, 200);
    assert.equal(delUnwritten.json.deleted, true);
    assert.ok(world.vault.readDecrypted('notebook.json').deleted.includes('sheet_unwritten'));

    // 6. 并发 CAS 409 重试：拦截首次 PUT notebook.json，抢先由另一设备更新清单后验证重试成功且保留并发变更
    let interceptedPutCount = 0;
    const conflictBff = createAiDeskServer({
      accountUrl: world.accountOrigin,
      vaultUrl: world.vaultOrigin,
      internalSecret: world.internalSecret,
      allowedOrigins: ['https://visuhive.com'],
      fetchImpl: async (url, init) => {
        const href = String(url);
        if (init?.method === 'PUT' && href.endsWith('/api/vault/items/notebook.json') && interceptedPutCount === 0) {
          interceptedPutCount += 1;
          const concurrentManifest = world.vault.readDecrypted('notebook.json');
          concurrentManifest.items.push({
            id: 'doc_concurrent',
            kind: 'doc',
            title: '并发新增文档',
            group: 'doc',
            access: 'write',
          });
          world.vault.seed('notebook.json', concurrentManifest);
        }
        return fetch(url, init);
      },
    });
    const addr = await conflictBff.listen(0, '127.0.0.1');
    const conflictOrigin = `http://127.0.0.1:${addr.port}`;
    try {
      const cBoot = await apiJson(conflictOrigin, '/api/ai-desk/bootstrap', {
        headers: { cookie },
      });
      assert.equal(cBoot.status, 200);
      const cDel = await apiJson(conflictOrigin, '/api/ai-desk/items/notebook.md', {
        method: 'DELETE',
        headers: {
          cookie,
          origin: 'https://visuhive.com',
          'sec-fetch-site': 'same-origin',
          'x-csrf-token': cBoot.json.csrfToken,
        },
      });
      assert.equal(cDel.status, 200);
      assert.equal(cDel.json.deleted, true);
      assert.equal(cDel.json.id, 'notebook.md');
      assert.equal(interceptedPutCount, 1);

      const finalManifest = world.vault.readDecrypted('notebook.json');
      assert.ok(!finalManifest.items.some((i) => i.id === 'notebook.md'));
      assert.ok(finalManifest.deleted.includes('notebook.md'));
      assert.ok(finalManifest.items.some((i) => i.id === 'doc_concurrent'), '并发 CAS 重试不应丢失另一台设备新增的条目');
      assert.equal(world.vault.readDecrypted('notebook.md'), null);
      assert.equal(world.vault.getMeta('notebook.md')?.deleted, true);
    } finally {
      await conflictBff.close();
    }
  } finally {
    await world.close();
  }
});

test('Web BFF 保密条目临时读取授权（/api/ai-desk/secret-access）：查询、approve/reject/revoke、CSRF/Origin 拦截与 409 CAS 重试', async () => {
  let fakeNow = Date.parse('2026-12-26T02:00:00.000Z');
  const world = await startAiDeskWorld({ now: () => fakeNow });
  try {
    const cookie = `vh_session=${world.sessionToken}`;

    // 1. 未登录 401
    const unauth = await apiJson(world.bffOrigin, '/api/ai-desk/secret-access');
    assert.equal(unauth.status, 401);

    // 2. 登录后账本尚不存在 -> 空列表 + serverNow
    const boot = await apiJson(world.bffOrigin, '/api/ai-desk/bootstrap', { headers: { cookie } });
    assert.equal(boot.status, 200);
    const csrfToken = boot.json.csrfToken;
    const writeHeaders = {
      cookie,
      origin: world.bffOrigin,
      'x-csrf-token': csrfToken,
    };

    const emptyRes = await apiJson(world.bffOrigin, '/api/ai-desk/secret-access', { headers: { cookie } });
    assert.equal(emptyRes.status, 200);
    assert.equal(emptyRes.json.serverNow, fakeNow);
    assert.deepEqual(emptyRes.json.pending, []);
    assert.deepEqual(emptyRes.json.active, []);

    // 3. 写入两条加密 pending 请求（模拟外部两把不同 mcpk 触发申请）
    world.vault.seed('secret_access.json', {
      format: 'vh-secret-access-v1',
      updatedAt: fakeNow,
      records: [
        {
          id: 'sreq_aaa111',
          itemId: 'doc_secret',
          itemTitle: '私人备忘',
          itemKind: 'doc',
          keyId: 'key_gemini',
          keyName: 'Gemini Web',
          status: 'pending',
          requestedAt: fakeNow - 5000,
          updatedAt: fakeNow - 5000,
          approvedAt: null,
          expiresAt: null,
          revokedAt: null,
        },
        {
          id: 'sreq_bbb222',
          itemId: 'doc_secret',
          itemTitle: '私人备忘',
          itemKind: 'doc',
          keyId: 'key_other',
          keyName: 'Other Client',
          status: 'pending',
          requestedAt: fakeNow - 2000,
          updatedAt: fakeNow - 2000,
          approvedAt: null,
          expiresAt: null,
          revokedAt: null,
        },
      ],
    });

    const listRes = await apiJson(world.bffOrigin, '/api/ai-desk/secret-access', { headers: { cookie } });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json.pending.length, 2);
    assert.equal(listRes.json.active.length, 0);

    // 4. CSRF 与 Origin 防护：缺 CSRF、错误 CSRF、非法 Origin 全部 403
    const noCsrf = await apiJson(world.bffOrigin, '/api/ai-desk/secret-access/sreq_aaa111/approve', {
      method: 'POST',
      headers: { cookie, origin: world.bffOrigin },
    });
    assert.equal(noCsrf.status, 403);
    assert.equal(noCsrf.json.code, 'bad-csrf');

    const badOrigin = await apiJson(world.bffOrigin, '/api/ai-desk/secret-access/sreq_aaa111/approve', {
      method: 'POST',
      headers: { cookie, origin: 'https://evil.example', 'x-csrf-token': csrfToken },
    });
    assert.equal(badOrigin.status, 403);
    assert.equal(badOrigin.json.code, 'bad-origin');

    // 5. 409 CAS 重试：approve 首次写入遇并发冲突时自动重读合并并成功保留并发新卡
    let injectedConflict = false;
    world.vault.beforePut = (key) => {
      if (key === 'secret_access.json' && !injectedConflict) {
        injectedConflict = true;
        const cur = world.vault.readDecrypted('secret_access.json');
        cur.records.push({
          id: 'sreq_ccc333',
          itemId: 'doc_secret',
          itemTitle: '私人备忘',
          itemKind: 'doc',
          keyId: 'key_concurrent',
          keyName: 'Concurrent Key',
          status: 'pending',
          requestedAt: fakeNow,
          updatedAt: fakeNow,
          approvedAt: null,
          expiresAt: null,
          revokedAt: null,
        });
        world.vault.seed('secret_access.json', cur);
      }
    };

    const approveRes = await apiJson(world.bffOrigin, '/api/ai-desk/secret-access/sreq_aaa111/approve', {
      method: 'POST',
      headers: writeHeaders,
    });
    world.vault.beforePut = null;
    assert.equal(injectedConflict, true, '应真实触发一次 409 CAS 重试');
    assert.equal(approveRes.status, 200);
    assert.equal(approveRes.json.record.status, 'approved');
    assert.equal(approveRes.json.record.approvedAt, fakeNow);
    assert.equal(approveRes.json.record.expiresAt, fakeNow + 300_000);
    assert.equal(approveRes.json.active.length, 1);
    assert.equal(approveRes.json.active[0].id, 'sreq_aaa111');
    assert.equal(approveRes.json.active[0].remainingMs, 300_000);
    // 并发新增的 sreq_ccc333 与原有的 sreq_bbb222 均完整保留
    assert.equal(approveRes.json.pending.length, 2);
    assert.ok(approveRes.json.pending.some((r) => r.id === 'sreq_ccc333'));

    // 6. 时间推进 45 秒：remainingMs 严格按服务端时间减少
    fakeNow += 45_000;
    const midRes = await apiJson(world.bffOrigin, '/api/ai-desk/secret-access', { headers: { cookie } });
    assert.equal(midRes.status, 200);
    assert.equal(midRes.json.active[0].remainingMs, 255_000);

    // 7. reject 拒绝 pending 请求
    const rejectRes = await apiJson(world.bffOrigin, '/api/ai-desk/secret-access/sreq_bbb222/reject', {
      method: 'POST',
      headers: writeHeaders,
    });
    assert.equal(rejectRes.status, 200);
    assert.equal(rejectRes.json.record.status, 'rejected');
    assert.ok(!rejectRes.json.pending.some((r) => r.id === 'sreq_bbb222'));

    // 已拒绝的不可再 approve（409 invalid-state）
    const approveRejected = await apiJson(world.bffOrigin, '/api/ai-desk/secret-access/sreq_bbb222/approve', {
      method: 'POST',
      headers: writeHeaders,
    });
    assert.equal(approveRejected.status, 409);

    // 8. revoke 一键立即锁回
    const revokeRes = await apiJson(world.bffOrigin, '/api/ai-desk/secret-access/sreq_aaa111/revoke', {
      method: 'POST',
      headers: writeHeaders,
    });
    assert.equal(revokeRes.status, 200);
    assert.equal(revokeRes.json.record.status, 'revoked');
    assert.equal(revokeRes.json.record.revokedAt, fakeNow);
    assert.equal(revokeRes.json.record.expiresAt, fakeNow);
    assert.deepEqual(revokeRes.json.active, []);

    // 不存在的 id 返回 404
    const notFound = await apiJson(world.bffOrigin, '/api/ai-desk/secret-access/sreq_missing/revoke', {
      method: 'POST',
      headers: writeHeaders,
    });
    assert.equal(notFound.status, 404);
  } finally {
    await world.close();
  }
});

function browserUploadHeaders(origin, sessionToken, csrf, { json = false } = {}) {
  return {
    cookie: `vh_session=${sessionToken}`,
    origin,
    'sec-fetch-site': 'same-origin',
    'x-csrf-token': csrf,
    'content-type': json ? 'application/json' : 'application/octet-stream',
  };
}

async function browserUploadFile(world, { sessionToken, csrf, fileName, mimeType, content, group, title }) {
  const init = await apiJson(world.bffOrigin, '/api/ai-desk/files/uploads/init', {
    method: 'POST',
    headers: browserUploadHeaders(world.bffOrigin, sessionToken, csrf, { json: true }),
    body: JSON.stringify({ fileName, mimeType, size: content.length }),
  });
  assert.equal(init.status, 200, init.text);
  assert.equal(init.json.chunkPlainBytes, CHUNK_PLAIN_BYTES);
  for (let i = 0; i < init.json.chunkCount; i++) {
    const start = i * CHUNK_PLAIN_BYTES;
    const slice = content.subarray(start, Math.min(content.length, start + CHUNK_PLAIN_BYTES));
    const put = await apiJson(
      world.bffOrigin,
      `/api/ai-desk/files/uploads/${encodeURIComponent(init.json.uploadId)}/chunk/${i}?blobId=${encodeURIComponent(init.json.blobId)}&isLast=${i === init.json.chunkCount - 1 ? 1 : 0}`,
      {
        method: 'PUT',
        headers: browserUploadHeaders(world.bffOrigin, sessionToken, csrf),
        body: slice,
      },
    );
    assert.equal(put.status, 200, put.text);
  }
  const complete = await apiJson(world.bffOrigin, '/api/ai-desk/files/uploads/complete', {
    method: 'POST',
    headers: browserUploadHeaders(world.bffOrigin, sessionToken, csrf, { json: true }),
    body: JSON.stringify({
      uploadId: init.json.uploadId,
      blobId: init.json.blobId,
      fileName,
      mimeType,
      size: content.length,
      sha256: createHash('sha256').update(content).digest('hex'),
      ...(group ? { group } : {}),
      ...(title ? { title } : {}),
    }),
  });
  return { init, complete };
}

test('浏览器 Cookie+CSRF 分块上传：跨 4 MiB 多块、0 字节、SHA-256、Vault 密文零明文、temp 分组、CSRF/Origin/Cookie 拦截与 DELETE 取消回收', async () => {
  const world = await startAiDeskWorld({ seedDefault: false });
  try {
    const cookie = `vh_session=${world.sessionToken}`;
    const boot = await apiJson(world.bffOrigin, '/api/ai-desk/bootstrap', { headers: { cookie } });
    const csrf = boot.json.csrfToken;

    // 1. 鉴权矩阵：无 Cookie 401、缺/错 CSRF 403、跨 Origin 403、init 非 JSON 415；MCP Bearer 不能调用浏览器接口
    const initBody = JSON.stringify({ fileName: 'a.txt', size: 3 });
    const noCookie = await apiJson(world.bffOrigin, '/api/ai-desk/files/uploads/init', {
      method: 'POST',
      headers: { origin: world.bffOrigin, 'content-type': 'application/json', 'x-csrf-token': csrf },
      body: initBody,
    });
    assert.equal(noCookie.status, 401);
    const mcpBearer = await apiJson(world.bffOrigin, '/api/ai-desk/files/uploads/init', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${world.mcpKey}`,
        origin: world.bffOrigin,
        'content-type': 'application/json',
      },
      body: initBody,
    });
    assert.equal(mcpBearer.status, 401);
    for (const badCsrf of [undefined, 'bad-token']) {
      const h = browserUploadHeaders(world.bffOrigin, world.sessionToken, csrf, { json: true });
      if (badCsrf === undefined) delete h['x-csrf-token'];
      else h['x-csrf-token'] = badCsrf;
      const r = await apiJson(world.bffOrigin, '/api/ai-desk/files/uploads/init', {
        method: 'POST',
        headers: h,
        body: initBody,
      });
      assert.equal(r.status, 403);
      assert.equal(r.json.code, 'bad-csrf');
    }
    const badOrigin = await apiJson(world.bffOrigin, '/api/ai-desk/files/uploads/init', {
      method: 'POST',
      headers: {
        ...browserUploadHeaders(world.bffOrigin, world.sessionToken, csrf, { json: true }),
        origin: 'https://evil.example',
      },
      body: initBody,
    });
    assert.equal(badOrigin.status, 403);
    const badCt = await apiJson(world.bffOrigin, '/api/ai-desk/files/uploads/init', {
      method: 'POST',
      headers: browserUploadHeaders(world.bffOrigin, world.sessionToken, csrf),
      body: initBody,
    });
    assert.equal(badCt.status, 415);
    const wrongMethod = await apiJson(world.bffOrigin, '/api/ai-desk/files/uploads/init', {
      headers: { cookie },
    });
    assert.equal(wrongMethod.status, 405);
    assert.equal(world.vault.blobUploads.size, 0, '被拦截的请求不得向 Vault 开启任何上传');

    // 2. 超 512 MiB init 返回 413 blob-too-large，非法 size 返回 400
    const tooBig = await apiJson(world.bffOrigin, '/api/ai-desk/files/uploads/init', {
      method: 'POST',
      headers: browserUploadHeaders(world.bffOrigin, world.sessionToken, csrf, { json: true }),
      body: JSON.stringify({ fileName: 'huge.bin', size: 512 * 1024 * 1024 + 1 }),
    });
    assert.equal(tooBig.status, 413);
    assert.equal(tooBig.json.code, 'blob-too-large');
    const badSize = await apiJson(world.bffOrigin, '/api/ai-desk/files/uploads/init', {
      method: 'POST',
      headers: browserUploadHeaders(world.bffOrigin, world.sessionToken, csrf, { json: true }),
      body: JSON.stringify({ fileName: 'x.bin', size: -1 }),
    });
    assert.equal(badSize.status, 400);

    // 3. 跨 4 MiB 多块（2 块）上传，归入 temp 分组
    const marker = Buffer.from('PLAINTEXT_MARKER_SHOULD_NEVER_HIT_VAULT_0123456789');
    const big = Buffer.concat([randomBytes(CHUNK_PLAIN_BYTES - 100), marker, randomBytes(4096)]);
    const { init, complete } = await browserUploadFile(world, {
      sessionToken: world.sessionToken,
      csrf,
      fileName: 'shot.png',
      mimeType: 'image/png',
      content: big,
      group: 'temp',
    });
    assert.equal(init.json.chunkCount, 2);
    assert.equal(complete.status, 200, complete.text);
    assert.equal(complete.json.ok, true);
    assert.equal(complete.json.file.group, 'temp');
    assert.equal(complete.json.file.size, big.length);
    assert.equal(complete.json.file.mimeType, 'image/png');
    assert.equal(complete.json.file.sha256, createHash('sha256').update(big).digest('hex'));
    assert.match(complete.json.file.id, /^file_[a-f0-9]{16}$/);
    assert.equal(complete.json.url, `https://visuhive.com/ai-desk/file/${complete.json.file.id}`);
    assert.ok(complete.json.usage.usedBytes >= big.length);

    // Vault 内仅有密文：明文标记（跨块边界附近）绝不出现
    const stored = world.vault.blobs.get(complete.json.file.blobId);
    assert.ok(stored, 'Vault 应保存加密 Blob');
    assert.equal(stored.data.includes(marker), false, 'Vault Blob 不得包含明文');
    assert.equal(stored.sizePlain, big.length);

    // 清单已写入，且通过浏览器内容接口可逐字节解密回读
    const list = await apiJson(world.bffOrigin, '/api/ai-desk/files', { headers: { cookie } });
    assert.equal(list.json.files.length, 1);
    assert.equal(list.json.files[0].group, 'temp');
    const readBack = await fetch(`${world.bffOrigin}/api/ai-desk/files/${complete.json.file.id}/content?disposition=inline`, {
      headers: { cookie },
    });
    assert.equal(readBack.status, 200);
    assert.match(readBack.headers.get('content-disposition'), /^inline;/);
    assert.ok(Buffer.from(await readBack.arrayBuffer()).equals(big));

    // 4. 0 字节文件：1 个空块，isLast=1
    const empty = await browserUploadFile(world, {
      sessionToken: world.sessionToken,
      csrf,
      fileName: 'empty.txt',
      content: Buffer.alloc(0),
    });
    assert.equal(empty.init.json.chunkCount, 1);
    assert.equal(empty.complete.status, 200, empty.complete.text);
    assert.equal(empty.complete.json.file.size, 0);
    assert.equal(empty.complete.json.file.mimeType, 'text/plain');
    assert.equal(empty.complete.json.file.group, undefined);

    // 5. 单块超过 4 MiB 立即 413；complete 缺 CSRF 403
    const initOver = await apiJson(world.bffOrigin, '/api/ai-desk/files/uploads/init', {
      method: 'POST',
      headers: browserUploadHeaders(world.bffOrigin, world.sessionToken, csrf, { json: true }),
      body: JSON.stringify({ fileName: 'over.bin', size: 10 }),
    });
    const overChunk = await fetch(
      `${world.bffOrigin}/api/ai-desk/files/uploads/${encodeURIComponent(initOver.json.uploadId)}/chunk/0?blobId=${encodeURIComponent(initOver.json.blobId)}&isLast=1`,
      {
        method: 'PUT',
        headers: browserUploadHeaders(world.bffOrigin, world.sessionToken, csrf),
        body: Buffer.alloc(CHUNK_PLAIN_BYTES + 1),
      },
    );
    assert.equal(overChunk.status, 413);
    const chunkNoCsrf = await fetch(
      `${world.bffOrigin}/api/ai-desk/files/uploads/${encodeURIComponent(initOver.json.uploadId)}/chunk/0?blobId=${encodeURIComponent(initOver.json.blobId)}&isLast=1`,
      {
        method: 'PUT',
        headers: { cookie, origin: world.bffOrigin, 'content-type': 'application/octet-stream' },
        body: Buffer.alloc(10),
      },
    );
    assert.equal(chunkNoCsrf.status, 403);
    const completeNoCsrf = await apiJson(world.bffOrigin, '/api/ai-desk/files/uploads/complete', {
      method: 'POST',
      headers: { cookie, origin: world.bffOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(completeNoCsrf.status, 403);

    // 6. DELETE 取消：先写 1 块再取消，Vault 回收 .part；重复取消幂等 200；缺 CSRF 403
    assert.equal(world.vault.blobUploads.has(initOver.json.uploadId), true);
    const delNoCsrf = await apiJson(
      world.bffOrigin,
      `/api/ai-desk/files/uploads/${encodeURIComponent(initOver.json.uploadId)}`,
      { method: 'DELETE', headers: { cookie, origin: world.bffOrigin } },
    );
    assert.equal(delNoCsrf.status, 403);
    assert.equal(world.vault.blobUploads.has(initOver.json.uploadId), true);
    for (let i = 0; i < 2; i++) {
      const del = await apiJson(
        world.bffOrigin,
        `/api/ai-desk/files/uploads/${encodeURIComponent(initOver.json.uploadId)}`,
        {
          method: 'DELETE',
          headers: {
            cookie,
            origin: world.bffOrigin,
            'sec-fetch-site': 'same-origin',
            'x-csrf-token': csrf,
          },
        },
      );
      assert.equal(del.status, 200);
      assert.deepEqual(del.json, { ok: true });
    }
    assert.equal(world.vault.blobUploads.size, 0, '取消后不应残留任何上传会话');
    assert.equal(world.vault.blobs.has(initOver.json.blobId), false);

    // 7. 既有 /files/:fileId 的 PATCH/DELETE 路由不受影响（uploads 路由先于它匹配）
    const patch = await apiJson(world.bffOrigin, `/api/ai-desk/files/${complete.json.file.id}`, {
      method: 'PATCH',
      headers: browserUploadHeaders(world.bffOrigin, world.sessionToken, csrf, { json: true }),
      body: JSON.stringify({ group: 'docs' }),
    });
    assert.equal(patch.status, 200);
    assert.equal(patch.json.file.group, 'docs');
  } finally {
    await world.close();
  }
});

test('前端纯 TS 流式 Sha256Hasher 与 Node crypto 一致：0 字节、64 字节块边界、任意切片与 >4 MiB', async () => {
  const { Sha256Hasher } = await import('../app/src/sha256.ts');
  const sizes = [0, 1, 3, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 129, 1000, CHUNK_PLAIN_BYTES + 7];
  const steps = [1, 7, 64, 63, 65, 1000, 4096];
  for (const size of sizes) {
    const data = randomBytes(size);
    const hasher = new Sha256Hasher();
    let offset = 0;
    let k = 0;
    while (offset < size) {
      const step = steps[k++ % steps.length];
      hasher.update(data.subarray(offset, Math.min(size, offset + step)));
      offset += step;
    }
    assert.equal(
      hasher.digestHex(),
      createHash('sha256').update(data).digest('hex'),
      `size=${size} 的增量 SHA-256 必须与 Node crypto 一致`,
    );
  }
  assert.equal(
    new Sha256Hasher().digestHex(),
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  );
  const abc = new Sha256Hasher().update(new TextEncoder().encode('abc')).digestHex();
  assert.equal(abc, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  const done = new Sha256Hasher();
  done.digestHex();
  assert.throws(() => done.update(new Uint8Array(1)));
});

// ---------------- File Hub v2：保护锁、内外密钥保密分级、neco-drive 协议、云盘转移与缓存 LRU ----------------

function registerInternalMcpKey(world, tag) {
  const key = `mcpk_${tag}_${'k'.repeat(24)}`;
  world.mcpSecrets.set(key, {
    keyId: `login_${tag}`,
    keyName: tag,
    keyTier: 'internal',
    account: world.account,
    dataKey: world.dataKey,
    revoked: false,
  });
  return key;
}

function seedLocalNecoFile(drive, world, { id, title, fileName, content, cache = null }) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
  const sha = createHash('sha256').update(buf).digest('hex');
  const ref = `${sha.slice(0, 2)}/${sha}`;
  drive.localBlobs.set(ref, buf);
  const item = world.vault.seedFile({
    id,
    backend: 'neco-linux',
    sourceRef: ref,
    title,
    fileName: fileName || `${id}.bin`,
    mimeType: 'application/octet-stream',
    content: buf,
    ...(cache ? { cache } : {}),
  });
  return { item, buf, sha, ref };
}

function createSimulatedNecoDrive(world, internalKey) {
  const localBlobs = new Map(); // sourceRef -> Buffer
  const completedJobs = [];
  const authHeaders = {
    authorization: `Bearer ${internalKey}`,
    'content-type': 'application/json',
    accept: 'application/json',
  };

  async function pollOnce({ waitMs = 200, diskFreeBytes = 500 * 1024 * 1024 * 1024 } = {}) {
    const r = await apiJson(world.bffOrigin, '/api/ai-desk/neco-drive/poll', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ nodeId: 'neco-linux-sim', diskFreeBytes, waitMs }),
    });
    assert.equal(r.status, 200, r.text);
    return r.json.job;
  }

  async function executeJob(job) {
    if (!job) return null;
    if (job.type === 'pull_from_vault') {
      const parts = [];
      for (let i = 0; i < job.chunkCount; i++) {
        const res = await fetch(
          `${world.bffOrigin}/api/ai-desk/neco-drive/jobs/${encodeURIComponent(job.jobId)}/chunk/${i}`,
          { headers: { authorization: `Bearer ${internalKey}` } },
        );
        assert.equal(res.status, 200);
        parts.push(Buffer.from(await res.arrayBuffer()));
      }
      const full = Buffer.concat(parts);
      const sha256 = createHash('sha256').update(full).digest('hex');
      const sourceRef = `${sha256.slice(0, 2)}/${sha256}`;
      localBlobs.set(sourceRef, full);
      const done = await apiJson(
        world.bffOrigin,
        `/api/ai-desk/neco-drive/jobs/${encodeURIComponent(job.jobId)}/complete`,
        {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ ok: true, sourceRef, sha256, size: full.length }),
        },
      );
      assert.equal(done.status, 200, done.text);
      completedJobs.push(job);
      return job;
    }

    if (job.type === 'push_to_vault') {
      const buf = localBlobs.get(job.sourceRef);
      assert.ok(buf, `本地 neco-drive 缺少块：${job.sourceRef}`);
      const chunkPlain = job.chunkPlainBytes || CHUNK_PLAIN_BYTES;
      for (let i = 0; i < job.chunkCount; i++) {
        const start = i * chunkPlain;
        const slice = buf.subarray(start, Math.min(buf.length, start + chunkPlain));
        const isLast = i === job.chunkCount - 1 ? 1 : 0;
        const put = await fetch(
          `${world.bffOrigin}/api/ai-desk/neco-drive/jobs/${encodeURIComponent(job.jobId)}/chunk/${i}?isLast=${isLast}`,
          {
            method: 'PUT',
            headers: {
              authorization: `Bearer ${internalKey}`,
              'content-type': 'application/octet-stream',
            },
            body: slice,
          },
        );
        assert.equal(put.status, 200);
      }
      const done = await apiJson(
        world.bffOrigin,
        `/api/ai-desk/neco-drive/jobs/${encodeURIComponent(job.jobId)}/complete`,
        {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ ok: true, sha256: job.sha256, size: buf.length }),
        },
      );
      assert.equal(done.status, 200, done.text);
      completedJobs.push(job);
      return job;
    }

    if (job.type === 'gc_blobs') {
      let deleted = 0;
      for (const ref of job.unreferencedSourceRefs || []) {
        if (localBlobs.delete(ref)) deleted += 1;
      }
      const done = await apiJson(
        world.bffOrigin,
        `/api/ai-desk/neco-drive/jobs/${encodeURIComponent(job.jobId)}/complete`,
        {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ ok: true, deleted }),
        },
      );
      assert.equal(done.status, 200, done.text);
      completedJobs.push(job);
      return job;
    }

    throw new Error(`Unexpected job type: ${job.type}`);
  }

  /** 在后台跑指定次数的 poll + execute，用于伴随网页端同步等待型请求（如 transfer / 回填）。 */
  function pumpJobs(expectedCount) {
    return (async () => {
      for (let k = 0; k < expectedCount; k++) {
        const job = await pollOnce({ waitMs: 5000 });
        assert.ok(job, `第 ${k + 1}/${expectedCount} 次 pump 未收到任务`);
        await executeJob(job);
      }
    })();
  }

  return { localBlobs, completedJobs, pollOnce, executeJob, pumpJobs };
}

test('File Hub v2：protected 防改锁拦截网页端与 MCP 删除/覆盖、仅网页 PATCH 可解锁，及内外密钥对 secret 文件的分级访问与 5 分钟审批票据', async () => {
  let fakeNow = Date.parse('2026-12-27T10:00:00.000Z');
  const world = await startAiDeskWorld({ now: () => fakeNow, seedDefault: false });
  try {
    const externalKey = world.mcpKey; // 默认 external
    const internalKey = registerInternalMcpKey(world, 'auto_assistant');

    const cookie = `vh_session=${world.sessionToken}`;
    const boot = await apiJson(world.bffOrigin, '/api/ai-desk/bootstrap', { headers: { cookie } });
    const csrf = boot.json.csrfToken;
    const webJsonHeaders = browserUploadHeaders(world.bffOrigin, world.sessionToken, csrf, { json: true });

    const originalBuf = Buffer.from('Secret protected PDF bytes');
    const seeded = world.vault.seedFile({
      id: 'file_prot_sec_01',
      title: '学位认证原件',
      fileName: 'degree.pdf',
      mimeType: 'application/pdf',
      content: originalBuf,
      protected: true,
      access: 'secret',
      group: '証明書',
    });

    // 1. protected=true：网页端 DELETE、网页端 replaceId、MCP external/internal replaceId 一律 403 file-protected（外部对 secret 优先 403 secret-forbidden）
    const webDelProt = await apiJson(world.bffOrigin, `/api/ai-desk/files/${seeded.id}`, {
      method: 'DELETE',
      headers: browserUploadHeaders(world.bffOrigin, world.sessionToken, csrf),
    });
    assert.equal(webDelProt.status, 403);
    assert.equal(webDelProt.json.error, 'file-protected');

    const webReplaceProt = await apiJson(world.bffOrigin, '/api/ai-desk/files/uploads/init', {
      method: 'POST',
      headers: webJsonHeaders,
      body: JSON.stringify({ fileName: 'new.pdf', size: 10, replaceId: seeded.id }),
    });
    assert.equal(webReplaceProt.status, 403);
    assert.equal(webReplaceProt.json.error, 'file-protected');

    const extReplaceSec = await apiJson(world.bffOrigin, '/api/ai-desk/mcp-blobs/upload-init', {
      method: 'POST',
      headers: { authorization: `Bearer ${externalKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ fileName: 'new.pdf', size: 10, replaceId: seeded.id }),
    });
    assert.equal(extReplaceSec.status, 403);
    assert.equal(extReplaceSec.json.error, 'secret-forbidden');

    const intReplaceProt = await apiJson(world.bffOrigin, '/api/ai-desk/mcp-blobs/upload-init', {
      method: 'POST',
      headers: { authorization: `Bearer ${internalKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ fileName: 'new.pdf', size: 10, replaceId: seeded.id }),
    });
    assert.equal(intReplaceProt.status, 403);
    assert.equal(intReplaceProt.json.error, 'file-protected');

    // 2. external 密钥访问 secret 文件：metadata 与 chunk 均触发 403 secret-access-required 并写入 secret_access.json 待批卡片
    const extMetaBlocked = await apiJson(world.bffOrigin, `/api/ai-desk/mcp-blobs/files/${seeded.id}`, {
      headers: { authorization: `Bearer ${externalKey}` },
    });
    assert.equal(extMetaBlocked.status, 403);
    assert.equal(extMetaBlocked.json.error, 'secret-access-required');

    const extChunkBlocked = await apiJson(world.bffOrigin, `/api/ai-desk/mcp-blobs/files/${seeded.id}/chunk/0`, {
      headers: { authorization: `Bearer ${externalKey}` },
    });
    assert.equal(extChunkBlocked.status, 403);
    assert.equal(extChunkBlocked.json.error, 'secret-access-required');

    // 网页端 SecretAccessBar 轮询接口可见该待审批卡片（展示文件名「学位认证原件」）
    const saList = await apiJson(world.bffOrigin, '/api/ai-desk/secret-access', { headers: { cookie } });
    assert.equal(saList.status, 200);
    assert.equal(saList.json.pending.length, 1);
    assert.equal(saList.json.pending[0].itemId, seeded.id);
    assert.equal(saList.json.pending[0].itemTitle, '学位认证原件');
    assert.equal(saList.json.pending[0].itemKind, 'file');

    // internal 密钥免 5 分钟票据直接读取与下载 secret 文件
    const intMetaOk = await apiJson(world.bffOrigin, `/api/ai-desk/mcp-blobs/files/${seeded.id}`, {
      headers: { authorization: `Bearer ${internalKey}` },
    });
    assert.equal(intMetaOk.status, 200);
    assert.equal(intMetaOk.json.file.access, 'secret');
    const intChunkOk = await fetch(`${world.bffOrigin}/api/ai-desk/mcp-blobs/files/${seeded.id}/chunk/0`, {
      headers: { authorization: `Bearer ${internalKey}` },
    });
    assert.equal(intChunkOk.status, 200);
    assert.ok(Buffer.from(await intChunkOk.arrayBuffer()).equals(originalBuf));

    // 网页端批准 5 分钟只读票据 -> external 密钥立即放行读取与下载
    const approveRes = await apiJson(
      world.bffOrigin,
      `/api/ai-desk/secret-access/${encodeURIComponent(saList.json.pending[0].id)}/approve`,
      { method: 'POST', headers: browserUploadHeaders(world.bffOrigin, world.sessionToken, csrf) },
    );
    assert.equal(approveRes.status, 200);

    const extMetaAfter = await apiJson(world.bffOrigin, `/api/ai-desk/mcp-blobs/files/${seeded.id}`, {
      headers: { authorization: `Bearer ${externalKey}` },
    });
    assert.equal(extMetaAfter.status, 200);
    const extChunkAfter = await fetch(`${world.bffOrigin}/api/ai-desk/mcp-blobs/files/${seeded.id}/chunk/0`, {
      headers: { authorization: `Bearer ${externalKey}` },
    });
    assert.equal(extChunkAfter.status, 200);
    assert.ok(Buffer.from(await extChunkAfter.arrayBuffer()).equals(originalBuf));

    // 超过 5 分钟后票据失效，再次拦截 403
    fakeNow += 5 * 60 * 1000 + 1000;
    const extChunkExpired = await apiJson(world.bffOrigin, `/api/ai-desk/mcp-blobs/files/${seeded.id}/chunk/0`, {
      headers: { authorization: `Bearer ${externalKey}` },
    });
    assert.equal(extChunkExpired.status, 403);
    assert.equal(extChunkExpired.json.error, 'secret-access-required');

    // 3. 仅网页端 PATCH 可解除 protected 并允许后续删除；同时拦截 external 密钥连 neco-drive
    const extPoll = await apiJson(world.bffOrigin, '/api/ai-desk/neco-drive/poll', {
      method: 'POST',
      headers: { authorization: `Bearer ${externalKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ waitMs: 0 }),
    });
    assert.equal(extPoll.status, 403);
    assert.equal(extPoll.json.error, 'forbidden-tier');

    const unlockRes = await apiJson(world.bffOrigin, `/api/ai-desk/files/${seeded.id}`, {
      method: 'PATCH',
      headers: webJsonHeaders,
      body: JSON.stringify({ protected: false }),
    });
    assert.equal(unlockRes.status, 200);
    assert.equal(unlockRes.json.file.protected, false);
    assert.equal(unlockRes.json.file.rev, 2);

    const webDelOk = await apiJson(world.bffOrigin, `/api/ai-desk/files/${seeded.id}`, {
      method: 'DELETE',
      headers: browserUploadHeaders(world.bffOrigin, world.sessionToken, csrf),
    });
    assert.equal(webDelOk.status, 200);
    assert.equal(world.vault.blobs.has(seeded.blobId), false);
  } finally {
    await world.close();
  }
});

test('File Hub v2 全链路：模拟 neco-drive（转移零拷贝/释放主存/LRU 淘汰/离线缓存命中/在线按需回填/转正 GC/import-register 去重/active-refs）', async () => {
  let fakeNow = Date.parse('2026-12-27T12:00:00.000Z');
  // 缩小阈值以快速精确验证：<=2000B 自动留缓存，>2000B 立刻删云端块，外部缓存总预算 2500B
  const world = await startAiDeskWorld({
    now: () => fakeNow,
    seedDefault: false,
    bffOptions: {
      autoCacheMaxBytes: 2000,
      externalCacheBudgetBytes: 2500,
      primaryHeadroomBytes: 0,
      necoDriveOnlineWindowMs: 45_000,
    },
  });
  try {
    const internalKey = registerInternalMcpKey(world, 'neco_drive');

    const cookie = `vh_session=${world.sessionToken}`;
    const boot = await apiJson(world.bffOrigin, '/api/ai-desk/bootstrap', { headers: { cookie } });
    const csrf = boot.json.csrfToken;
    const webJsonHeaders = browserUploadHeaders(world.bffOrigin, world.sessionToken, csrf, { json: true });

    const drive = createSimulatedNecoDrive(world, internalKey);

    // 准备 4 个文件：主存保底文件（绝不可被 LRU 误删）、小文件 A（1500B，含 protected=true + access=secret）、小文件 B（1500B）、大文件 C（3000B > autoCacheMaxBytes）
    const primaryBuf = Buffer.alloc(1800, 0x11);
    const smallABuf = Buffer.alloc(1500, 0x22);
    const smallBBuf = Buffer.alloc(1500, 0x33);
    const bigCBuf = Buffer.alloc(3000, 0x44);

    const fPrimary = world.vault.seedFile({
      id: 'file_vh_primary',
      title: '云端主存文件',
      fileName: 'primary.bin',
      mimeType: 'application/octet-stream',
      content: primaryBuf,
    });
    const fSmallA = world.vault.seedFile({
      id: 'file_small_a',
      title: '受保护机密小文件 A',
      fileName: 'small-a.pdf',
      mimeType: 'application/pdf',
      content: smallABuf,
      protected: true,
      access: 'secret',
      group: '証明書',
    });
    const fSmallB = world.vault.seedFile({
      id: 'file_small_b',
      title: '普通小文件 B',
      fileName: 'small-b.txt',
      mimeType: 'text/plain',
      content: smallBBuf,
    });
    const fBigC = world.vault.seedFile({
      id: 'file_big_c',
      title: '超大归档 C',
      fileName: 'big-c.bin',
      mimeType: 'application/octet-stream',
      content: bigCBuf,
    });

    // 1. google-drive 转移被 400 unsupported-backend 拒绝
    const badGdrive = await apiJson(world.bffOrigin, '/api/ai-desk/files/transfer', {
      method: 'POST',
      headers: webJsonHeaders,
      body: JSON.stringify({ ids: [fSmallA.id], targetBackend: 'google-drive' }),
    });
    assert.equal(badGdrive.status, 400);
    assert.equal(badGdrive.json.error, 'unsupported-backend');

    // 2. neco-drive 尚未上线前转移回 503 neco-drive-offline
    const offlineTransfer = await apiJson(world.bffOrigin, '/api/ai-desk/files/transfer', {
      method: 'POST',
      headers: webJsonHeaders,
      body: JSON.stringify({ ids: [fSmallA.id], targetBackend: 'neco-linux' }),
    });
    assert.equal(offlineTransfer.status, 503);
    assert.equal(offlineTransfer.json.error, 'neco-drive-offline');

    // 3. neco-drive 上线（短轮询一次刷新心跳）
    assert.equal(await drive.pollOnce({ waitMs: 0 }), null);
    const listOnline = await apiJson(world.bffOrigin, '/api/ai-desk/files', { headers: { cookie } });
    assert.equal(listOnline.status, 200);
    assert.equal(listOnline.json.necoDrive.online, true);

    // 4. visuhive -> neco-linux：小文件 A（1500B <= 2000B，允许转移 protected=true 文件，零拷贝保留原 blobId 作为 cache）
    const pump1 = drive.pumpJobs(1);
    const trA = await apiJson(world.bffOrigin, '/api/ai-desk/files/transfer', {
      method: 'POST',
      headers: webJsonHeaders,
      body: JSON.stringify({ ids: [fSmallA.id], targetBackend: 'neco-linux' }),
    });
    await pump1;
    assert.equal(trA.status, 200, trA.text);
    const movedA = trA.json.transferred[0];
    assert.equal(movedA.id, fSmallA.id);
    assert.equal(movedA.backend, 'neco-linux');
    assert.equal(movedA.blobId, null);
    assert.equal(movedA.protected, true, '转移后 protected 必须不变');
    assert.equal(movedA.access, 'secret', '转移后 access 必须不变');
    assert.equal(movedA.sha256, fSmallA.sha256);
    assert.equal(movedA.cache.state, 'resident');
    assert.equal(movedA.cache.blobId, fSmallA.blobId, '小文件应零拷贝将原 blobId 直接转为缓存');
    assert.equal(world.vault.blobs.has(fSmallA.blobId), true);
    assert.ok(drive.localBlobs.get(movedA.sourceRef).equals(smallABuf));

    // 5. visuhive -> neco-linux：大文件 C（3000B > 2000B）不留缓存并立即删除云端主存 blob 释放配额
    fakeNow += 5000;
    const pump2 = drive.pumpJobs(1);
    const trC = await apiJson(world.bffOrigin, '/api/ai-desk/files/transfer', {
      method: 'POST',
      headers: webJsonHeaders,
      body: JSON.stringify({ ids: [fBigC.id], targetBackend: 'neco-linux' }),
    });
    await pump2;
    assert.equal(trC.status, 200, trC.text);
    const movedC = trC.json.transferred[0];
    assert.equal(movedC.backend, 'neco-linux');
    assert.equal(movedC.cache.state, 'none');
    assert.equal(movedC.cache.blobId, null);
    assert.equal(world.vault.blobs.has(fBigC.blobId), false, '超 32MiB 阈值文件转移后应立刻删除 Vault 原块释放配额');
    assert.ok(drive.localBlobs.get(movedC.sourceRef).equals(bigCBuf));

    // 6. visuhive -> neco-linux：小文件 B（1500B）触发外部缓存总预算 1500+1500=3000 > 2500 -> LRU 淘汰更旧的 A，绝不触碰主存 fPrimary！
    fakeNow += 5000;
    const pump3 = drive.pumpJobs(1);
    const trB = await apiJson(world.bffOrigin, '/api/ai-desk/files/transfer', {
      method: 'POST',
      headers: webJsonHeaders,
      body: JSON.stringify({ ids: [fSmallB.id], targetBackend: 'neco-linux' }),
    });
    await pump3;
    assert.equal(trB.status, 200, trB.text);
    assert.equal(world.vault.blobs.has(fSmallB.blobId), true, '新转入的 B 保留缓存');
    assert.equal(world.vault.blobs.has(fSmallA.blobId), false, '更旧的外部缓存 A 应被 LRU 淘汰释放');
    assert.equal(world.vault.blobs.has(fPrimary.blobId), true, 'VisuHive 主存文件绝不可被缓存 LRU 淘汰');

    const manifestAfterLru = world.vault.readDecrypted('files.json').files;
    assert.equal(manifestAfterLru.find((f) => f.id === fSmallA.id).cache.state, 'none');
    assert.equal(manifestAfterLru.find((f) => f.id === fSmallB.id).cache.state, 'resident');

    // 7. neco-drive 离线后：命中缓存的 B 依然可在网页端与 MCP 照常下载；未缓存的 A 返回 503 neco-drive-offline
    fakeNow += 60_000; // 超过 45s 在线窗口 -> 离线
    const listOffline = await apiJson(world.bffOrigin, '/api/ai-desk/files', { headers: { cookie } });
    assert.equal(listOffline.json.necoDrive.online, false);
    assert.equal(listOffline.json.cacheUsageBytes, smallBBuf.length);

    const webDlBOffline = await fetch(`${world.bffOrigin}/api/ai-desk/files/${fSmallB.id}/content`, {
      headers: { cookie },
    });
    assert.equal(webDlBOffline.status, 200);
    assert.ok(Buffer.from(await webDlBOffline.arrayBuffer()).equals(smallBBuf));

    const mcpDlBOffline = await fetch(`${world.bffOrigin}/api/ai-desk/mcp-blobs/files/${fSmallB.id}/chunk/0`, {
      headers: { authorization: `Bearer ${internalKey}` },
    });
    assert.equal(mcpDlBOffline.status, 200);
    assert.ok(Buffer.from(await mcpDlBOffline.arrayBuffer()).equals(smallBBuf));

    const webDlAOffline = await apiJson(world.bffOrigin, `/api/ai-desk/files/${fSmallA.id}/content`, {
      headers: { cookie },
    });
    assert.equal(webDlAOffline.status, 503);
    assert.equal(webDlAOffline.json.error, 'neco-drive-offline');

    // 8. neco-drive 重新上线：并发下载未缓存的 A -> 单飞合并仅触发 1 次 push_to_vault 回填缓存并返回正确内容
    assert.equal(await drive.pollOnce({ waitMs: 0 }), null);
    const pumpBackfill = drive.pumpJobs(1);
    const [dlA1, dlA2] = await Promise.all([
      fetch(`${world.bffOrigin}/api/ai-desk/files/${fSmallA.id}/content`, { headers: { cookie } }),
      fetch(`${world.bffOrigin}/api/ai-desk/files/${fSmallA.id}/content`, { headers: { cookie } }),
    ]);
    await pumpBackfill;
    assert.equal(dlA1.status, 200);
    assert.equal(dlA2.status, 200);
    assert.ok(Buffer.from(await dlA1.arrayBuffer()).equals(smallABuf));
    assert.ok(Buffer.from(await dlA2.arrayBuffer()).equals(smallABuf));

    const aAfterFill = world.vault.readDecrypted('files.json').files.find((f) => f.id === fSmallA.id);
    assert.equal(aAfterFill.cache.state, 'resident');
    const cachedABlobId = aAfterFill.cache.blobId;
    assert.ok(cachedABlobId);

    // 9. neco-linux -> visuhive：已缓存的 A 零拷贝原地转正（blobId === cachedABlobId）+ 触发 gc_blobs 清理本地块
    const pumpGcA = drive.pumpJobs(1); // 仅需 1 个 gc_blobs 任务（零 push_to_vault！）
    const trABack = await apiJson(world.bffOrigin, '/api/ai-desk/files/transfer', {
      method: 'POST',
      headers: webJsonHeaders,
      body: JSON.stringify({ ids: [fSmallA.id], targetBackend: 'visuhive' }),
    });
    await pumpGcA;
    assert.equal(trABack.status, 200, trABack.text);
    const promotedA = trABack.json.transferred[0];
    assert.equal(promotedA.backend, 'visuhive');
    assert.equal(promotedA.blobId, cachedABlobId, '已缓存文件应零拷贝原地转正');
    assert.equal(promotedA.sourceRef, null);
    assert.equal(promotedA.cache, null);
    assert.equal(drive.localBlobs.has(movedA.sourceRef), false, '无其他引用时应触发 gc_blobs 回收本地块');

    // 10. import-register 幂等去重 + active-refs 对账接口
    const impBuf = Buffer.from('imported degree translation pdf');
    const impSha = createHash('sha256').update(impBuf).digest('hex');
    const impRef = `${impSha.slice(0, 2)}/${impSha}`;
    drive.localBlobs.set(impRef, impBuf);

    const imp1 = await apiJson(world.bffOrigin, '/api/ai-desk/neco-drive/import-register', {
      method: 'POST',
      headers: { authorization: `Bearer ${internalKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        fileName: 'degree_ja.pdf',
        title: '学位认证报告日语译文',
        mimeType: 'application/pdf',
        size: impBuf.length,
        sha256: impSha,
        sourceRef: impRef,
        group: '出願共通・証明書',
        protected: true,
        access: 'secret',
      }),
    });
    assert.equal(imp1.status, 200, imp1.text);
    assert.equal(imp1.json.deduplicated, false);
    assert.equal(imp1.json.file.backend, 'neco-linux');
    assert.equal(imp1.json.file.protected, true);
    assert.equal(imp1.json.file.access, 'secret');

    // 受保护文件禁止被 import-register 再次覆盖/解锁/改保密级别（返回 403 file-protected）
    const impProtBlocked = await apiJson(world.bffOrigin, '/api/ai-desk/neco-drive/import-register', {
      method: 'POST',
      headers: { authorization: `Bearer ${internalKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        id: imp1.json.file.id,
        fileName: 'degree_ja.pdf',
        title: '学位认证报告日语译文',
        mimeType: 'application/pdf',
        size: impBuf.length,
        sha256: impSha,
        sourceRef: impRef,
        group: '出願共通・証明書',
        protected: false,
        access: 'normal',
      }),
    });
    assert.equal(impProtBlocked.status, 403);
    assert.equal(impProtBlocked.json.error, 'file-protected');

    // 未受保护文件幂等去重原地更新摘要（且禁止通过 import-register 篡改既有条目的 protected/access）
    const impUnprotBuf = Buffer.from('unprotected syllabus pdf');
    const impUnprotSha = createHash('sha256').update(impUnprotBuf).digest('hex');
    const impUnprotRef = `${impUnprotSha.slice(0, 2)}/${impUnprotSha}`;
    drive.localBlobs.set(impUnprotRef, impUnprotBuf);

    const impUnprot1 = await apiJson(world.bffOrigin, '/api/ai-desk/neco-drive/import-register', {
      method: 'POST',
      headers: { authorization: `Bearer ${internalKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        fileName: 'syllabus.pdf',
        title: '课程大纲',
        mimeType: 'application/pdf',
        size: impUnprotBuf.length,
        sha256: impUnprotSha,
        sourceRef: impUnprotRef,
        group: '课程',
      }),
    });
    assert.equal(impUnprot1.status, 200, impUnprot1.text);
    assert.equal(impUnprot1.json.deduplicated, false);

    const impUnprot2 = await apiJson(world.bffOrigin, '/api/ai-desk/neco-drive/import-register', {
      method: 'POST',
      headers: { authorization: `Bearer ${internalKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        fileName: 'syllabus.pdf',
        title: '课程大纲',
        mimeType: 'application/pdf',
        size: impUnprotBuf.length,
        sha256: impUnprotSha,
        sourceRef: impUnprotRef,
        group: '课程',
        summary: '第二次导入更新摘要',
      }),
    });
    assert.equal(impUnprot2.status, 200, impUnprot2.text);
    assert.equal(impUnprot2.json.deduplicated, true);
    assert.equal(impUnprot2.json.file.id, impUnprot1.json.file.id, '幂等去重应原地更新不重复建项');
    assert.equal(impUnprot2.json.file.summary, '第二次导入更新摘要');

    // 11. 审查回归：customId 与非 neco-linux 文件（fPrimary）冲突时返回 409 id-conflict，不产生重复 id，且清理未提交 cacheUpload
    const upInitConflict = await apiJson(world.bffOrigin, '/api/ai-desk/mcp-blobs/upload-init', {
      method: 'POST',
      headers: { authorization: `Bearer ${internalKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ fileName: 'dup.pdf', size: impUnprotBuf.length }),
    });
    assert.equal(upInitConflict.status, 200);
    const idConflictRes = await apiJson(world.bffOrigin, '/api/ai-desk/neco-drive/import-register', {
      method: 'POST',
      headers: { authorization: `Bearer ${internalKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        id: fPrimary.id,
        fileName: 'dup.pdf',
        title: '冲突 ID',
        mimeType: 'application/pdf',
        size: impUnprotBuf.length,
        sha256: impUnprotSha,
        sourceRef: impUnprotRef,
        cacheUpload: { uploadId: upInitConflict.json.uploadId, blobId: upInitConflict.json.blobId },
      }),
    });
    assert.equal(idConflictRes.status, 409);
    assert.equal(idConflictRes.json.error, 'id-conflict');
    assert.equal(world.vault.blobUploads.has(upInitConflict.json.uploadId), false, '冲突拒绝时应中止未提交 cacheUpload');
    assert.equal(
      world.vault.readDecrypted('files.json').files.filter((f) => f.id === fPrimary.id).length,
      1,
      'files.json 中不得出现重复 id',
    );

    const activeRefs = await apiJson(world.bffOrigin, '/api/ai-desk/neco-drive/active-refs', {
      headers: { authorization: `Bearer ${internalKey}` },
    });
    assert.equal(activeRefs.status, 200);
    assert.ok(activeRefs.json.sourceRefs.includes(impRef));
    assert.ok(activeRefs.json.sourceRefs.includes(impUnprotRef));
    assert.ok(activeRefs.json.sourceRefs.includes(movedC.sourceRef));
    assert.ok(!activeRefs.json.sourceRefs.includes(movedA.sourceRef), '已转回 visuhive 的 A 不再出现在 active-refs');
  } finally {
    await world.close();
  }
});

test('File Hub v2 审查回归：neco-linux -> visuhive 零拷贝转移遭遇并发缓存淘汰时硬拒 409 不丢数据不 GC，push_to_vault 冲突时零块泄漏', async () => {
  const fakeNow = Date.parse('2026-12-27T14:00:00.000Z');
  const world = await startAiDeskWorld({ now: () => fakeNow, seedDefault: false });
  try {
    const internalKey = registerInternalMcpKey(world, 'neco_race');
    const cookie = `vh_session=${world.sessionToken}`;
    const boot = await apiJson(world.bffOrigin, '/api/ai-desk/bootstrap', { headers: { cookie } });
    const webJsonHeaders = browserUploadHeaders(world.bffOrigin, world.sessionToken, boot.json.csrfToken, { json: true });
    const drive = createSimulatedNecoDrive(world, internalKey);
    assert.equal(await drive.pollOnce({ waitMs: 0 }), null);

    // 1. 零拷贝分支并发淘汰保护
    const buf1 = Buffer.from('zero-copy-race-file-bytes');
    const sha1 = createHash('sha256').update(buf1).digest('hex');
    const cacheBlob1 = `blob_${'e'.repeat(32)}`;
    world.vault.seedBlob(cacheBlob1, buf1);
    const { item: fRaceZero, ref: ref1 } = seedLocalNecoFile(drive, world, {
      id: 'file_race_zero',
      title: '零拷贝竞态文件',
      content: buf1,
      cache: { state: 'resident', blobId: cacheBlob1, cachedSha256: sha1, cachedAt: new Date(fakeNow).toISOString(), lastAccessedAt: new Date(fakeNow).toISOString() },
    });

    let evictedInjected = false;
    world.vault.beforePut = (key) => {
      if (key === 'files.json' && !evictedInjected) {
        evictedInjected = true;
        const curManifest = world.vault.readDecrypted('files.json');
        curManifest.files.find((f) => f.id === fRaceZero.id).cache = { state: 'none', blobId: null, cachedSha256: null, cachedAt: null, lastAccessedAt: null };
        world.vault.seed('files.json', curManifest);
        world.vault.blobs.delete(cacheBlob1);
      }
    };

    const zeroRaceRes = await apiJson(world.bffOrigin, '/api/ai-desk/files/transfer', {
      method: 'POST',
      headers: webJsonHeaders,
      body: JSON.stringify({ ids: [fRaceZero.id], targetBackend: 'visuhive' }),
    });
    assert.equal(zeroRaceRes.status, 409);
    assert.equal(zeroRaceRes.json.error, 'cache-evicted');
    const afterZero = world.vault.readDecrypted('files.json').files.find((f) => f.id === fRaceZero.id);
    assert.equal(afterZero.backend, 'neco-linux');
    assert.equal(afterZero.blobId, null);
    assert.equal(drive.localBlobs.has(ref1), true, '竞态失败时绝不可触发 gc_blobs 删除本地源');
    assert.equal(await drive.pollOnce({ waitMs: 0 }), null);

    // 2. 非零拷贝 push_to_vault 分支并发内容变更 -> 409 且清理临时 Vault Blob（零泄漏）
    world.vault.beforePut = null;
    const { item: fRacePush, ref: ref2 } = seedLocalNecoFile(drive, world, {
      id: 'file_race_push',
      title: '回填竞态文件',
      content: 'push-race-original-bytes',
    });

    const blobCountBefore = world.vault.blobs.size;
    let mutateInjected = false;
    world.vault.beforePut = (key) => {
      if (key === 'files.json' && !mutateInjected) {
        mutateInjected = true;
        const curManifest = world.vault.readDecrypted('files.json');
        const target = curManifest.files.find((f) => f.id === fRacePush.id);
        const newSha = createHash('sha256').update('concurrently-replaced').digest('hex');
        target.sha256 = newSha;
        target.sourceRef = `${newSha.slice(0, 2)}/${newSha}`;
        world.vault.seed('files.json', curManifest);
      }
    };

    const pumpPush = drive.pumpJobs(1);
    const pushRaceRes = await apiJson(world.bffOrigin, '/api/ai-desk/files/transfer', {
      method: 'POST',
      headers: webJsonHeaders,
      body: JSON.stringify({ ids: [fRacePush.id], targetBackend: 'visuhive' }),
    });
    await pumpPush;
    assert.equal(pushRaceRes.status, 409);
    assert.equal(pushRaceRes.json.error, 'conflict');
    assert.equal(world.vault.blobs.size, blobCountBefore, 'push_to_vault CAS 失败后必须立即清理刚上传的 Vault 块，零泄漏');
    assert.equal(drive.localBlobs.has(ref2), true);
  } finally {
    await world.close();
  }
});

test('File Hub v2 二轮审查回归：缓存回填并发替换防毒化/零泄漏、complete 401 自动续期重试与 poll 提前断连不丢任务', async () => {
  const fakeNow = Date.parse('2026-12-27T16:00:00.000Z');
  const world = await startAiDeskWorld({ now: () => fakeNow, seedDefault: false });
  try {
    const internalKey = registerInternalMcpKey(world, 'neco_r2');
    const cookie = `vh_session=${world.sessionToken}`;
    const drive = createSimulatedNecoDrive(world, internalKey);
    assert.equal(await drive.pollOnce({ waitMs: 0 }), null);

    // 1. 缓存回填期间并发替换为新版本 -> 409 防毒化且零块泄漏
    const { item: fBackfill } = seedLocalNecoFile(drive, world, {
      id: 'file_backfill_race',
      title: '回填防毒化文件',
      content: 'old-version-payload-v1',
    });
    const newBuf = Buffer.from('new-version-payload-v2-longer');
    const newSha = createHash('sha256').update(newBuf).digest('hex');
    const newRef = `${newSha.slice(0, 2)}/${newSha}`;
    drive.localBlobs.set(newRef, newBuf);

    const blobCountStart = world.vault.blobs.size;
    const dlPromise = apiJson(world.bffOrigin, `/api/ai-desk/files/${fBackfill.id}/content`, { headers: { cookie } });
    const job1 = await drive.pollOnce({ waitMs: 5000 });
    assert.ok(job1 && job1.type === 'push_to_vault');
    const curM = world.vault.readDecrypted('files.json');
    Object.assign(curM.files.find((f) => f.id === fBackfill.id), { sha256: newSha, sourceRef: newRef, size: newBuf.length });
    world.vault.seed('files.json', curM);

    await drive.executeJob(job1);
    const dlRes1 = await dlPromise;
    assert.equal(dlRes1.status, 409);
    assert.equal(dlRes1.json.error, 'conflict');
    assert.equal(world.vault.blobs.size, blobCountStart, '过期回填块必须立即从 Vault 删除，零泄漏');
    assert.equal(world.vault.readDecrypted('files.json').files.find((f) => f.id === fBackfill.id).cache.state, 'none');

    // 2. complete 时短期 accessToken 失效触发 Vault 401 -> 自动续期重试成功
    const dlPromise2 = fetch(`${world.bffOrigin}/api/ai-desk/files/${fBackfill.id}/content`, { headers: { cookie } });
    const job2 = await drive.pollOnce({ waitMs: 5000 });
    assert.ok(job2 && job2.type === 'push_to_vault' && job2.sha256 === newSha);

    const putChunkRes = await fetch(
      `${world.bffOrigin}/api/ai-desk/neco-drive/jobs/${encodeURIComponent(job2.jobId)}/chunk/0?isLast=1`,
      { method: 'PUT', headers: { authorization: `Bearer ${internalKey}`, 'content-type': 'application/octet-stream' }, body: newBuf },
    );
    assert.equal(putChunkRes.status, 200);
    for (const info of world.accessTokens.values()) {
      if (info.mcpKey === internalKey) info.revoked = true;
    }

    const completeRetryRes = await apiJson(
      world.bffOrigin,
      `/api/ai-desk/neco-drive/jobs/${encodeURIComponent(job2.jobId)}/complete`,
      { method: 'POST', headers: { authorization: `Bearer ${internalKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ ok: true, sha256: newSha, size: newBuf.length }) },
    );
    assert.equal(completeRetryRes.status, 200, completeRetryRes.text);
    const dlRes2 = await dlPromise2;
    assert.equal(dlRes2.status, 200);
    assert.ok(Buffer.from(await dlRes2.arrayBuffer()).equals(newBuf));

    // 3. 长轮询连接提前中止后，后续任务由新 poller 领走
    const abortCtrl = new AbortController();
    const doomedPoll = fetch(`${world.bffOrigin}/api/ai-desk/neco-drive/poll`, {
      method: 'POST',
      headers: { authorization: `Bearer ${internalKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ waitMs: 5000 }),
      signal: abortCtrl.signal,
    }).catch(() => {});
    await new Promise((r) => setTimeout(r, 40));
    abortCtrl.abort();
    await doomedPoll;
    await new Promise((r) => setTimeout(r, 40));

    const { item: fAfterDisc, buf: buf3 } = seedLocalNecoFile(drive, world, {
      id: 'file_after_disc',
      title: '断连恢复测试文件',
      content: 'after-disconnect-payload',
    });
    const dlPromise3 = fetch(`${world.bffOrigin}/api/ai-desk/files/${fAfterDisc.id}/content`, { headers: { cookie } });
    const job3 = await drive.pollOnce({ waitMs: 5000 });
    assert.ok(job3 && job3.fileId === fAfterDisc.id, '前一个 poller 断连后任务不应丢失，应由新 poller 领走');
    await drive.executeJob(job3);
    const dlRes3 = await dlPromise3;
    assert.equal(dlRes3.status, 200);
    assert.ok(Buffer.from(await dlRes3.arrayBuffer()).equals(buf3));
  } finally {
    await world.close();
  }
});

test('File Hub v2 三轮审查回归：长等待跨短期 accessToken 过期（缓存回填 / neco-linux 覆盖 / 批量转移释放旧块）分段自动续期且绝不重入', async () => {
  const fakeNow = Date.parse('2026-12-27T18:00:00.000Z');
  const world = await startAiDeskWorld({ now: () => fakeNow, seedDefault: false, bffOptions: { autoCacheMaxBytes: 500 } });
  try {
    const internalKey = registerInternalMcpKey(world, 'neco_r3');
    const cookie = `vh_session=${world.sessionToken}`;
    const boot = await apiJson(world.bffOrigin, '/api/ai-desk/bootstrap', { headers: { cookie } });
    const csrf = boot.json.csrfToken;
    const webJsonHeaders = browserUploadHeaders(world.bffOrigin, world.sessionToken, csrf, { json: true });
    const drive = createSimulatedNecoDrive(world, internalKey);
    assert.equal(await drive.pollOnce({ waitMs: 0 }), null);

    const expireBrowserTokens = () => {
      for (const info of world.accessTokens.values()) {
        if (info.sessionHash) info.revoked = true;
      }
    };

    // 1. 缓存回填跨期自动续期
    const { item: fBf, buf: bfBuf } = seedLocalNecoFile(drive, world, {
      id: 'file_exp_bf',
      title: '回填跨期文件',
      content: 'token-expiry-during-backfill-payload',
    });
    const bfDlPromise = fetch(`${world.bffOrigin}/api/ai-desk/files/${fBf.id}/content`, { headers: { cookie } });
    const bfJob = await drive.pollOnce({ waitMs: 5000 });
    assert.ok(bfJob && bfJob.type === 'push_to_vault');
    expireBrowserTokens();
    await drive.executeJob(bfJob);
    const bfDlRes = await bfDlPromise;
    assert.equal(bfDlRes.status, 200);
    assert.ok(Buffer.from(await bfDlRes.arrayBuffer()).equals(bfBuf));
    assert.equal(await drive.pollOnce({ waitMs: 0 }), null);

    // 2. 覆盖 neco-linux 文件跨期自动续期（不重入已消费 completeBlobUpload）
    const newVerBuf = Buffer.from('replaced-version-across-token-expiry');
    const newVerSha = createHash('sha256').update(newVerBuf).digest('hex');
    const repInit = await apiJson(world.bffOrigin, '/api/ai-desk/files/uploads/init', {
      method: 'POST',
      headers: webJsonHeaders,
      body: JSON.stringify({ fileName: 'exp-bf-v2.bin', size: newVerBuf.length, replaceId: fBf.id }),
    });
    assert.equal(repInit.status, 200, repInit.text);
    const repChunk = await fetch(
      `${world.bffOrigin}/api/ai-desk/files/uploads/${encodeURIComponent(repInit.json.uploadId)}/chunk/0?blobId=${encodeURIComponent(repInit.json.blobId)}&isLast=1`,
      { method: 'PUT', headers: browserUploadHeaders(world.bffOrigin, world.sessionToken, csrf), body: newVerBuf },
    );
    assert.equal(repChunk.status, 200);

    const repCompletePromise = apiJson(world.bffOrigin, '/api/ai-desk/files/uploads/complete', {
      method: 'POST',
      headers: webJsonHeaders,
      body: JSON.stringify({ uploadId: repInit.json.uploadId, blobId: repInit.json.blobId, fileName: 'exp-bf-v2.bin', size: newVerBuf.length, sha256: newVerSha, replaceId: fBf.id }),
    });
    const repPullJob = await drive.pollOnce({ waitMs: 5000 });
    assert.ok(repPullJob && repPullJob.type === 'pull_from_vault');
    expireBrowserTokens();
    await drive.executeJob(repPullJob);
    const repGcJob = await drive.pollOnce({ waitMs: 5000 });
    assert.ok(repGcJob && repGcJob.type === 'gc_blobs');
    await drive.executeJob(repGcJob);
    const repCompleteRes = await repCompletePromise;
    assert.equal(repCompleteRes.status, 200, repCompleteRes.text);
    assert.equal(repCompleteRes.json.file.sha256, newVerSha);
    assert.equal(repCompleteRes.json.file.backend, 'neco-linux');

    // 3. 批量云盘转移跨期自动续期且释放旧块
    const fBig1 = world.vault.seedFile({ id: 'file_exp_tr1', title: '大文件1', fileName: 'big1.bin', mimeType: 'application/octet-stream', content: Buffer.alloc(700, 0x55) });
    const fBig2 = world.vault.seedFile({ id: 'file_exp_tr2', title: '大文件2', fileName: 'big2.bin', mimeType: 'application/octet-stream', content: Buffer.alloc(700, 0x66) });
    const trPromise = apiJson(world.bffOrigin, '/api/ai-desk/files/transfer', {
      method: 'POST',
      headers: webJsonHeaders,
      body: JSON.stringify({ ids: [fBig1.id, fBig2.id], targetBackend: 'neco-linux' }),
    });
    for (const expectedId of [fBig1.id, fBig2.id]) {
      const trJob = await drive.pollOnce({ waitMs: 5000 });
      assert.ok(trJob && trJob.fileId === expectedId);
      expireBrowserTokens();
      await drive.executeJob(trJob);
    }
    const trRes = await trPromise;
    assert.equal(trRes.status, 200, trRes.text);
    assert.equal(trRes.json.transferred.length, 2);
    assert.equal(world.vault.blobs.has(fBig1.blobId), false);
    assert.equal(world.vault.blobs.has(fBig2.blobId), false);
    assert.equal(await drive.pollOnce({ waitMs: 0 }), null);
  } finally {
    await world.close();
  }
});

test('Notebook creation: fresh vault, CAS races, fixed plan shape, encrypted history and group rename', async () => {
  const world = await startAiDeskWorld({ seedDefault: false });
  try {
    const cookie = `vh_session=${world.sessionToken}`;
    const boot = await apiJson(world.bffOrigin, '/api/ai-desk/bootstrap', { headers: { cookie } });
    const headers = { cookie, origin: world.bffOrigin, 'content-type': 'application/json', 'x-csrf-token': boot.json.csrfToken };
    const post = (body, endpoint = 'items', method = 'POST', h = headers) =>
      apiJson(world.bffOrigin, `/api/ai-desk/${endpoint}`, { method, headers: h, body: JSON.stringify(body) });
    const doc = { title: '同步笔记', group: 'doc', kind: 'doc' };
    assert.equal((await post(doc, 'items', 'POST', { ...headers, 'x-csrf-token': '' })).status, 403);
    assert.equal((await post({ ...doc, id: 'plan' })).status, 400);
    assert.equal((await post({ ...doc, group: 'schedule' })).status, 409);
    const results = await Promise.all([post(doc), post(doc)]);
    assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
    const created = results.find(r => r.status === 201).json.item;
    assert.deepEqual(world.vault.readDecrypted(created.id), { text: '' });
    assert.ok(world.vault.readDecrypted(`hist_${created.id}`));
    const manifest = world.vault.readDecrypted('notebook.json');
    manifest.items[0].access = 'secret';
    manifest.items[0].archived = true;
    manifest.extra = ['keep'];
    world.vault.seed('notebook.json', manifest);
    const group = (await post({ title: '项目' }, 'groups')).json.group;
    assert.equal((await post({ ...group, previousTitle: '过期', title: '新项目' }, 'groups', 'PATCH')).status, 409);
    const [plan, sheet, rename] = await Promise.all([
      post({ title: '排期', group: group.id, kind: 'plan' }),
      post({ title: '预算', group: group.id, kind: 'sheet' }),
      post({ id: group.id, previousTitle: group.title, title: '新项目' }, 'groups', 'PATCH'),
    ]);
    assert.equal(plan.status, 201);
    assert.equal(sheet.status, 201);
    assert.equal(rename.status, 200);
    assert.deepEqual(world.vault.readDecrypted(plan.json.item.id), { cols: ['状态','任务','时间','备注'], rows: [] });
    assert.equal(plan.json.item.group, group.id);
    assert.equal((await post({ archived: true }, `items/${plan.json.item.id}`, 'PATCH')).status, 400);
    const saved = world.vault.readDecrypted('notebook.json');
    assert.equal(saved.items.length, 3);
    assert.deepEqual(saved.items[0], manifest.items[0]);
    assert.deepEqual(saved.extra, manifest.extra);
    assert.equal(saved.groups.find(g => g.id === group.id).title, '新项目');
  } finally { await world.close(); }
});

test('首次操作重命名内置文件夹可初始化空清单，但不能复活已删除的清单', async t => {
  const world = await startAiDeskWorld({ seedDefault: false });
  t.after(() => world.close());
  const { bffOrigin, vault, sessionToken } = world;
  const cookie = `vh_session=${sessionToken}`;
  const bootstrap = () => apiJson(bffOrigin, '/api/ai-desk/bootstrap', { headers: { cookie } });
  const boot = await bootstrap();
  assert.deepEqual(boot.json.groups, []);
  const defaults = getFileGroups(null);
  const doc = defaults.find(g => g.id === 'doc');
  const rename = () => apiJson(bffOrigin, '/api/ai-desk/groups', {
    method: 'PATCH',
    headers: { cookie, origin: bffOrigin, 'content-type': 'application/json', 'x-csrf-token': boot.json.csrfToken },
    body: JSON.stringify({ id: doc.id, previousTitle: doc.title, title: '研究笔记' }),
  });
  const key = 'notebook.json';
  assert.equal(vault.getMeta(key), null);
  const result = await rename();
  assert.equal(result.status, 200);
  assert.equal(vault.getMeta(key).version, 1);
  assert.deepEqual(vault.readDecrypted(key).items, []);
  assert.deepEqual((await bootstrap()).json.groups, defaults.map(g => g.id === doc.id ? { ...g, title: '研究笔记' } : g));

  const tombstone = { version: 2, deleted: true, data: null };
  vault.items.set(key, tombstone);
  const rejected = await rename();
  assert.equal(rejected.status, 404);
  assert.equal(rejected.json.code, 'no-manifest');
  assert.deepEqual(vault.getMeta(key), { version: 2, deleted: true, data: null });
});
