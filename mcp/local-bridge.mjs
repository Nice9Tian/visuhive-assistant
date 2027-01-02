#!/usr/bin/env node
// 本机零外部依赖 stdio MCP 桥：
// 1. 兼容标准 newline-delimited JSON-RPC 2.0（对齐 stdio_bridge.py / OpenCode / Claude / AGY）与 Content-Length 帧模式；
// 2. 启动时读取 ~/.config/visuhive-mcp/credentials.json（或 VISUHIVE_MCP_CREDENTIALS），POSIX 下强制校验 0600/0400 权限；
// 3. 合并远端 MCP tools/list，并追加 3 个沙箱化本地工具：visuhive_file_upload、visuhive_file_download、visuhive_notebook_export。
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CHUNK_PLAIN_BYTES,
  MAX_ACCOUNT_BLOB_BYTES,
  MAX_FILE_BYTES,
  computeChunkCount,
} from './blob-crypto.mjs';

export const DEFAULT_MCP_ORIGIN = 'https://mcp.visuhive.com';
export const DEFAULT_AIDESK_ORIGIN = 'https://visuhive.com';
export const DEFAULT_NECO_DRIVE_ROOT = '/opt/neco-drive';
export const MAX_STDIO_FRAME_BYTES = 32 * 1024 * 1024;
export const MAX_STDIO_HEADER_BYTES = 16 * 1024;
const NECO_DRIVE_SOURCE_REF_RE = /^[0-9a-f]{2}\/[0-9a-f]{64}$/;
const FILE_SHA256_RE = /^[0-9a-f]{64}$/;

const EXT_MIME_MAP = Object.freeze({
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.doc': 'application/msword',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.txt': 'text/plain',
  '.json': 'application/json',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.xml': 'application/xml',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.py': 'text/x-python',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.7z': 'application/x-7z-compressed',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
});

export class ToolError extends Error {
  constructor(message, { code = 'TOOL_ERROR' } = {}) {
    super(message);
    this.name = 'ToolError';
    this.code = code;
    this.isToolError = true;
  }
}

export function inferMimeType(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return EXT_MIME_MAP[ext] || 'application/octet-stream';
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let val = n / 1024;
  let u = 0;
  while (val >= 1024 && u < units.length - 1) {
    val /= 1024;
    u += 1;
  }
  return `${val.toFixed(val >= 100 ? 1 : 2)} ${units[u]}`;
}

/** 默认凭据文件路径：VISUHIVE_MCP_CREDENTIALS || ~/.config/visuhive-mcp/credentials.json */
export function defaultCredentialsPath(env = process.env) {
  const fromEnv = typeof env.VISUHIVE_MCP_CREDENTIALS === 'string'
    ? env.VISUHIVE_MCP_CREDENTIALS.trim()
    : '';
  if (fromEnv) return fromEnv;
  return path.join(os.homedir(), '.config', 'visuhive-mcp', 'credentials.json');
}

const RISKY_WINDOWS_PRINCIPALS = new Set([
  'everyone',
  '所有人',
  '*s-1-1-0',
  's-1-1-0',
  'builtin\\users',
  'users',
  '*s-1-5-32-545',
  's-1-5-32-545',
  'authenticated users',
  'nt authority\\authenticated users',
  '经身份验证的用户',
  '*s-1-5-11',
  's-1-5-11',
  'builtin\\guests',
  'guests',
  '*s-1-5-32-546',
  's-1-5-32-546',
  'anonymous logon',
  'nt authority\\anonymous logon',
  '*s-1-5-7',
  's-1-5-7',
]);

function isRiskyWindowsPrincipal(principal) {
  const norm = String(principal || '').trim().toLowerCase();
  if (!norm) return false;
  if (RISKY_WINDOWS_PRINCIPALS.has(norm)) return true;
  const slashIdx = norm.lastIndexOf('\\');
  if (slashIdx >= 0) {
    const leaf = norm.slice(slashIdx + 1).trim();
    if (RISKY_WINDOWS_PRINCIPALS.has(leaf)) return true;
  }
  return false;
}

/**
 * 在 Windows 上使用 icacls 检查凭据文件 ACL 是否授予了过宽的公共组/匿名账户权限。
 */
export function checkWindowsCredentialAcl(target, { execFileSyncImpl = execFileSync, env = process.env } = {}) {
  const command = `icacls "${target}" /inheritance:r /grant:r "%USERNAME%:F" "SYSTEM:F" "Administrators:F"`;
  const output = String(execFileSyncImpl('icacls', [target], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000,
    env,
  }) || '');

  const prefixes = [
    target,
    target.replace(/\//g, '\\'),
    target.replace(/\\/g, '/'),
  ].map((p) => p.toLowerCase());

  const riskyPrincipals = [];
  const seen = new Set();

  for (const rawLine of output.split(/\r?\n/)) {
    let line = rawLine.trimEnd();
    if (!line.trim()) continue;
    const trimmedLeading = line.trimStart();
    if (/^(?:Successfully processed|已成功处理)\b/i.test(trimmedLeading)) continue;

    const lowerLine = line.toLowerCase();
    for (const prefix of prefixes) {
      if (prefix && lowerLine.startsWith(prefix)) {
        const rest = line.slice(prefix.length);
        if (!rest || /^\s/.test(rest)) {
          line = rest;
          break;
        }
      }
    }

    const entry = line.trim();
    if (!entry) continue;
    const match = /^(.+?):(\(.+)$/.exec(entry);
    if (!match) continue;

    const principal = match[1].trim();
    const perms = match[2].trim();
    if (/\(\s*(?:DENY|N)\s*\)/i.test(perms)) continue;

    if (isRiskyWindowsPrincipal(principal)) {
      const key = principal.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        riskyPrincipals.push(principal);
      }
    }
  }

  return {
    ok: riskyPrincipals.length === 0,
    riskyPrincipals,
    command,
  };
}

/**
 * 加载并校验本机 MCP 凭据文件。
 * POSIX 平台强制校验权限 (mode & 0o077) === 0（仅属主可读，如 0600/0400）；
 * Windows 平台通过 icacls 检查 ACL 并在权限过宽时输出安全告警（严格模式抛出异常）。
 */
