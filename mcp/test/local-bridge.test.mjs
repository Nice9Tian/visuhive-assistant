import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAiDeskServer } from '../../web/server/bff.mjs';
import { CHUNK_PLAIN_BYTES } from '../blob-crypto.mjs';
import {
  MAX_STDIO_FRAME_BYTES,
  ToolError,
  checkWindowsCredentialAcl,
  createLocalBridge,
  loadCredentials,
  resolveInWorkspace,
  runStdioLoop,
} from '../local-bridge.mjs';
import { INTERNAL, seedSample, startWorld } from './fakes.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_SCRIPT = path.resolve(HERE, '..', 'local-bridge.mjs');

async function makeTempDir(prefix) {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix));
}

test('loadCredentials：POSIX 强制校验 0600/0400 权限并兼容 mcpUrl 自动解析', async () => {
  const tmp = await makeTempDir('vh-cred-test-');
  const wsDir = path.join(tmp, 'workspace');
  await fsp.mkdir(wsDir);
  const credPath = path.join(tmp, 'credentials.json');
  try {
    await fsp.writeFile(
      credPath,
      JSON.stringify({
        mcpUrl: 'https://mcp.visuhive.com/assistant/mcpk_0000000000000000',
        aideskOrigin: 'https://visuhive.com/',
        workspaceRoot: wsDir,
      }),
      { mode: 0o644 },
    );
    await fsp.chmod(credPath, 0o644);

    assert.throws(
      () => loadCredentials(credPath, { platform: 'linux' }),
      /权限过宽.*0600/,
    );

    await fsp.chmod(credPath, 0o600);
    const loaded = loadCredentials(credPath, { platform: 'linux' });
    assert.equal(loaded.mcpKey, 'mcpk_0000000000000000');
    assert.equal(loaded.mcpOrigin, 'https://mcp.visuhive.com');
    assert.equal(loaded.remoteMcpUrl, 'https://mcp.visuhive.com/assistant/mcpk_0000000000000000');
    assert.equal(loaded.aideskOrigin, 'https://visuhive.com');
    assert.equal(loaded.workspaceRoot, fs.realpathSync(wsDir));

    await fsp.chmod(credPath, 0o400);
    assert.equal(loadCredentials(credPath, { platform: 'linux' }).mcpKey, 'mcpk_0000000000000000');
  } finally {
    await fsp.chmod(credPath, 0o600).catch(() => {});
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test('loadCredentials：默认 remoteMcpUrl 不嵌入 mcpKey，并支持 VISUHIVE_MCP_ORIGIN / VISUHIVE_AIDESK_ORIGIN 环境变量覆盖', async () => {
  const tmp = await makeTempDir('vh-cred-env-test-');
  const wsDir = path.join(tmp, 'workspace');
  await fsp.mkdir(wsDir);
  const credPath = path.join(tmp, 'credentials.json');
  try {
    await fsp.writeFile(
      credPath,
      JSON.stringify({
        mcpKey: 'mcpk_header_only_secret_999',
        workspaceRoot: wsDir,
      }),
      { mode: 0o600 },
    );
    await fsp.chmod(credPath, 0o600);

    const defLoaded = loadCredentials(credPath, { platform: 'linux', env: {} });
    assert.equal(defLoaded.mcpOrigin, 'https://mcp.visuhive.com');
    assert.equal(defLoaded.remoteMcpUrl, 'https://mcp.visuhive.com/assistant');
    assert.ok(!defLoaded.remoteMcpUrl.includes(defLoaded.mcpKey), '默认 URL 不得包含 mcpKey');
    assert.equal(defLoaded.aideskOrigin, 'https://visuhive.com');

    const envLoaded = loadCredentials(credPath, {
      platform: 'linux',
      env: {
        VISUHIVE_MCP_ORIGIN: 'https://mcp.selfhosted.example/',
        VISUHIVE_AIDESK_ORIGIN: 'https://desk.selfhosted.example/',
      },
    });
    assert.equal(envLoaded.mcpOrigin, 'https://mcp.selfhosted.example');
    assert.equal(envLoaded.remoteMcpUrl, 'https://mcp.selfhosted.example/assistant');
    assert.equal(envLoaded.aideskOrigin, 'https://desk.selfhosted.example');
    assert.ok(!envLoaded.remoteMcpUrl.includes(envLoaded.mcpKey));

    const envFallbackLoaded = loadCredentials(credPath, {
      platform: 'linux',
      env: {
        AIDESK_PUBLIC_ORIGIN: 'https://public.selfhosted.example/',
      },
    });
    assert.equal(envFallbackLoaded.aideskOrigin, 'https://public.selfhosted.example');
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test('createLocalBridge：forwardRemote 向 /assistant 发送 Authorization: Bearer 头', async () => {
  const tmp = await makeTempDir('vh-bridge-bearer-test-');
  try {
    const calls = [];
    const mockFetch = async (url, init) => {
      calls.push({ url: String(url), init });
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'remote_echo' }] } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const bridge = createLocalBridge({
      credentials: {
        mcpKey: 'mcpk_bearer_secret_xyz',
        mcpOrigin: 'https://mcp.selfhosted.example',
        remoteMcpUrl: 'https://mcp.selfhosted.example/assistant',
        aideskOrigin: 'https://desk.selfhosted.example',
        workspaceRoot: fs.realpathSync(tmp),
      },
      fetchImpl: mockFetch,
    });

    const res = await bridge.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://mcp.selfhosted.example/assistant');
    assert.ok(!calls[0].url.includes('mcpk_bearer_secret_xyz'));
    assert.equal(calls[0].init.headers.authorization, 'Bearer mcpk_bearer_secret_xyz');
    assert.ok(res.result.tools.some((t) => t.name === 'remote_echo'));
    assert.ok(res.result.tools.some((t) => t.name === 'visuhive_file_upload'));
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test('checkWindowsCredentialAcl 与 loadCredentials(win32)：安全 ACL 放行，过宽 ACL 告警并在严格模式抛出异常', async () => {
  const tmp = await makeTempDir('vh-win-acl-test-');
  const wsDir = path.join(tmp, 'workspace');
  await fsp.mkdir(wsDir);
  const credPath = path.join(tmp, 'credentials.json');
  try {
    await fsp.writeFile(
      credPath,
      JSON.stringify({ mcpKey: 'mcpk_win_secret', workspaceRoot: wsDir }),
      { mode: 0o644 },
    );

    const cleanAclOutput = [
      `${credPath} NT AUTHORITY\\SYSTEM:(F)`,
      '             BUILTIN\\Administrators:(F)',
      '             DESKTOP\\alice:(F)',
      '             BUILTIN\\Users:(DENY)(R)',
      '             Everyone:(N)',
      '',
      'Successfully processed 1 files; Failed processing 0 files',
    ].join('\r\n');

    const cleanCheck = checkWindowsCredentialAcl(credPath, {
      execFileSyncImpl: () => cleanAclOutput,
    });
    assert.equal(cleanCheck.ok, true);
    assert.deepEqual(cleanCheck.riskyPrincipals, []);

    let warnOut = '';
    const cleanStderr = { write: (s) => { warnOut += String(s); } };
    const cleanLoaded = loadCredentials(credPath, {
      platform: 'win32',
      execFileSyncImpl: () => cleanAclOutput,
      stderr: cleanStderr,
      env: {},
    });
    assert.equal(cleanLoaded.mcpKey, 'mcpk_win_secret');
    assert.equal(warnOut, '');

    const riskyAclOutput = [
      `${credPath} NT AUTHORITY\\SYSTEM:(F)`,
      '             BUILTIN\\Users:(I)(RX)',
      '             Everyone:(R)',
      '',
      'Successfully processed 1 files; Failed processing 0 files',
    ].join('\r\n');

    const riskyCheck = checkWindowsCredentialAcl(credPath, {
      execFileSyncImpl: () => riskyAclOutput,
    });
    assert.equal(riskyCheck.ok, false);
    assert.deepEqual(riskyCheck.riskyPrincipals, ['BUILTIN\\Users', 'Everyone']);

    warnOut = '';
    loadCredentials(credPath, {
      platform: 'win32',
      execFileSyncImpl: () => riskyAclOutput,
      stderr: cleanStderr,
      env: {},
    });
    assert.match(warnOut, /SECURITY WARNING/);
    assert.match(warnOut, /BUILTIN\\Users/);
    assert.match(warnOut, /icacls/);

    assert.throws(
      () => loadCredentials(credPath, {
        platform: 'win32',
        execFileSyncImpl: () => riskyAclOutput,
        stderr: cleanStderr,
        strictWindowsAcl: true,
        env: {},
      }),
      /BUILTIN\\Users/,
    );

    assert.throws(
      () => loadCredentials(credPath, {
        platform: 'win32',
        execFileSyncImpl: () => riskyAclOutput,
        stderr: cleanStderr,
        env: { VISUHIVE_MCP_STRICT_ACL: '1' },
      }),
      /Everyone/,
    );
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test('runStdioLoop：强制执行最大帧/缓冲区限制并放行合法帧', async () => {
  assert.equal(MAX_STDIO_FRAME_BYTES, 32 * 1024 * 1024);

  const echoBridge = {
    async handleMessage(msg) {
      return { jsonrpc: '2.0', id: msg.id, result: { ok: true } };
    },
  };

  // 1. 合法 NDJSON 与 Content-Length 帧在限制内正常处理
  {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let errText = '';
    const outChunks = [];
    stdout.on('data', (c) => outChunks.push(c));
    const loopPromise = runStdioLoop(echoBridge, {
      stdin,
      stdout,
      stderr: { write: (s) => { errText += String(s); } },
      maxFrameBytes: 1024,
      maxHeaderBytes: 256,
    });
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' })}\n`);
    stdin.end();
    await loopPromise;
    assert.equal(errText, '');
    const parsed = JSON.parse(Buffer.concat(outChunks).toString('utf8').trim());
    assert.deepEqual(parsed, { jsonrpc: '2.0', id: 7, result: { ok: true } });
  }

  // 2. Content-Length 超大立即中止并记录错误
  {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let errText = '';
    const loopPromise = runStdioLoop(echoBridge, {
      stdin,
      stdout,
      stderr: { write: (s) => { errText += String(s); } },
      maxFrameBytes: 1024,
      maxHeaderBytes: 256,
    });
    stdin.write('Content-Length: 99999999\r\n\r\n');
    await loopPromise;
    assert.match(errText, /Content-Length 99999999 exceeds maximum frame size 1024/);
  }

  // 3. 超大无换行 NDJSON 块立即中止而不 OOM
  {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let errText = '';
    const loopPromise = runStdioLoop(echoBridge, {
      stdin,
      stdout,
      stderr: { write: (s) => { errText += String(s); } },
      maxFrameBytes: 1024,
      maxHeaderBytes: 256,
    });
    stdin.write(`{"pad":"${'a'.repeat(1100)}"}`);
    await loopPromise;
    assert.match(errText, /exceeds maximum frame size 1024/);
  }
});

test('resolveInWorkspace：拦截 ../ 穿越、前缀欺骗与软链逃逸', async () => {
  const tmp = await makeTempDir('vh-sandbox-test-');
  const ws = path.join(tmp, 'workspace');
  const wsEvil = path.join(tmp, 'workspace-evil');
  await fsp.mkdir(path.join(ws, 'sub'), { recursive: true });
  await fsp.mkdir(wsEvil, { recursive: true });
  const insideFile = path.join(ws, 'sub', 'ok.txt');
  const outsideFile = path.join(wsEvil, 'secret.txt');
  await fsp.writeFile(insideFile, 'ok');
  await fsp.writeFile(outsideFile, 'secret');

  const escapeFileLink = path.join(ws, 'escape-file.txt');
  const escapeDirLink = path.join(ws, 'escape-dir');
  const danglingLink = path.join(ws, 'dangling-link.txt');
  await fsp.symlink(outsideFile, escapeFileLink);
  await fsp.symlink(wsEvil, escapeDirLink);
  await fsp.symlink(path.join(wsEvil, 'future.txt'), danglingLink);

  try {
    // 合法相对与绝对路径
    assert.equal(resolveInWorkspace(ws, 'sub/ok.txt', { mustExist: true }), fs.realpathSync(insideFile));
    assert.equal(resolveInWorkspace(ws, insideFile, { mustExist: true }), fs.realpathSync(insideFile));
    assert.equal(
      resolveInWorkspace(ws, 'new-dir/output.csv', { mustExist: false }),
      path.join(fs.realpathSync(ws), 'new-dir', 'output.csv'),
    );

    // 拦截 ../ 穿越与前缀欺骗 /workspace-evil
    assert.throws(() => resolveInWorkspace(ws, '../workspace-evil/secret.txt', { mustExist: true }), ToolError);
    assert.throws(() => resolveInWorkspace(ws, outsideFile, { mustExist: true }), ToolError);
    assert.throws(() => resolveInWorkspace(ws, path.join(wsEvil, 'new.txt'), { mustExist: false }), ToolError);

    // 拦截软链逃逸（已存在文件、目录软链、悬空软链）
    assert.throws(() => resolveInWorkspace(ws, 'escape-file.txt', { mustExist: true }), ToolError);
    assert.throws(() => resolveInWorkspace(ws, 'escape-file.txt', { mustExist: false }), ToolError);
    assert.throws(() => resolveInWorkspace(ws, 'escape-dir/new.txt', { mustExist: false }), ToolError);
    assert.throws(() => resolveInWorkspace(ws, 'dangling-link.txt', { mustExist: false }), ToolError);
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test('local-bridge 端到端集成：大文件（>4 MiB）分块上传/重试/替换/下载 + 记事本导出（拒绝 secret）+ 双模式 stdio 传输', async () => {
  const world = await startWorld();
  seedSample(world);

  // 同时挂起真实 AI Desk BFF，连向同一个假 Account 与假 Vault
  const bff = createAiDeskServer({
    accountUrl: world.accountOrigin,
    vaultUrl: world.vaultOrigin,
    internalSecret: INTERNAL,
    publicOrigin: 'https://visuhive.com',
  });
  const bffAddr = await bff.listen(0, '127.0.0.1');
  const aideskOrigin = `http://127.0.0.1:${bffAddr.port}`;

  const tmp = await makeTempDir('vh-bridge-e2e-');
  const ws = path.join(tmp, 'workspace');
  await fsp.mkdir(ws, { recursive: true });
  const credPath = path.join(tmp, 'credentials.json');

  try {
    // 准备一个 > 4 MiB 的大文件（5.2 MiB，跨 2 个 VHB1 块）与一个 PDF 预览件
    const bigBuf = randomBytes(CHUNK_PLAIN_BYTES + 1_250_000);
    const bigSha = createHash('sha256').update(bigBuf).digest('hex');
    const bigFilePath = path.join(ws, 'big-deck.pptx');
    const previewPdfPath = path.join(ws, 'big-deck.pdf');
    await fsp.writeFile(bigFilePath, bigBuf);
    await fsp.writeFile(previewPdfPath, Buffer.from('%PDF-1.4\n%preview content\n%%EOF\n'));

    // 1. 进程内验证 chunk 500 指数退避重试 + replace_id
    let failedChunkOnce = false;
    const flakyFetch = async (url, init) => {
      if (String(url).includes('/upload-chunk/') && String(url).includes('/1?') && !failedChunkOnce) {
        failedChunkOnce = true;
        return new Response(JSON.stringify({ ok: false, code: 'temp-503' }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      }
      return fetch(url, init);
    };

    const bridge = createLocalBridge({
      credentials: {
        mcpKey: world.secret,
        mcpOrigin: world.mcpOrigin,
        remoteMcpUrl: `${world.mcpOrigin}/assistant/${world.secret}`,
        aideskOrigin,
        workspaceRoot: fs.realpathSync(ws),
      },
      fetchImpl: flakyFetch,
      retryBaseDelayMs: 5,
    });

    const uploadMsg = await bridge.handleMessage({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'visuhive_file_upload',
        arguments: {
          local_path: 'big-deck.pptx',
          title: '大型汇报文稿',
          group: '汇报',
          summary: '包含预览 PDF 的 5 MiB 文稿',
          preview_pdf_path: 'big-deck.pdf',
        },
      },
    });
    assert.equal(uploadMsg.result.isError, false, uploadMsg.result.content[0].text);
    assert.equal(failedChunkOnce, true, '应触发了分块 503 重试并成功恢复');
    const idMatch = /id=(file_[a-f0-9]+)/.exec(uploadMsg.result.content[0].text);
    assert.ok(idMatch, `未返回文件 id：${uploadMsg.result.content[0].text}`);
    const uploadedFileId = idMatch[1];
    assert.match(uploadMsg.result.content[0].text, new RegExp(`https://visuhive\\.com/ai-desk/file/${uploadedFileId}`));

    // 2. 分块下载到新子目录并逐字节比对 SHA-256
    const dlMsg = await bridge.handleMessage({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'visuhive_file_download',
        arguments: {
          id: uploadedFileId,
          dest_path: 'downloads/recovered-deck.pptx',
        },
      },
    });
    assert.equal(dlMsg.result.isError, false, dlMsg.result.content[0].text);
    const recovered = await fsp.readFile(path.join(ws, 'downloads', 'recovered-deck.pptx'));
    assert.equal(recovered.length, bigBuf.length);
    assert.equal(createHash('sha256').update(recovered).digest('hex'), bigSha);
    assert.ok(recovered.equals(bigBuf));

    // 3. 记事本导出：表格为干净 RFC 4180 CSV、文档为原文 Markdown、严格拒绝 secret 条目
    const exportCsv = await bridge.handleMessage({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: {
        name: 'visuhive_notebook_export',
        arguments: { id: 'table', dest_path: 'exports/table.csv' },
      },
    });
    assert.equal(exportCsv.result.isError, false, exportCsv.result.content[0].text);
    const csvContent = await fsp.readFile(path.join(ws, 'exports', 'table.csv'), 'utf8');
    assert.equal(csvContent.split('\n')[0], '时间,项目,备注');
    assert.match(csvContent, /12-02,写 \| 报告,"第一行\n第二行"/);

    const exportDoc = await bridge.handleMessage({
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: {
        name: 'visuhive_notebook_export',
        arguments: { id: 'notebook.md', dest_path: 'exports/note.md' },
      },
    });
    assert.equal(exportDoc.result.isError, false);
    assert.equal(
      await fsp.readFile(path.join(ws, 'exports', 'note.md'), 'utf8'),
      '# 笔记\n\n第一段\n苹果三个\n第五行',
    );

    // secret 条目必须被严格拒绝且不写出文件
    const exportSecret = await bridge.handleMessage({
      jsonrpc: '2.0',
      id: 14,
      method: 'tools/call',
      params: {
        name: 'visuhive_notebook_export',
        arguments: { id: 'doc_se0001', dest_path: 'exports/secret.md' },
      },
    });
    assert.equal(exportSecret.result.isError, true);
    assert.equal(fs.existsSync(path.join(ws, 'exports', 'secret.md')), false);

    // 4. 真实子进程 stdio 测试：分别验证 newline-delimited JSON-RPC 与 Content-Length 帧模式
    await fsp.writeFile(
      credPath,
      JSON.stringify({
        mcpKey: world.secret,
        mcpOrigin: world.mcpOrigin,
        aideskOrigin,
        workspaceRoot: ws,
      }),
      { mode: 0o600 },
    );
    await fsp.chmod(credPath, 0o600);

    // 4a. newline-delimited JSON-RPC 模式
    const ndjsonReplies = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [BRIDGE_SCRIPT], {
        env: { ...process.env, VISUHIVE_MCP_CREDENTIALS: credPath },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d.toString('utf8'); });
      child.stderr.on('data', (d) => { err += d.toString('utf8'); });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0) return reject(new Error(`exit ${code}: ${err}`));
        resolve(out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)));
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'visuhive_file_list', arguments: {} } })}\n`);
      child.stdin.end();
    });

    assert.equal(ndjsonReplies.length, 2);
    const toolNames = ndjsonReplies[0].result.tools.map((t) => t.name);
    for (const expectedName of [
      'visuhive_notebook_list',
      'visuhive_file_list',
      'visuhive_file_update',
      'visuhive_file_delete',
      'visuhive_file_upload',
      'visuhive_file_download',
      'visuhive_notebook_export',
    ]) {
      assert.ok(toolNames.includes(expectedName), `tools/list 应包含 ${expectedName}`);
    }
    const download = ndjsonReplies[0].result.tools.find((t) => t.name === 'visuhive_file_download');
    assert.match(download.description, /4 MiB.*分块解密.*本机工作区.*SHA-256.*原子落盘/);
    assert.match(download.description, /本机 neco-drive.*只读快路径/);
    assert.match(download.description, /本机个人助手.*internal.*可直接下载.*\[保密\].*🔒已保护.*不触发审批弹窗/);
    assert.match(download.description, /仅外部密钥.*external.*受 \[保密\] 限制/);
    assert.match(download.description, /不要仅因.*\[保密\].*🔒已保护.*跳过调用.*直接调用.*以后端实际返回为准/);
    assert.match(ndjsonReplies[1].result.content[0].text, /大型汇报文稿/);

    // 4b. Content-Length 帧模式
    const clRawOut = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [BRIDGE_SCRIPT], {
        env: { ...process.env, VISUHIVE_MCP_CREDENTIALS: credPath },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const chunks = [];
      let err = '';
      child.stdout.on('data', (d) => chunks.push(d));
      child.stderr.on('data', (d) => { err += d.toString('utf8'); });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0) return reject(new Error(`exit ${code}: ${err}`));
        resolve(Buffer.concat(chunks).toString('utf8'));
      });
      const reqPayload = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping' }), 'utf8');
      child.stdin.write(`Content-Length: ${reqPayload.length}\r\n\r\n`);
      child.stdin.write(reqPayload);
      child.stdin.end();
    });
    assert.match(clRawOut, /^Content-Length: \d+\r\n\r\n/);
    const clBody = JSON.parse(clRawOut.split('\r\n\r\n')[1]);
    assert.deepEqual(clBody, { jsonrpc: '2.0', id: 99, result: {} });

    // 5. 校验本机桥无阻塞透传 include_archived / archived_only 与 5 种新 batch 元数据 op
    const bridgeBatch = await bridge.handleMessage({
      jsonrpc: '2.0',
      id: 201,
      method: 'tools/call',
      params: {
        name: 'visuhive_batch_write',
        arguments: {
          operations: [
            { op: 'group_create', title: '本机桥专题' },
            { op: 'item_move_group', id: 'notebook.md', group: '本机桥专题' },
            { op: 'item_rename', id: 'notebook.md', new_title: '本机桥重命名文档' },
            { op: 'item_archive', id: 'notebook.md' },
          ],
        },
      },
    });
    assert.ok(!bridgeBatch.result.isError, JSON.stringify(bridgeBatch));

    const bridgeListArch = await bridge.handleMessage({
      jsonrpc: '2.0',
      id: 202,
      method: 'tools/call',
      params: {
        name: 'visuhive_notebook_list',
        arguments: { archived_only: true },
      },
    });
    assert.ok(!bridgeListArch.result.isError);
    assert.match(bridgeListArch.result.content[0].text, /\[已归档\] 本机桥重命名文档.*本机桥专题/);

    const bridgeUnarch = await bridge.handleMessage({
      jsonrpc: '2.0',
      id: 203,
      method: 'tools/call',
      params: {
        name: 'visuhive_batch_write',
        arguments: {
          operations: [{ op: 'item_unarchive', id: 'notebook.md' }],
        },
      },
    });
    assert.ok(!bridgeUnarch.result.isError);
    assert.equal(world.vault.read('notebook.json').items.find((i) => i.id === 'notebook.md').archived, undefined);
  } finally {
    await bff.close();
    await world.close();
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test('local-bridge 本机 neco-drive 只读快路径：零网络分块直读、SHA-256 篡改硬拦与本地目录缺失自动回退远端分块下载', async () => {
  const tmp = await makeTempDir('vh-neco-fastpath-');
  const ws = path.join(tmp, 'workspace');
  const driveRoot = path.join(tmp, 'neco-drive');
  await fsp.mkdir(ws, { recursive: true });

  const plain = Buffer.from('Hello from neco-linux local fast path!\n'.repeat(200));
  const sha = createHash('sha256').update(plain).digest('hex');
  const sourceRef = `${sha.slice(0, 2)}/${sha}`;
  const blobPath = path.join(driveRoot, 'blobs', sourceRef);
  await fsp.mkdir(path.dirname(blobPath), { recursive: true });
  await fsp.writeFile(blobPath, plain);

  const fakeMeta = {
    ok: true,
    file: {
      id: 'file_neco_fast01',
      backend: 'neco-linux',
      sourceRef,
      blobId: null,
      title: '本机快路径文件',
      fileName: 'fast.txt',
      mimeType: 'text/plain',
      size: plain.length,
      sha256: sha,
    },
  };

  try {
    // 1. 命中本机 necoDriveRoot/blobs/<sourceRef>：仅发 1 次元数据请求，0 次 chunk 请求
    const fetchedUrls = [];
    const mockFetch = async (url) => {
      const s = String(url);
      fetchedUrls.push(s);
      if (s.endsWith('/api/ai-desk/mcp-blobs/files/file_neco_fast01')) {
        return new Response(JSON.stringify(fakeMeta), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (s.endsWith('/api/ai-desk/mcp-blobs/files/file_neco_fast01/chunk/0')) {
        return new Response(plain, {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        });
      }
      return new Response(JSON.stringify({ ok: false, message: 'unexpected url' }), { status: 404 });
    };

    const bridge = createLocalBridge({
      credentials: {
        mcpKey: 'mcpk_fast_secret_123456',
        mcpOrigin: 'https://mcp.example.test',
        remoteMcpUrl: 'https://mcp.example.test/assistant',
        aideskOrigin: 'https://desk.example.test',
        workspaceRoot: fs.realpathSync(ws),
      },
      fetchImpl: mockFetch,
      necoDriveRoot: driveRoot,
    });

    const okText = await bridge.handleFileDownload({ id: 'file_neco_fast01', dest_path: 'out/fast.txt' });
    assert.match(okText, /本机 neco-drive 直读/);
    assert.equal(fetchedUrls.length, 1, '快路径命中时不应发起任何 /chunk/ 网络请求');
    assert.ok(fetchedUrls[0].endsWith('/api/ai-desk/mcp-blobs/files/file_neco_fast01'));
    const written = await fsp.readFile(path.join(ws, 'out', 'fast.txt'));
    assert.ok(written.equals(plain));

    // 2. 本地文件内容被篡改（长度相同但字节改动）：SHA-256 校验拦截且不覆盖目标文件
    const tampered = Buffer.from(plain);
    tampered[0] ^= 0xff;
    await fsp.writeFile(blobPath, tampered);

    await assert.rejects(
      () => bridge.handleFileDownload({ id: 'file_neco_fast01', dest_path: 'out/tampered.txt' }),
      (err) => err instanceof ToolError && err.code === 'CHECKSUM_MISMATCH',
    );
    assert.equal(fs.existsSync(path.join(ws, 'out', 'tampered.txt')), false, '篡改文件不得落盘');

    // 3. 本地 necoDriveRoot 目录不存在时：静默回退走远端 /chunk/0 分块下载
    fetchedUrls.length = 0;
    const remoteFallbackBridge = createLocalBridge({
      credentials: {
        mcpKey: 'mcpk_fast_secret_123456',
        mcpOrigin: 'https://mcp.example.test',
        remoteMcpUrl: 'https://mcp.example.test/assistant',
        aideskOrigin: 'https://desk.example.test',
        workspaceRoot: fs.realpathSync(ws),
      },
      fetchImpl: mockFetch,
      necoDriveRoot: path.join(tmp, 'nonexistent-neco-drive'),
    });

    const fallbackText = await remoteFallbackBridge.handleFileDownload({
      id: 'file_neco_fast01',
      dest_path: 'out/fallback.txt',
    });
    assert.doesNotMatch(fallbackText, /本机 neco-drive 直读/);
    assert.equal(fetchedUrls.length, 2);
    assert.ok(fetchedUrls[1].endsWith('/api/ai-desk/mcp-blobs/files/file_neco_fast01/chunk/0'));
    const fallbackBytes = await fsp.readFile(path.join(ws, 'out', 'fallback.txt'));
    assert.ok(fallbackBytes.equals(plain));
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});