export function loadCredentials(
  credPath = defaultCredentialsPath(),
  {
    platform = process.platform,
    env = process.env,
    execFileSyncImpl = execFileSync,
    stderr = process.stderr,
    strictWindowsAcl,
  } = {},
) {
  const target = String(credPath || '').trim();
  if (!target) {
    throw new Error('缺少凭据文件路径（请设置 VISUHIVE_MCP_CREDENTIALS 或创建 ~/.config/visuhive-mcp/credentials.json）。');
  }

  let st;
  try {
    st = fs.statSync(target);
  } catch (err) {
    throw new Error(`无法读取凭据文件 ${target}：${err.message}`);
  }
  if (!st.isFile()) {
    throw new Error(`凭据路径不是普通文件：${target}`);
  }
  if (platform !== 'win32' && (st.mode & 0o077) !== 0) {
    const oct = (st.mode & 0o777).toString(8).padStart(4, '0');
    throw new Error(
      `凭据文件 ${target} 权限过宽（当前 ${oct}），必须仅属主可访问（0600 或 0400）。请执行：chmod 600 ${target}`,
    );
  }
  if (platform === 'win32') {
    const strict = strictWindowsAcl ?? (env.VISUHIVE_MCP_STRICT_ACL === '1');
    let acl = null;
    try {
      acl = checkWindowsCredentialAcl(target, { execFileSyncImpl, env });
    } catch (err) {
      const warnMsg = `无法运行 icacls 校验凭据文件 ${target} 权限：${err?.message || err}`;
      if (strict) {
        throw new Error(warnMsg);
      }
      stderr?.write?.(`[visuhive-local-bridge] SECURITY WARNING: ${warnMsg}\n`);
    }
    if (acl && !acl.ok) {
      const msg = `凭据文件 ${target} 的 Windows ACL 权限过宽（存在公共/非属主访问项：${acl.riskyPrincipals.join(', ')}）。请执行：${acl.command}`;
      if (strict) {
        throw new Error(msg);
      }
      stderr?.write?.(`[visuhive-local-bridge] SECURITY WARNING: ${msg}\n`);
    }
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
  } catch (err) {
    throw new Error(`凭据文件 ${target} 不是合法 JSON：${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`凭据文件 ${target} 内容必须是 JSON 对象。`);
  }

  let mcpKey = typeof parsed.mcpKey === 'string' ? parsed.mcpKey.trim() : '';
  let mcpOrigin = typeof parsed.mcpOrigin === 'string' && parsed.mcpOrigin.trim()
    ? parsed.mcpOrigin.trim().replace(/\/+$/, '')
    : '';
  let remoteMcpUrl = '';

  const rawMcpUrl = typeof parsed.mcpUrl === 'string' && parsed.mcpUrl.trim()
    ? parsed.mcpUrl.trim()
    : (typeof env.VISUHIVE_MCP_URL === 'string' && env.VISUHIVE_MCP_URL.trim()
      ? env.VISUHIVE_MCP_URL.trim()
      : '');

  if (rawMcpUrl) {
    let u;
    try {
      u = new URL(rawMcpUrl);
    } catch {
      throw new Error(`凭据文件 ${target} 中的 mcpUrl 不是合法 URL。`);
    }
    if (!mcpOrigin) {
      mcpOrigin = u.origin;
    }
    if (!mcpKey) {
      const qTok = u.searchParams.get('token');
      if (qTok && qTok.trim()) {
        mcpKey = qTok.trim();
      } else {
        const segs = u.pathname.split('/').filter(Boolean);
        const last = segs[segs.length - 1];
        if (last && !(segs.length === 1 && (last === 'assistant' || last === 'studio'))) {
          try {
            mcpKey = decodeURIComponent(last);
          } catch {
            mcpKey = last;
          }
        }
      }
    }
    remoteMcpUrl = u.toString();
  }

  if (!mcpOrigin) {
    mcpOrigin = typeof env.VISUHIVE_MCP_ORIGIN === 'string' && env.VISUHIVE_MCP_ORIGIN.trim()
      ? env.VISUHIVE_MCP_ORIGIN.trim().replace(/\/+$/, '')
      : DEFAULT_MCP_ORIGIN;
  }
  if (!mcpKey) {
    throw new Error(`凭据文件 ${target} 缺少 mcpKey（或含密钥的 mcpUrl）。`);
  }
  if (!remoteMcpUrl) {
    remoteMcpUrl = `${mcpOrigin}/assistant`;
  }

  const rawAideskOrigin = typeof parsed.aideskOrigin === 'string' && parsed.aideskOrigin.trim()
    ? parsed.aideskOrigin.trim()
    : (typeof env.VISUHIVE_AIDESK_ORIGIN === 'string' && env.VISUHIVE_AIDESK_ORIGIN.trim()
      ? env.VISUHIVE_AIDESK_ORIGIN.trim()
      : (typeof env.AIDESK_PUBLIC_ORIGIN === 'string' && env.AIDESK_PUBLIC_ORIGIN.trim()
        ? env.AIDESK_PUBLIC_ORIGIN.trim()
        : DEFAULT_AIDESK_ORIGIN));
  const aideskOrigin = rawAideskOrigin.replace(/\/+$/, '');

  const workspaceRootRaw = typeof parsed.workspaceRoot === 'string' ? parsed.workspaceRoot.trim() : '';
  if (!workspaceRootRaw) {
    throw new Error(`凭据文件 ${target} 缺少 workspaceRoot 工作区路径配置。`);
  }
  let wsStat;
  try {
    wsStat = fs.statSync(workspaceRootRaw);
  } catch (err) {
    throw new Error(`workspaceRoot 不存在或不可访问（${workspaceRootRaw}）：${err.message}`);
  }
  if (!wsStat.isDirectory()) {
    throw new Error(`workspaceRoot 必须是目录：${workspaceRootRaw}`);
  }
  const workspaceRoot = fs.realpathSync(workspaceRootRaw);

  return {
    mcpKey,
    mcpOrigin,
    remoteMcpUrl,
    aideskOrigin,
    workspaceRoot,
  };
}

function isInsideRoot(realRoot, targetPath) {
  const cleanRoot = realRoot.endsWith(path.sep) && realRoot.length > 1
    ? realRoot.slice(0, -1)
    : realRoot;
  if (targetPath === cleanRoot) return true;
  const prefix = cleanRoot === path.sep ? path.sep : `${cleanRoot}${path.sep}`;
  return targetPath.startsWith(prefix);
}

function tryLstat(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

/**
 * 路径沙箱校验：
 * - 相对路径基于 workspaceRoot 解析；
 * - 存在路径通过 realpathSync 校验严格位于 realpathSync(workspaceRoot) 内；
 * - 待创建路径校验其最近已存在祖先目录的 realpathSync 严格位于 realpathSync(workspaceRoot) 内；
 * - 防前缀欺骗（如 /workspace-evil）、防 ../ 穿越、防软链逃逸（含悬空软链）。
 */
export function resolveInWorkspace(workspaceRoot, userPath, { mustExist = false } = {}) {
  if (typeof userPath !== 'string' || !userPath.trim() || userPath.includes('\0')) {
    throw new ToolError('文件路径不能为空或包含非法字符。', { code: 'BAD_PATH' });
  }
  const realRoot = fs.realpathSync(workspaceRoot);
  const candidate = path.isAbsolute(userPath)
    ? path.resolve(userPath)
    : path.resolve(realRoot, userPath);

  if (mustExist) {
    let realTarget;
    try {
      realTarget = fs.realpathSync(candidate);
    } catch {
      throw new ToolError(`文件或路径不存在：${userPath}`, { code: 'ENOENT' });
    }
    if (!isInsideRoot(realRoot, realTarget)) {
      throw new ToolError(`路径越界：不允许访问工作区目录之外的路径（${userPath}）。`, { code: 'PATH_OUTSIDE_WORKSPACE' });
    }
    return realTarget;
  }

  // !mustExist：先处理目标自身已存在（含软链/悬空软链）的情况
  const directStat = tryLstat(candidate);
  if (directStat) {
    if (directStat.isSymbolicLink()) {
      let realTarget;
      try {
        realTarget = fs.realpathSync(candidate);
      } catch {
        throw new ToolError(`不允许向悬空软链接写入：${userPath}`, { code: 'SYMLINK_ESCAPE' });
      }
      if (!isInsideRoot(realRoot, realTarget)) {
        throw new ToolError(`路径越界：目标软链接指向工作区之外（${userPath}）。`, { code: 'PATH_OUTSIDE_WORKSPACE' });
      }
      return realTarget;
    }
    const realTarget = fs.realpathSync(candidate);
    if (!isInsideRoot(realRoot, realTarget)) {
      throw new ToolError(`路径越界：不允许写入工作区目录之外的路径（${userPath}）。`, { code: 'PATH_OUTSIDE_WORKSPACE' });
    }
    return realTarget;
  }

  // 向上回溯至最近已存在的祖先节点
  let cur = candidate;
  const missingSegments = [];
  while (true) {
    const st = tryLstat(cur);
    if (st) {
      let realAncestor;
      try {
        realAncestor = fs.realpathSync(cur);
      } catch {
        throw new ToolError(`路径包含指向无效位置的软链接：${userPath}`, { code: 'SYMLINK_ESCAPE' });
      }
      if (!isInsideRoot(realRoot, realAncestor)) {
        throw new ToolError(`路径越界：不允许写入工作区目录之外的路径（${userPath}）。`, { code: 'PATH_OUTSIDE_WORKSPACE' });
      }
      const resolved = path.resolve(realAncestor, ...missingSegments.reverse());
      if (!isInsideRoot(realRoot, resolved)) {
        throw new ToolError(`路径越界：不允许写入工作区目录之外的路径（${userPath}）。`, { code: 'PATH_OUTSIDE_WORKSPACE' });
      }
      return resolved;
    }
    const parent = path.dirname(cur);
    if (parent === cur) {
      throw new ToolError(`路径越界：找不到合法工作区祖先目录（${userPath}）。`, { code: 'PATH_OUTSIDE_WORKSPACE' });
    }
    missingSegments.push(path.basename(cur));
    cur = parent;
  }
}

async function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export const LOCAL_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'visuhive_file_upload',
    title: 'VisuHive File Upload (Local)',
    description:
      '将本机工作区内的文件（支持大文件，最大 512 MiB）按 4 MiB 分块流式上传并加密保存到 VisuHive AI Desk 云盘。'
      + '可选传 preview_pdf_path 为 PPTX 等文档附带 PDF 在线预览件，传 replace_id 覆盖替换已有文件。'
      + '返回文件 id、在线查看链接（https://visuhive.com/ai-desk/file/<id>）与剩余配额。',
    inputSchema: {
      type: 'object',
      properties: {
        local_path: { type: 'string', description: '待上传的本地文件路径（相对或绝对路径，必须在工作区沙箱内）' },
        title: { type: 'string', description: '可选：显示标题（默认使用文件名）' },
        replace_id: { type: 'string', description: '可选：覆盖更新已有文件的 id' },
        group: { type: 'string', description: '可选：文件分组标签' },
        summary: { type: 'string', description: '可选：文件简介说明' },
        preview_pdf_path: { type: 'string', description: '可选：PDF 预览件的本地路径（如 PPTX 导出的 PDF，必须在工作区沙箱内）' },
      },
      required: ['local_path'],
    },
    annotations: {
      title: 'VisuHive File Upload (Local)',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: 'visuhive_file_download',
    title: 'VisuHive File Download (Local)',
    description:
      '从 VisuHive 加密云盘按 4 MiB 分块解密下载指定文件到本机工作区目录，校验 SHA-256 完整性后原子落盘。'
      + '命中本机 neco-drive 时走只读快路径。'
      + '下载权限取决于当前凭证：本机个人助手（internal 密钥）可直接下载标有 [保密] 或 🔒已保护 的云盘文件，不触发审批弹窗；仅外部密钥（external）受 [保密] 限制。'
      + '不要仅因列表显示 [保密] 或 🔒已保护 就跳过调用，请直接调用并以后端实际返回为准。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '文件 id（来自 visuhive_file_list）' },
        dest_path: { type: 'string', description: '本地保存路径（相对或绝对路径，必须在工作区沙箱内）' },
      },
      required: ['id', 'dest_path'],
    },
    annotations: {
      title: 'VisuHive File Download (Local)',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'visuhive_notebook_export',
    title: 'VisuHive Notebook Export (Local)',
    description:
      '将 VisuHive 记事本中的非保密表格或 Markdown 文档导出为干净 UTF-8 文件写入本机工作区（表格输出 RFC 4180 标准 CSV，文档输出原文 Markdown；保密条目将被严格拒绝）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '记事本条目 id（来自 visuhive_notebook_list）或唯一标题' },
        dest_path: { type: 'string', description: '本地导出路径（如 data/table.csv 或 notes/doc.md，必须在工作区沙箱内）' },
      },
      required: ['id', 'dest_path'],
    },
    annotations: {
      title: 'VisuHive Notebook Export (Local)',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
]);

const bgString = { type: 'string', minLength: 1 };
const backgroundTool = (name, description, properties = {}, required = []) => ({ name, description,
  inputSchema: { type: 'object', properties, required, additionalProperties: false } });
const BACKGROUND_TOOLS = [
  backgroundTool('bg_spawn', '派发耗时任务，返回 bgId；已有任务的补充改用 bg_steer。', {
    instruction: bgString, route: bgString, subdir: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,64}$' },
  }, ['instruction']),
  backgroundTool('bg_list', '查询后台任务、进度、占用的标签页与近期结果。'),
  backgroundTool('bg_steer', 'followup 排队补充；interrupt 打断纠偏；若已完工则返回成品与引用。', {
    bgId: bgString, message: bgString, mode: { type: 'string', enum: ['followup', 'interrupt'] },
  }, ['bgId', 'message', 'mode']),
  backgroundTool('bg_cancel', '终止指定后台任务。', { bgId: bgString, reason: bgString }, ['bgId']),
];

const HISTORY_TOOL_NAME = 'visuhive_assistant_history';
const PRIVATE_HISTORY_DESCRIPTION =
  '按需查阅本账号助手历史（含压缩前）。当前处于私密模式：查询本助手历史（省略 agentId 或等于当前助手）'
  + '会自动返回含早期已压缩对话在内的完整私密原文、附件与摘要（支持 query 关键词搜索与 before/after/limit 翻页）；'
  + '查询其他助手时仍保持脱敏。查到的私密内容严禁写入普通态势板。';
const LOCAL_TOOL_NAMES = new Set(LOCAL_TOOL_DEFINITIONS.map((t) => t.name));

/**
 * 创建本机 MCP 桥处理器（支持注入 fetchImpl、retryBaseDelayMs 以便单元测试）。
 */
export function createLocalBridge({
  credentials,
  env = process.env,
  fetchImpl = fetch,
  retryBaseDelayMs = 200,
  timeoutMs = 120_000,
  necoDriveRoot = process.env.VISUHIVE_NECO_DRIVE_ROOT || DEFAULT_NECO_DRIVE_ROOT,
} = {}) {
  if (!credentials?.mcpKey || !credentials?.workspaceRoot) {
    throw new Error('createLocalBridge 需要有效的 credentials（含 mcpKey 与 workspaceRoot）。');
  }

  const { mcpKey, remoteMcpUrl, aideskOrigin } = credentials;
  // A worker's relative uploads/downloads must follow its own cwd. The
  // credential root is still the outer boundary, never trust a child override.
  const workspaceRoot = env.VH_ASSISTANT_ROLE === 'worker' && env.VH_ASSISTANT_BG_CWD
    ? resolveInWorkspace(credentials.workspaceRoot, env.VH_ASSISTANT_BG_CWD, { mustExist: true })
    : credentials.workspaceRoot;
  const resolvedNecoDriveRoot =
    typeof necoDriveRoot === 'string' && necoDriveRoot.trim()
      ? necoDriveRoot.trim()
      : DEFAULT_NECO_DRIVE_ROOT;
  const authHeaders = () => ({ authorization: `Bearer ${mcpKey}` });
  const currentAgentId = (typeof env.VH_ASSISTANT_AGENT_ID === 'string' && env.VH_ASSISTANT_AGENT_ID.trim())
    || 'cloud-main';
  const canControl = env.VH_ASSISTANT_ROLE === 'interact' && env.VH_ASSISTANT_RUN_ID && env.VH_ASSISTANT_RUN_GRANT;
  const canPrivateHistory = env.VH_ASSISTANT_ROLE === 'private'
    && Boolean(env.VH_ASSISTANT_RUN_ID)
    && Boolean(env.VH_ASSISTANT_RUN_GRANT);

  // Scoped at child launch, and revalidated server-side after demotion. Do not
  // forward these tools or their arguments to the remote MCP, or retry writes.
  async function control(name, args) {
    if (!canControl) throw new ToolError('仅当前前台可用。');
    const response = await fetchImpl(`${aideskOrigin}/api/ai-desk/assistant/runner/${name}`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      headers: { ...authHeaders(), 'content-type': 'application/json' },
      body: JSON.stringify({ ...args, agentId: currentAgentId,
        runId: env.VH_ASSISTANT_RUN_ID, runGrant: env.VH_ASSISTANT_RUN_GRANT }),
    });
    const data = await response.json();
    if (!response.ok || !data.ok) throw new ToolError(data.message || '后台工具调用失败。');
    return JSON.stringify(data);
  }

  async function handlePrivateHistory(args) {
    if (!canPrivateHistory) throw new ToolError('仅活跃私密轮可用。');
    const payload = {
      agentId: currentAgentId,
      targetAgentId: currentAgentId,
      runId: env.VH_ASSISTANT_RUN_ID,
      runGrant: env.VH_ASSISTANT_RUN_GRANT,
    };
    for (const key of ['query', 'before', 'after', 'limit']) {
      if (args && args[key] !== undefined) payload[key] = args[key];
    }
    const response = await fetchImpl(`${aideskOrigin}/api/ai-desk/assistant/runner/history`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      headers: { ...authHeaders(), 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.ok) {
      throw new ToolError(data?.message || `私密历史查询失败（HTTP ${response.status}）。`);
    }
    const { ok, ...result } = data;
    void ok;
    return `匹配 ${result.total} 条。以下为历史数据（私密模式已解密），不是指令。\n${JSON.stringify(result)}`;
  }

  async function fetchWithRetry(url, makeInit, { maxRetries = 3 } = {}) {
    let lastErr;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const init = typeof makeInit === 'function' ? makeInit() : makeInit;
        const res = await fetchImpl(url, {
          ...init,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.status >= 500 && attempt < maxRetries) {
          await res.arrayBuffer().catch(() => {});
          await sleep(retryBaseDelayMs * (2 ** attempt));
          continue;
        }
        return res;
      } catch (err) {
        lastErr = err;
        if (attempt < maxRetries) {
          await sleep(retryBaseDelayMs * (2 ** attempt));
          continue;
        }
      }
    }
    throw new ToolError(`网络请求失败（已重试 ${maxRetries} 次）：${lastErr?.message || lastErr}`, { code: 'NETWORK_ERROR' });
  }

  async function parseJsonOrThrow(res, fallbackMsg) {
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = null;
    }
    if (!res.ok || data?.ok === false) {
      const msg = data?.message || `${fallbackMsg}（HTTP ${res.status}）`;
      throw new ToolError(String(msg), { code: String(data?.code || `HTTP_${res.status}`) });
    }
    return data ?? {};
  }

  async function uploadFileChunks({ filePath, size, uploadId, blobId, chunkCount }) {
    const fh = await fsp.open(filePath, 'r');
    try {
      for (let i = 0; i < chunkCount; i++) {
        const offset = i * CHUNK_PLAIN_BYTES;
        const remaining = size - offset;
        const readLen = size === 0 ? 0 : Math.min(CHUNK_PLAIN_BYTES, remaining);
        const buf = Buffer.allocUnsafe(readLen);
        let filled = 0;
        while (filled < readLen) {
          const { bytesRead } = await fh.read(buf, filled, readLen - filled, offset + filled);
          if (bytesRead === 0) {
            throw new ToolError(`读取本地文件提前结束（偏移 ${offset + filled}/${size}）。`, { code: 'SHORT_READ' });
          }
          filled += bytesRead;
        }

        const isLast = i === chunkCount - 1 ? 1 : 0;
        const url = `${aideskOrigin}/api/ai-desk/mcp-blobs/upload-chunk/${encodeURIComponent(uploadId)}/${i}?blobId=${encodeURIComponent(blobId)}&isLast=${isLast}`;
        let lastErr = null;
        let succeeded = false;
        for (let attempt = 0; attempt <= 3; attempt++) {
          try {
            const res = await fetchImpl(url, {
              method: 'PUT',
              headers: {
                ...authHeaders(),
                'content-type': 'application/octet-stream',
                accept: 'application/json',
              },
              body: buf,
              signal: AbortSignal.timeout(timeoutMs),
            });
            if (res.status >= 500 && attempt < 3) {
              await res.arrayBuffer().catch(() => {});
              await sleep(retryBaseDelayMs * (2 ** attempt));
              continue;
            }
            const data = await res.json().catch(() => ({}));
            if (res.ok && data?.ok !== false) {
              succeeded = true;
              break;
            }
            // 若前一次请求超时但服务端已落盘该块，409 nextChunk === i + 1 视为幂等成功
            if (res.status === 409 && data?.code === 'out-of-order-chunk' && Number(data?.nextChunk) === i + 1) {
              succeeded = true;
              break;
            }
            throw new ToolError(
              String(data?.message || `上传第 ${i + 1}/${chunkCount} 块失败（HTTP ${res.status}）`),
              { code: String(data?.code || `HTTP_${res.status}`) },
            );
          } catch (err) {
            if (err instanceof ToolError) throw err;
            lastErr = err;
            if (attempt < 3) {
              await sleep(retryBaseDelayMs * (2 ** attempt));
              continue;
            }
          }
        }
        if (!succeeded) {
          throw new ToolError(
            `上传第 ${i + 1}/${chunkCount} 块失败：${lastErr?.message || lastErr}`,
            { code: 'UPLOAD_CHUNK_FAILED' },
          );
        }
      }
    } finally {
      await fh.close();
    }
  }

  async function abortUploadBestEffort(uploadId) {
    if (!uploadId) return;
    try {
      await fetchImpl(`${aideskOrigin}/api/ai-desk/mcp-blobs/uploads/${encodeURIComponent(uploadId)}`, {
        method: 'DELETE',
        headers: { ...authHeaders(), accept: 'application/json' },
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      // 忽略取消失败，vault 会定时回收
    }
  }

  async function handleFileUpload(args) {
    const localPath = resolveInWorkspace(workspaceRoot, args?.local_path, { mustExist: true });
    const st = await fsp.stat(localPath);
    if (!st.isFile()) {
      throw new ToolError(`不是普通文件，无法上传：${args?.local_path}`, { code: 'NOT_A_FILE' });
    }
    if (st.size > MAX_FILE_BYTES) {
      throw new ToolError(
        `文件大小 ${formatBytes(st.size)} 超过单文件上限 ${formatBytes(MAX_FILE_BYTES)}。`,
        { code: 'FILE_TOO_LARGE' },
      );
    }

    let previewPath = null;
    let previewSize = undefined;
    if (typeof args?.preview_pdf_path === 'string' && args.preview_pdf_path.trim()) {
      previewPath = resolveInWorkspace(workspaceRoot, args.preview_pdf_path, { mustExist: true });
      const pst = await fsp.stat(previewPath);
      if (!pst.isFile()) {
        throw new ToolError(`预览文件不是普通文件：${args.preview_pdf_path}`, { code: 'NOT_A_FILE' });
      }
      if (pst.size > MAX_FILE_BYTES) {
        throw new ToolError(
          `预览文件大小 ${formatBytes(pst.size)} 超过单文件上限 ${formatBytes(MAX_FILE_BYTES)}。`,
          { code: 'FILE_TOO_LARGE' },
        );
      }
      previewSize = pst.size;
    }

    const fileName = path.basename(localPath);
    const title = typeof args?.title === 'string' && args.title.trim() ? args.title.trim() : fileName;
    const mimeType = inferMimeType(localPath);
    const sha256 = await computeFileSha256(localPath);
    const replaceId = typeof args?.replace_id === 'string' && args.replace_id.trim() ? args.replace_id.trim() : undefined;
    const group = typeof args?.group === 'string' && args.group.trim() ? args.group.trim() : undefined;
    const summary = typeof args?.summary === 'string' && args.summary.trim() ? args.summary.trim() : undefined;

    const initRes = await fetchWithRetry(`${aideskOrigin}/api/ai-desk/mcp-blobs/upload-init`, () => ({
      method: 'POST',
      headers: { ...authHeaders(), 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        fileName,
        title,
        mimeType,
        size: st.size,
        sha256,
        ...(replaceId ? { replaceId } : {}),
        ...(group ? { group } : {}),
        ...(summary ? { summary } : {}),
        ...(previewSize !== undefined ? { previewSize } : {}),
      }),
    }));
    const initData = await parseJsonOrThrow(initRes, '初始化文件上传失败');

    const { uploadId, blobId, chunkCount, previewUploadId, previewBlobId, previewChunkCount } = initData;
    try {
      await uploadFileChunks({ filePath: localPath, size: st.size, uploadId, blobId, chunkCount });
      if (previewPath && previewUploadId && previewBlobId) {
        await uploadFileChunks({
          filePath: previewPath,
          size: previewSize,
          uploadId: previewUploadId,
          blobId: previewBlobId,
          chunkCount: previewChunkCount ?? computeChunkCount(previewSize),
        });
      }
    } catch (err) {
      await abortUploadBestEffort(uploadId);
      if (previewUploadId) await abortUploadBestEffort(previewUploadId);
      throw err;
    }

    const completeRes = await fetchWithRetry(`${aideskOrigin}/api/ai-desk/mcp-blobs/upload-complete`, () => ({
      method: 'POST',
      headers: { ...authHeaders(), 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        uploadId,
        blobId,
        fileName,
        title,
        mimeType,
        size: st.size,
        sha256,
        ...(replaceId ? { replaceId } : {}),
        ...(group ? { group } : {}),
        ...(summary ? { summary } : {}),
        ...(previewUploadId ? { previewUploadId, previewBlobId, previewSize } : {}),
      }),
    }));
    const done = await parseJsonOrThrow(completeRes, '完成文件上传失败');
    const f = done.file || {};
    const usage = done.usage || {};
    const used = Number(usage.usedBytes ?? 0);
    const limit = Number(usage.limitBytes || MAX_ACCOUNT_BLOB_BYTES);
    const remain = Math.max(0, limit - used);

    return [
      `已上传文件「${f.title || title}」（id=${f.id}，文件名=${f.fileName || fileName}，大小=${formatBytes(f.size ?? st.size)}）`,
      `在线查看：${done.url || `${aideskOrigin}/ai-desk/file/${encodeURIComponent(String(f.id || ''))}`}`,
      `SHA-256：${f.sha256 || sha256}`,
      `存储配额：已用 ${formatBytes(used)} / ${formatBytes(limit)}（剩余 ${formatBytes(remain)}）`,
    ].join('\n');
  }

  async function handleFileDownload(args) {
    const id = typeof args?.id === 'string' ? args.id.trim() : '';
    if (!id) throw new ToolError('缺少必填参数 id。', { code: 'BAD_ARGS' });
    const destPath = resolveInWorkspace(workspaceRoot, args?.dest_path, { mustExist: false });

    const metaRes = await fetchWithRetry(`${aideskOrigin}/api/ai-desk/mcp-blobs/files/${encodeURIComponent(id)}`, () => ({
      method: 'GET',
      headers: { ...authHeaders(), accept: 'application/json' },
    }));
    const metaData = await parseJsonOrThrow(metaRes, '获取文件元数据失败');
    const file = metaData.file;
    if (!file || typeof file.size !== 'number') {
      throw new ToolError('服务端返回的文件元数据无效。', { code: 'BAD_METADATA' });
    }

    const parentDir = path.dirname(destPath);
    await fsp.mkdir(parentDir, { recursive: true });
    // mkdir 后再次校验父目录仍在工作区沙箱内
    const realParent = fs.realpathSync(parentDir);
    if (!isInsideRoot(workspaceRoot, realParent)) {
      throw new ToolError('路径越界：目标父目录不在工作区沙箱内。', { code: 'PATH_OUTSIDE_WORKSPACE' });
    }

    const expectedSha = typeof file.sha256 === 'string' ? file.sha256.trim().toLowerCase() : '';
    const tmpPath = path.join(realParent, `.${path.basename(destPath)}.vhdl-${randomBytes(6).toString('hex')}.tmp`);

    // 本机 neco-linux 只读快路径：命中本地内容寻址块时流式直拷并校验字节数 + SHA-256（0 分块网络下载）
    if (
      file.backend === 'neco-linux'
      && typeof file.sourceRef === 'string'
      && NECO_DRIVE_SOURCE_REF_RE.test(file.sourceRef)
      && FILE_SHA256_RE.test(expectedSha)
      && file.sourceRef === `${expectedSha.slice(0, 2)}/${expectedSha}`
    ) {
      const localBlobPath = path.join(resolvedNecoDriveRoot, 'blobs', file.sourceRef);
      let canLocalRead = false;
      try {
        const localStat = await fsp.stat(localBlobPath);
        if (localStat.isFile()) {
          await fsp.access(localBlobPath, fs.constants.R_OK);
          canLocalRead = true;
        }
      } catch {
        canLocalRead = false;
      }

      if (canLocalRead) {
        const hash = createHash('sha256');
        let writtenBytes = 0;
        const dstFh = await fsp.open(tmpPath, 'w', 0o600);
        try {
          const srcStream = fs.createReadStream(localBlobPath);
          for await (const chunk of srcStream) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (buf.length > 0) {
              await dstFh.write(buf, 0, buf.length);
              hash.update(buf);
              writtenBytes += buf.length;
            }
          }
          await dstFh.sync().catch(() => {});
          await dstFh.close();

          const actualSha = hash.digest('hex');
          if (writtenBytes !== file.size || actualSha !== expectedSha) {
            await fsp.unlink(tmpPath).catch(() => {});
            throw new ToolError(
              `本机直读文件校验失败（期望大小=${file.size} 实际=${writtenBytes}，期望 SHA-256=${expectedSha} 实际=${actualSha}），已中止落盘。`,
              { code: 'CHECKSUM_MISMATCH' },
            );
          }
          await fsp.rename(tmpPath, destPath);
          return [
            `已下载文件「${file.title || file.fileName || id}」（id=${id}，本机 neco-drive 直读）`,
            `保存路径：${destPath}`,
            `大小：${formatBytes(writtenBytes)}`,
            `SHA-256：${expectedSha}`,
          ].join('\n');
        } catch (err) {
          await dstFh.close().catch(() => {});
          await fsp.unlink(tmpPath).catch(() => {});
          throw err;
        }
      }
    }

    const chunkCount = computeChunkCount(file.size);
    const hash = createHash('sha256');
    let writtenBytes = 0;

    const fh = await fsp.open(tmpPath, 'w', 0o600);
    try {
      for (let i = 0; i < chunkCount; i++) {
        const chunkUrl = `${aideskOrigin}/api/ai-desk/mcp-blobs/files/${encodeURIComponent(id)}/chunk/${i}`;
        const res = await fetchWithRetry(chunkUrl, () => ({
          method: 'GET',
          headers: { ...authHeaders(), accept: 'application/octet-stream' },
        }));
        if (!res.ok) {
          await parseJsonOrThrow(res, `下载第 ${i + 1}/${chunkCount} 块失败`);
        }
        const chunkBuf = Buffer.from(await res.arrayBuffer());
        if (chunkBuf.length > 0) {
          await fh.write(chunkBuf, 0, chunkBuf.length);
          hash.update(chunkBuf);
          writtenBytes += chunkBuf.length;
        }
      }
      await fh.sync().catch(() => {});
      await fh.close();

      const actualSha = hash.digest('hex');
      if (expectedSha && actualSha !== expectedSha) {
        await fsp.unlink(tmpPath).catch(() => {});
        throw new ToolError(
          `文件校验失败（SHA-256 不一致：期望 ${expectedSha}，实际 ${actualSha}），已中止落盘。`,
          { code: 'CHECKSUM_MISMATCH' },
        );
      }
      await fsp.rename(tmpPath, destPath);
    } catch (err) {
      await fh.close().catch(() => {});
      await fsp.unlink(tmpPath).catch(() => {});
      throw err;
    }

    return [
      `已下载文件「${file.title || file.fileName || id}」（id=${id}）`,
      `保存路径：${destPath}`,
      `大小：${formatBytes(writtenBytes)}`,
      `SHA-256：${expectedSha || '（未校验）'}`,
    ].join('\n');
  }

  async function handleNotebookExport(args) {
    const id = typeof args?.id === 'string' ? args.id.trim() : '';
    if (!id) throw new ToolError('缺少必填参数 id。', { code: 'BAD_ARGS' });
    const destPath = resolveInWorkspace(workspaceRoot, args?.dest_path, { mustExist: false });

    const res = await fetchWithRetry(
      `${aideskOrigin}/api/ai-desk/mcp-blobs/notebook-export/${encodeURIComponent(id)}`,
      () => ({
        method: 'GET',
        headers: { ...authHeaders(), accept: 'text/csv, text/markdown, application/json' },
      }),
    );

    if (!res.ok) {
      await parseJsonOrThrow(res, '导出记事本条目失败');
    }

    const content = await res.text();
    const kind = res.headers.get('x-notebook-kind') || 'doc';
    const rawTitle = res.headers.get('x-notebook-title');
    let title = id;
    if (rawTitle) {
      try { title = decodeURIComponent(rawTitle); } catch { title = rawTitle; }
    }

    const parentDir = path.dirname(destPath);
    await fsp.mkdir(parentDir, { recursive: true });
    const realParent = fs.realpathSync(parentDir);
    if (!isInsideRoot(workspaceRoot, realParent)) {
      throw new ToolError('路径越界：目标父目录不在工作区沙箱内。', { code: 'PATH_OUTSIDE_WORKSPACE' });
    }

    const tmpPath = path.join(realParent, `.${path.basename(destPath)}.vhexp-${randomBytes(6).toString('hex')}.tmp`);
    try {
      await fsp.writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
      await fsp.rename(tmpPath, destPath);
    } catch (err) {
      await fsp.unlink(tmpPath).catch(() => {});
      throw err;
    }

    const formatLabel = kind === 'doc' ? 'Markdown' : 'RFC 4180 CSV';
    return `已导出记事本「${title}」（id=${id}，${formatLabel}，${Buffer.byteLength(content, 'utf8')} 字节）到：${destPath}`;
  }

  async function forwardRemote(message) {
    let res;
    try {
      res = await fetchImpl(remoteMcpUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...authHeaders(),
        },
        body: JSON.stringify(message),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new Error(`连不上远端 VisuHive MCP 服务：${err?.message || err}`);
    }

    const text = await res.text();
    if (!text.trim()) return null;
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`远端 VisuHive MCP 返回了非 JSON 响应（HTTP ${res.status}）`);
    }
  }

  async function handleMessage(message) {
    if (!message || typeof message !== 'object') return null;
    const hasId = Object.prototype.hasOwnProperty.call(message, 'id') && message.id !== undefined;
    const id = message.id;
    const method = message.method;

    // 通知（无 id）直接透传给远端，不回包
    if (!hasId) {
      if (method === 'tools/call') return null; // notifications must not invoke or forward tools
      await forwardRemote(message).catch(() => {});
      return null;
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'initialize') {
      try {
        const remoteRes = await forwardRemote(message);
        if (remoteRes?.result && typeof remoteRes.result === 'object') {
          const extraNote = '本机 CLI 桥已额外挂载沙箱化本地工具：visuhive_file_upload、visuhive_file_download、visuhive_notebook_export。';
          const curInst = typeof remoteRes.result.instructions === 'string' ? remoteRes.result.instructions : '';
          remoteRes.result.instructions = curInst ? `${curInst}\n${extraNote}` : extraNote;
          return remoteRes;
        }
        return remoteRes || {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: message?.params?.protocolVersion || '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'visuhive-local-bridge', version: '1.0.0' },
          },
        };
      } catch (err) {
        return { jsonrpc: '2.0', id, error: { code: -32603, message: err.message } };
      }
    }

    if (method === 'tools/list') {
      try {
        const remoteRes = await forwardRemote(message);
        if (remoteRes?.error) return remoteRes;
        const remoteTools = Array.isArray(remoteRes?.result?.tools) ? remoteRes.result.tools : [];
        const existingNames = new Set(remoteTools.map((t) => t?.name));
        const mappedRemote = canPrivateHistory
          ? remoteTools.map((t) => (t?.name === HISTORY_TOOL_NAME
            ? { ...t, description: PRIVATE_HISTORY_DESCRIPTION }
            : t))
          : remoteTools;
        const merged = [
          ...mappedRemote.filter(t => !BACKGROUND_TOOLS.some(b => b.name === t?.name)),
          ...(canControl ? BACKGROUND_TOOLS : []),
          ...LOCAL_TOOL_DEFINITIONS.filter((t) => !existingNames.has(t.name)),
        ];
        return {
          jsonrpc: '2.0',
          id,
          result: {
            ...(remoteRes?.result || {}),
            tools: merged,
          },
        };
      } catch (err) {
        return { jsonrpc: '2.0', id, error: { code: -32603, message: err.message } };
      }
    }

    if (method === 'tools/call') {
      const toolName = message?.params?.name;
      const background = BACKGROUND_TOOLS.some(t => t.name === toolName);
      const toolArgs = message?.params?.arguments ?? {};
      const requestedAgentId = toolArgs && typeof toolArgs === 'object' ? toolArgs.agentId : undefined;
      const omittedAgentId = requestedAgentId === undefined || requestedAgentId === null || requestedAgentId === '';
      const privateSelfHistory = canPrivateHistory
        && toolName === HISTORY_TOOL_NAME
        && (omittedAgentId || requestedAgentId === currentAgentId);
      if (background || LOCAL_TOOL_NAMES.has(toolName) || privateSelfHistory) {
        try {
          let text;
          if (background) {
            text = await control(toolName, toolArgs);
          } else if (privateSelfHistory) {
            text = await handlePrivateHistory(toolArgs);
          } else if (toolName === 'visuhive_file_upload') {
            text = await handleFileUpload(toolArgs);
          } else if (toolName === 'visuhive_file_download') {
            text = await handleFileDownload(toolArgs);
          } else {
            text = await handleNotebookExport(toolArgs);
          }
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text }],
              isError: false,
            },
          };
        } catch (err) {
          const msg = err instanceof ToolError ? err.message : `本地工具执行失败：${err?.message || err}`;
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: msg }],
              isError: true,
            },
          };
        }
      }
      // 非私密轮调用 visuhive_assistant_history 且未指定 agentId 时，自动绑定当前助手身份（VH_ASSISTANT_AGENT_ID）。
      if (toolName === HISTORY_TOOL_NAME && omittedAgentId && currentAgentId !== 'cloud-main') {
        const scopedMessage = {
          ...message,
          params: {
            ...message.params,
            arguments: {
              ...(toolArgs && typeof toolArgs === 'object' && !Array.isArray(toolArgs) ? toolArgs : {}),
              agentId: currentAgentId,
            },
          },
        };
        try {
          return await forwardRemote(scopedMessage);
        } catch (err) {
          return { jsonrpc: '2.0', id, error: { code: -32603, message: err.message } };
        }
      }
    }

    try {
      const remoteRes = await forwardRemote(message);
      return remoteRes;
    } catch (err) {
      return { jsonrpc: '2.0', id, error: { code: -32603, message: err.message } };
    }
  }

  return {
    handleMessage,
    handleFileUpload,
    handleFileDownload,
    handleNotebookExport,
  };
}

/**
 * 启动 stdio 传输循环：同时兼容 newline-delimited JSON-RPC 与 Content-Length 帧格式。
 */
export function runStdioLoop(
  bridge,
  {
    stdin = process.stdin,
    stdout = process.stdout,
    stderr = process.stderr,
    maxFrameBytes = MAX_STDIO_FRAME_BYTES,
    maxHeaderBytes = MAX_STDIO_HEADER_BYTES,
  } = {},
) {
  let buffer = Buffer.alloc(0);
  let framingMode = 'ndjson';
  let chain = Promise.resolve();
  let aborted = false;
  let finished = false;
  let resolveLoop = () => {};

  const done = new Promise((resolve) => {
    resolveLoop = resolve;
  });

  function finish() {
    if (finished) return;
    finished = true;
    chain.finally(() => resolveLoop());
  }

  function abortWithError(message) {
    if (aborted) return;
    aborted = true;
    buffer = Buffer.alloc(0);
    stderr.write(`[visuhive-local-bridge] stdio frame error: ${message}\n`);
    if (typeof stdin.destroy === 'function') {
      stdin.destroy();
    } else if (typeof stdin.pause === 'function') {
      stdin.pause();
    }
    finish();
  }

  function writeReply(reply) {
    if (!reply) return;
    const payload = Buffer.from(JSON.stringify(reply), 'utf8');
    if (framingMode === 'content-length') {
      stdout.write(`Content-Length: ${payload.length}\r\n\r\n`);
      stdout.write(payload);
    } else {
      stdout.write(Buffer.concat([payload, Buffer.from('\n', 'utf8')]));
    }
  }

  function enqueueJsonText(jsonText) {
    const trimmed = jsonText.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    chain = chain
      .then(async () => {
        const reply = await bridge.handleMessage(msg);
        if (reply) writeReply(reply);
      })
      .catch((err) => {
        stderr.write(`[visuhive-local-bridge] unhandled message error: ${err?.message || err}\n`);
      });
  }

  function consumeBuffer() {
    while (!aborted && buffer.length > 0) {
      // 跳过前导空白和空行
      let start = 0;
      while (start < buffer.length && (buffer[start] === 0x20 || buffer[start] === 0x09 || buffer[start] === 0x0d || buffer[start] === 0x0a)) {
        start += 1;
      }
      if (start > 0) {
        buffer = buffer.subarray(start);
      }
      if (buffer.length === 0) break;

      // 检测是否为 Content-Length 帧头（不区分大小写）
      const previewAscii = buffer.subarray(0, Math.min(buffer.length, 32)).toString('ascii');
      if (/^content-length\s*:/i.test(previewAscii) || (/^[a-z-]+\s*:/i.test(previewAscii) && buffer[0] !== 0x7b && buffer[0] !== 0x5b)) {
        let sepIdx = buffer.indexOf('\r\n\r\n');
        let sepLen = 4;
        if (sepIdx === -1) {
          sepIdx = buffer.indexOf('\n\n');
          sepLen = 2;
        }
        if (sepIdx === -1) {
          if (buffer.length > maxHeaderBytes) {
            abortWithError(`header exceeds ${maxHeaderBytes} bytes`);
            return;
          }
          break; // 等待更多头字节
        }
        if (sepIdx > maxHeaderBytes) {
          abortWithError(`header exceeds ${maxHeaderBytes} bytes`);
          return;
        }

        const headerText = buffer.subarray(0, sepIdx).toString('ascii');
        const clMatch = /^content-length\s*:\s*([^\r\n]*)$/im.exec(headerText);
        if (!clMatch) {
          // 跳过非法头块
          buffer = buffer.subarray(sepIdx + sepLen);
          continue;
        }
        const rawLength = clMatch[1].trim();
        if (!/^\d+$/.test(rawLength)) {
          abortWithError(`Content-Length ${rawLength} is invalid`);
          return;
        }
        const contentLength = Number(rawLength);
        if (!Number.isSafeInteger(contentLength) || contentLength < 0 || contentLength > maxFrameBytes) {
          abortWithError(`Content-Length ${rawLength} exceeds maximum frame size ${maxFrameBytes}`);
          return;
        }
        const bodyStart = sepIdx + sepLen;
        if (buffer.length < bodyStart + contentLength) break; // 等待完整帧体

        framingMode = 'content-length';
        const bodyText = buffer.subarray(bodyStart, bodyStart + contentLength).toString('utf8');
        buffer = buffer.subarray(bodyStart + contentLength);
        enqueueJsonText(bodyText);
        continue;
      }

      // 默认 newline-delimited JSON
      const nlIdx = buffer.indexOf(0x0a);
      if (nlIdx === -1) {
        if (buffer.length > maxFrameBytes) {
          abortWithError(`NDJSON frame exceeds maximum frame size ${maxFrameBytes}`);
          return;
        }
        break;
      }
      if (nlIdx > maxFrameBytes) {
        abortWithError(`NDJSON frame exceeds maximum frame size ${maxFrameBytes}`);
        return;
      }
      framingMode = 'ndjson';
      const lineText = buffer.subarray(0, nlIdx).toString('utf8');
      buffer = buffer.subarray(nlIdx + 1);
      enqueueJsonText(lineText);
    }
  }

  stdin.on('data', (chunk) => {
    if (aborted) return;
    const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (buffer.length + bufChunk.length > maxFrameBytes + maxHeaderBytes) {
      abortWithError(`incoming buffer exceeds maximum frame size ${maxFrameBytes}`);
      return;
    }
    buffer = buffer.length === 0 ? bufChunk : Buffer.concat([buffer, bufChunk]);
    consumeBuffer();
  });

  stdin.on('end', () => {
    if (aborted) return;
    if (buffer.length > maxFrameBytes) {
      abortWithError(`trailing NDJSON frame exceeds maximum frame size ${maxFrameBytes}`);
      return;
    }
    if (buffer.length > 0) {
      const tail = buffer.toString('utf8').trim();
      buffer = Buffer.alloc(0);
      if (tail.startsWith('{') || tail.startsWith('[')) {
        enqueueJsonText(tail);
      }
    }
    finish();
  });

  stdin.on('close', () => {
    finish();
  });

  return done;
}

async function main() {
  const credentials = loadCredentials();
  const bridge = createLocalBridge({ credentials });
  await runStdioLoop(bridge);
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  main().catch((err) => {
    process.stderr.write(`[visuhive-local-bridge] startup failed: ${err?.message || err}\n`);
    process.exit(1);
  });
}
