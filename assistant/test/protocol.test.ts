import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  assistantMailboxKey, assistantSecretboardKey, assistantSessionKey, assistantShareboardKey, assistantSysctxKey,
  isAssistantHostKind, MAX_ASSISTANT_AGENTS, normalizeAssistantAgentId, normalizeAssistantAgentsRegistry,
  normalizeAssistantSessionDoc, normalizeTrackedBoardDoc,
  projectSessionForRunner, secretPlaceholder, ASSISTANT_TOPICS,
  ASSISTANT_BOARD_KEY,
  ASSISTANT_SCHEDULES_KEY,
  ASSISTANT_SESSION_KEY,
  DEFAULT_ASSISTANT_ROUTE,
  DEFAULT_ASSISTANT_ROUTES,
  LEGACY_ASSISTANT_ROUTES, matchSavedAssistantRoute,
  DEFAULT_MEMORY_CATEGORY,
  DEFAULT_SCHEDULE_TZ,
  FILES_MANIFEST_KEY,
  FILE_ACCESS_VALUES,
  FILE_BACKEND_VALUES,
  NECO_DRIVE_SOURCE_REF_RE,
  MANIFEST_KEY,
  ASSISTANT_CHAT_UPLOAD_GROUP,
  MAX_ASSISTANT_ATTACHMENTS,
  MAX_ASSISTANT_BOARD_CHARS,
  MAX_ASSISTANT_TOOL_CALLS,
  normalizeAssistantFileSummaries,
  normalizeAssistantToolCalls,
  normalizeAssistantAttachment,
  normalizeAssistantAttachments,
  MAX_ASSISTANT_MESSAGES,
  MAX_ASSISTANT_MESSAGE_CHARS,
  MAX_ASSISTANT_SCHEDULES,
  MAX_MEMORY_CONTENT_BYTES,
  MEMORY_ID_RE,
  MEMORY_MANIFEST_KEY,
  PLAN_COLUMNS,
  PLAN_STATUSES,
  SCHEDULE_ID_RE,
  advanceManifestUpdateTime,
  buildAiDeskAssistantPath,
  buildAiDeskAssistantUrl,
  buildAiDeskFilePath,
  buildAiDeskFileUrl,
  buildAiDeskItemPath,
  buildAiDeskItemUrl,
  buildAiDeskMemoryPath,
  buildAiDeskMemoryUrl,
  buildAiDeskSchedulesPath,
  buildAiDeskSchedulesUrl,
  computeNextScheduleRunAt,
  createEmptyAssistantBoard,
  createEmptyAssistantSchedules,
  createEmptyAssistantSession,
  getAiVisibleManifestItems,
  getAssistantRouteLabel,
  getFileGroups,
  getValidFileManifestItems,
  getValidManifestItems,
  getValidMemoryManifestItems,
  hasValidPlanColumns,
  isDocPayload,
  isFileAccess,
  isFileBackend,
  isForbiddenSecretBackend,
  isItemArchived,
  isKnownAssistantRoute,
  isNotebookKind,
  isPlanItem,
  isPlanStatus,
  isTablePayload,
  isValidIanaTimeZone,
  isValidMemoryId,
  isValidNecoDriveSourceRef,
  isValidScheduleId,
  normalizeAccess,
  normalizeAssistantScheduleDoc,
  normalizeDocPayload,
  normalizeMemoryCategory,
  normalizeMemoryItemPayload,
  normalizeMemorySummary,
  normalizeMemoryTags,
  normalizeTablePayload,
  parseAiDeskLocation,
  parseAiDeskRoute,
  parseCronExpression,
  parseUpdateTimeMs,
  resolveItemGroupTitle,
  sortMemoryManifestItems,
  type AssistantMessage,
  type AssistantScheduleDoc,
  type AssistantScheduleItem,
  type MemoryItemPayload,
  type MemoryManifest,
  type MemoryManifestItem,
  type NotebookManifest,
} from '../src/protocol/index.ts';

test('协议常量与权限/类型归一化与 mcp/notebook-tools.mjs 一致', () => {
  assert.equal(MANIFEST_KEY, 'notebook.json');
  assert.deepEqual(PLAN_COLUMNS, ['状态', '任务', '时间', '备注']);
  assert.deepEqual(PLAN_STATUSES, ['待办', '进行中', '完成', '取消']);

  assert.equal(normalizeAccess(undefined), 'write');
  assert.equal(normalizeAccess(null), 'write');
  assert.equal(normalizeAccess(''), 'write');
  assert.equal(normalizeAccess('write'), 'write');
  assert.equal(normalizeAccess('read'), 'read');
  assert.equal(normalizeAccess('secret'), 'secret');
  assert.equal(normalizeAccess('unknown_mode'), 'read');

  assert.equal(isNotebookKind('sheet'), true);
  assert.equal(isNotebookKind('plan'), true);
  assert.equal(isNotebookKind('doc'), true);
  assert.equal(isNotebookKind('other'), false);

  assert.equal(isPlanStatus('进行中'), true);
  assert.equal(isPlanStatus('乱填'), false);
  assert.equal(hasValidPlanColumns(['状态', '任务', '时间', '备注']), true);
  assert.equal(hasValidPlanColumns(['状态', '任务', '时间']), false);
  assert.equal(hasValidPlanColumns(['状态', '标题', '时间', '备注']), false);
});

test('Payload 校验与归一化', () => {
  assert.equal(isTablePayload({ cols: ['A'], rows: [['1']] }), true);
  assert.equal(isTablePayload({ cols: ['A'], rows: [[1]] }), false);
  assert.equal(isDocPayload({ text: '# hi' }), true);
  assert.equal(isDocPayload({ text: 123 }), false);

  assert.deepEqual(normalizeTablePayload({ cols: ['A', 2], rows: [[1, null]] }), {
    cols: ['A', '2'],
    rows: [['1', '']],
  });
  assert.deepEqual(normalizeDocPayload({ text: 'hello' }), { text: 'hello' });
  assert.deepEqual(normalizeDocPayload(null), { text: '' });
});

test('清单条目与分组过滤：人类可见含 secret，AI 可见排除 secret，deleted 均排除', () => {
  const manifest: NotebookManifest = {
    update_time: '2026-12-14 00:00:00',
    items: [
      { id: 'plan', kind: 'plan', title: '计划表', group: 'sheet' },
      { id: 'doc_ro', kind: 'doc', title: '规章', group: 'grp_work', access: 'read' },
      { id: 'doc_sec', kind: 'doc', title: '密码本', group: 'doc', access: 'secret' },
      { id: 'doc_del', kind: 'doc', title: '已删文档', group: 'doc', access: 'write' },
    ],
    groups: [
      { id: 'sheet', title: '我的表格', builtin: true },
      { id: 'doc', title: 'MD', builtin: true },
      { id: 'grp_work', title: '工作', builtin: false },
      { id: 'grp_gone', title: '旧组', builtin: false },
      { id: 'schedule', title: '更多', builtin: true },
    ],
    deleted: ['doc_del'],
    deleted_groups: ['grp_gone'],
  };

  const humanItems = getValidManifestItems(manifest);
  assert.deepEqual(humanItems.map((i) => i.id), ['plan', 'doc_ro', 'doc_sec']);
  assert.equal(humanItems[0]?.access, 'write');
  assert.equal(humanItems[2]?.access, 'secret');

  const aiItems = getAiVisibleManifestItems(manifest);
  assert.deepEqual(aiItems.map((i) => i.id), ['plan', 'doc_ro']);

  const groups = getFileGroups(manifest);
  assert.deepEqual(groups, [
    { id: 'sheet', title: '我的表格', builtin: true },
    { id: 'doc', title: 'MD', builtin: true },
    { id: 'grp_work', title: '工作', builtin: false },
  ]);
  assert.equal(resolveItemGroupTitle(manifest, { kind: 'plan', group: 'sheet' }), '我的表格');
  assert.equal(resolveItemGroupTitle(manifest, { kind: 'doc', group: 'grp_work' }), '工作');
  assert.equal(resolveItemGroupTitle(manifest, { kind: 'doc', group: 'missing' }), 'MD');
});

test('深链路径构造与路由解析（兼容 /ai-desk/item/<id> 与 /ai-desk/?item=<id>）', () => {
  assert.equal(buildAiDeskItemPath('plan'), '/ai-desk/item/plan');
  assert.equal(buildAiDeskItemPath('学习 计划/2026#Q1'), '/ai-desk/item/%E5%AD%A6%E4%B9%A0%20%E8%AE%A1%E5%88%92%2F2026%23Q1');
  assert.equal(buildAiDeskItemUrl('plan'), 'https://visuhive.com/ai-desk/item/plan');
  assert.equal(buildAiDeskItemUrl('plan', 'https://dev.visuhive.com/ai-desk/'), 'https://dev.visuhive.com/ai-desk/item/plan');

  // 规范单条目路径
  assert.deepEqual(parseAiDeskRoute('/ai-desk/item/plan'), {
    view: 'item',
    itemId: 'plan',
    canonicalPath: '/ai-desk/item/plan',
    needsNormalize: false,
  });

  // 带特殊字符与末尾斜杠的单条目路径
  assert.deepEqual(parseAiDeskRoute('/ai-desk/item/%E5%AD%A6%E4%B9%A0%20%E8%AE%A1%E5%88%92%2F2026/'), {
    view: 'item',
    itemId: '学习 计划/2026',
    canonicalPath: '/ai-desk/item/%E5%AD%A6%E4%B9%A0%20%E8%AE%A1%E5%88%92%2F2026',
    needsNormalize: true,
  });

  // 兼容查询参数 ?item=<id>，标记 needsNormalize=true 以便 replaceState
  assert.deepEqual(parseAiDeskRoute('/ai-desk/', '?item=doc_d9bbdc'), {
    view: 'item',
    itemId: 'doc_d9bbdc',
    canonicalPath: '/ai-desk/item/doc_d9bbdc',
    needsNormalize: true,
  });
  assert.deepEqual(parseAiDeskRoute('/ai-desk', '?item=%E4%B8%AD%E6%96%87%20id'), {
    view: 'item',
    itemId: '中文 id',
    canonicalPath: '/ai-desk/item/%E4%B8%AD%E6%96%87%20id',
    needsNormalize: true,
  });

  // 列表首页与非法编码回退
  assert.deepEqual(parseAiDeskRoute('/ai-desk/'), {
    view: 'list',
    itemId: null,
    canonicalPath: '/ai-desk/',
    needsNormalize: false,
  });
  assert.deepEqual(parseAiDeskRoute('/ai-desk'), {
    view: 'list',
    itemId: null,
    canonicalPath: '/ai-desk/',
    needsNormalize: true,
  });
  assert.deepEqual(parseAiDeskRoute('/ai-desk/item/%E0%A4%A'), {
    view: 'list',
    itemId: null,
    canonicalPath: '/ai-desk/',
    needsNormalize: true,
  });
});

test('文件清单常量与 /ai-desk/file/<id>、?file=<id> 深链路由解析', () => {
  assert.equal(FILES_MANIFEST_KEY, 'files.json');
  assert.equal(buildAiDeskFilePath('file_0123456789abcdef'), '/ai-desk/file/file_0123456789abcdef');
  assert.equal(buildAiDeskFilePath('报告 2026/Q1'), '/ai-desk/file/%E6%8A%A5%E5%91%8A%202026%2FQ1');
  assert.equal(buildAiDeskFileUrl('file_abc123'), 'https://visuhive.com/ai-desk/file/file_abc123');
  assert.equal(buildAiDeskFileUrl('file_abc123', 'https://dev.visuhive.com'), 'https://dev.visuhive.com/ai-desk/file/file_abc123');
  assert.equal(buildAiDeskFileUrl('file_abc123', 'https://dev.visuhive.com/ai-desk/'), 'https://dev.visuhive.com/ai-desk/file/file_abc123');

  assert.deepEqual(parseAiDeskLocation('/ai-desk/file/file_0123456789abcdef'), {
    view: 'file',
    itemId: null,
    fileId: 'file_0123456789abcdef',
    canonicalPath: '/ai-desk/file/file_0123456789abcdef',
    needsNormalize: false,
  });

  assert.deepEqual(parseAiDeskLocation('/ai-desk/file/file_abc/'), {
    view: 'file',
    itemId: null,
    fileId: 'file_abc',
    canonicalPath: '/ai-desk/file/file_abc',
    needsNormalize: true,
  });

  assert.deepEqual(parseAiDeskLocation('/ai-desk/', '?file=file_abc123'), {
    view: 'file',
    itemId: null,
    fileId: 'file_abc123',
    canonicalPath: '/ai-desk/file/file_abc123',
    needsNormalize: true,
  });

  assert.deepEqual(parseAiDeskLocation('/ai-desk', '?file=%E4%B8%AD%E6%96%87'), {
    view: 'file',
    itemId: null,
    fileId: '中文',
    canonicalPath: '/ai-desk/file/%E4%B8%AD%E6%96%87',
    needsNormalize: true,
  });

  assert.deepEqual(parseAiDeskLocation('/ai-desk/file/%E0%A4%A'), {
    view: 'list',
    itemId: null,
    canonicalPath: '/ai-desk/',
    needsNormalize: true,
  });

  const normalized = getValidFileManifestItems({
    files: [
      {
        id: 'file_001',
        blobId: 'blob_' + 'a'.repeat(32),
        title: '汇报 PPT',
        fileName: 'slides.pptx',
        mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        size: 12345,
        sha256: 'deadbeef',
        group: '项目',
        summary: '季度汇报',
        previewBlobId: 'blob_' + 'b'.repeat(32),
        createdAt: '2026-12-14T10:00:00.000Z',
        updatedAt: '2026-12-14T11:00:00.000Z',
      },
      // 非法条目会被忽略
      { id: '', blobId: 'blob_x', title: 'bad', fileName: 'a', mimeType: 'text/plain', size: 1, sha256: '', createdAt: '', updatedAt: '' },
    ],
  });
  assert.equal(normalized.length, 1);
  assert.equal(normalized[0]?.id, 'file_001');
  assert.equal(normalized[0]?.previewBlobId, 'blob_' + 'b'.repeat(32));
});

test('记忆空间常量、校验、归一化、排序与 /ai-desk/memory 路由解析', () => {
  assert.equal(MEMORY_MANIFEST_KEY, 'memory.json');
  assert.equal(DEFAULT_MEMORY_CATEGORY, 'general');
  assert.equal(MAX_MEMORY_CONTENT_BYTES, 256 * 1024);

  assert.equal(MEMORY_ID_RE.test('mem_a1b2c3d4e5f6'), true);
  assert.equal(isValidMemoryId('mem_ab12_-xy'), true);
  assert.equal(isValidMemoryId('mem_abc'), false); // 过短
  assert.equal(isValidMemoryId('doc_123456'), false);
  assert.equal(isValidMemoryId('notebook.json'), false);
  assert.equal(isValidMemoryId('mem_../etc'), false);
  assert.equal(isValidMemoryId('mem_UPPER'), false);

  assert.equal(normalizeMemoryCategory(undefined), 'general');
  assert.equal(normalizeMemoryCategory('   '), 'general');
  assert.equal(normalizeMemoryCategory(' preferences '), 'preferences');
  assert.equal(normalizeMemoryCategory('proj\nect'), 'proj ect');

  assert.deepEqual(normalizeMemoryTags([' React ', 'ts', 'react', '', '  ', 'TS', 'AI']), ['React', 'ts', 'AI']);
  assert.deepEqual(normalizeMemoryTags('偏好，工作流, 偏好 ,  '), ['偏好', '工作流']);
  assert.deepEqual(normalizeMemoryTags(null), []);

  assert.equal(normalizeMemorySummary('  第一行\n第二行  '), '第一行 第二行');
  assert.equal(normalizeMemorySummary(undefined), '');

  const manifest: MemoryManifest = {
    version: 1,
    updatedAt: '2026-12-15T00:00:00.000Z',
    entries: [
      {
        id: 'mem_000000000001',
        title: '普通较新记忆',
        category: 'project',
        tags: ['VisuHive', 'visuhive', '架构'],
        summary: '独立记忆设计\n草稿',
        pinned: false,
        createdAt: '2026-12-14T10:00:00.000Z',
        updatedAt: '2026-12-15T03:00:00.000Z',
      },
      {
        id: 'mem_000000000002',
        title: '置顶较旧记忆',
        category: '',
        tags: ['偏好'],
        summary: '始终用中文回复',
        pinned: true,
        createdAt: '2026-12-10T08:00:00.000Z',
        updatedAt: '2026-12-12T08:00:00.000Z',
      },
      {
        id: 'mem_000000000003',
        title: '置顶最新记忆',
        category: 'profile',
        tags: ['身份'],
        summary: '核心画像',
        pinned: true,
        createdAt: '2026-12-11T08:00:00.000Z',
        updatedAt: '2026-12-15T01:00:00.000Z',
      },
      {
        id: 'notebook.json',
        title: '非法 key',
        category: 'general',
        tags: [],
        summary: '',
        pinned: false,
        createdAt: '',
        updatedAt: '',
      },
    ],
  };

  const valid: MemoryManifestItem[] = getValidMemoryManifestItems(manifest);
  assert.equal(valid.length, 3);
  assert.equal(valid[0]?.summary, '独立记忆设计 草稿');
  assert.deepEqual(valid[0]?.tags, ['VisuHive', '架构']);
  assert.equal(valid[1]?.category, 'general');

  const sorted = sortMemoryManifestItems(valid);
  assert.deepEqual(
    sorted.map((m) => m.id),
    ['mem_000000000003', 'mem_000000000002', 'mem_000000000001'],
  );

  const payload: MemoryItemPayload = normalizeMemoryItemPayload(
    { content: '# 详细说明\n- 偏好简洁回答' },
    valid[1],
  );
  assert.equal(payload.id, 'mem_000000000002');
  assert.equal(payload.pinned, true);
  assert.equal(payload.content, '# 详细说明\n- 偏好简洁回答');

  // 路径与深链
  assert.equal(buildAiDeskMemoryPath(), '/ai-desk/memory');
  assert.equal(buildAiDeskMemoryPath('mem_abcdef123456'), '/ai-desk/memory/mem_abcdef123456');
  assert.equal(buildAiDeskMemoryUrl('mem_abcdef123456'), 'https://visuhive.com/ai-desk/memory/mem_abcdef123456');
  assert.equal(
    buildAiDeskMemoryUrl('mem_abcdef123456', 'https://dev.visuhive.com/ai-desk/'),
    'https://dev.visuhive.com/ai-desk/memory/mem_abcdef123456',
  );

  assert.deepEqual(parseAiDeskRoute('/ai-desk/memory'), {
    view: 'list',
    itemId: null,
    section: 'memory',
    canonicalPath: '/ai-desk/memory',
    needsNormalize: false,
  });
  assert.deepEqual(parseAiDeskRoute('/ai-desk/memory/'), {
    view: 'list',
    itemId: null,
    section: 'memory',
    canonicalPath: '/ai-desk/memory',
    needsNormalize: true,
  });
  assert.deepEqual(parseAiDeskRoute('/ai-desk/memory/mem_abcdef123456'), {
    view: 'memory',
    itemId: null,
    memoryId: 'mem_abcdef123456',
    canonicalPath: '/ai-desk/memory/mem_abcdef123456',
    needsNormalize: false,
  });
  assert.deepEqual(parseAiDeskRoute('/ai-desk/memory/mem_abcdef123456/'), {
    view: 'memory',
    itemId: null,
    memoryId: 'mem_abcdef123456',
    canonicalPath: '/ai-desk/memory/mem_abcdef123456',
    needsNormalize: true,
  });
  assert.deepEqual(parseAiDeskRoute('/ai-desk/', '?memory=mem_abcdef123456'), {
    view: 'memory',
    itemId: null,
    memoryId: 'mem_abcdef123456',
    canonicalPath: '/ai-desk/memory/mem_abcdef123456',
    needsNormalize: true,
  });
  assert.deepEqual(parseAiDeskRoute('/ai-desk/memory/%E0%A4%A'), {
    view: 'list',
    itemId: null,
    section: 'memory',
    canonicalPath: '/ai-desk/memory',
    needsNormalize: true,
  });
});

test('归档字段归一化（archived / archived_at）、plan 防归档与 update_time 单调推进', () => {
  const manifest: NotebookManifest = {
    update_time: '2026-12-26T01:00:00Z',
    items: [
      { id: 'plan', kind: 'plan', title: '计划表', group: 'sheet', archived: true, archived_at: '2026-12-26T01:00:00Z' },
      { id: 'doc_old', kind: 'doc', title: '旧文档', group: 'grp_work', archived: true, archived_at: '2026-12-25T10:00:00Z' },
      { id: 'doc_active', kind: 'doc', title: '活跃文档', group: 'doc', archived: false },
    ],
    groups: [
      { id: 'sheet', title: '表格', builtin: true },
      { id: 'doc', title: 'MD', builtin: true },
      { id: 'grp_work', title: '工作', builtin: false },
    ],
  };

  const valid = getValidManifestItems(manifest);
  const byId = new Map(valid.map((i) => [i.id, i]));
  const planItem = byId.get('plan');
  const oldDoc = byId.get('doc_old');
  const activeDoc = byId.get('doc_active');
  assert.ok(planItem);
  assert.ok(oldDoc);
  assert.ok(activeDoc);

  assert.equal(isPlanItem(planItem), true);
  assert.equal(isItemArchived(planItem), false);
  assert.equal(planItem.archived, undefined);
  assert.equal(planItem.archived_at, undefined);

  assert.equal(isItemArchived(oldDoc), true);
  assert.equal(oldDoc.archived, true);
  assert.equal(oldDoc.archived_at, '2026-12-25T10:00:00Z');
  assert.equal(oldDoc.group, 'grp_work');

  assert.equal(isItemArchived(activeDoc), false);
  assert.equal('archived' in activeDoc, false);

  // update_time 解析与严格单调推进
  assert.ok(Number.isFinite(parseUpdateTimeMs('2026-12-26 08:30:00')));
  assert.ok(Number.isFinite(parseUpdateTimeMs('2026-12-26T08:30:00.123Z')));
  assert.ok(Number.isFinite(parseUpdateTimeMs('2026-12-26T16:30:00+08:00')));
  assert.equal(Number.isNaN(parseUpdateTimeMs('')), true);

  const nowMs = Date.parse('2026-12-26T01:00:00.000Z');
  assert.equal(
    advanceManifestUpdateTime('2026-12-26T00:00:00.000Z', nowMs),
    '2026-12-26T01:00:00.000Z',
  );
  // 若原时间 >= nowMs，严格推进 +1000ms
  assert.equal(
    advanceManifestUpdateTime('2026-12-26T01:00:00.000Z', nowMs),
    '2026-12-26T01:00:01.000Z',
  );
  assert.equal(
    advanceManifestUpdateTime('2099-01-01T00:00:00.000Z', nowMs),
    '2099-01-01T00:00:01.000Z',
  );
});

test('Assistant 协议常量、路由目录与 /ai-desk/assistant 路径解析', () => {
  assert.equal(ASSISTANT_SESSION_KEY, 'assistant_session.json');
  assert.equal(ASSISTANT_BOARD_KEY, 'assistant_board.json');
  assert.equal(DEFAULT_ASSISTANT_ROUTE, 'opencode:deepseek/deepseek-flash#high');
  assert.equal(MAX_ASSISTANT_MESSAGES, 200);
  assert.equal(MAX_ASSISTANT_MESSAGE_CHARS, 32_000);
  assert.equal(MAX_ASSISTANT_BOARD_CHARS, 8_000);

  assert.equal(DEFAULT_ASSISTANT_ROUTES.length, 1);
  assert.equal(DEFAULT_ASSISTANT_ROUTES[0].effort, 'high');
  const oldFlash = 'opencode:deepseek/deepseek-flash';
  assert.equal(matchSavedAssistantRoute(DEFAULT_ASSISTANT_ROUTES, oldFlash)?.id, DEFAULT_ASSISTANT_ROUTE);
  assert.equal(matchSavedAssistantRoute(LEGACY_ASSISTANT_ROUTES, oldFlash)?.id, oldFlash);
  assert.equal(getAssistantRouteLabel(oldFlash), 'DeepSeek V4 Flash (OpenCode)');
  assert.equal(DEFAULT_ASSISTANT_ROUTES[0].id, DEFAULT_ASSISTANT_ROUTE);
  assert.equal(DEFAULT_ASSISTANT_ROUTES[0].default, true);
  assert.equal(DEFAULT_ASSISTANT_ROUTES[0].verified, true);
  assert.deepEqual(
    LEGACY_ASSISTANT_ROUTES.map((r) => r.id),
    [
      'opencode:deepseek/deepseek-flash',
      'opencode:deepseek/deepseek-v4-pro',
      'agy:gemini-4-neon-medium',
      'agy:gemini-4-neon-high',
      'agy:gemini-4-carbon-medium',
      'agy:gemini-4-carbon-high',
      'agy:gemini-helium-medium',
      'claude:sonnet',
      'claude:opus',
      'codex:default',
    ],
  );

  assert.equal(getAssistantRouteLabel('agy:gemini-4-neon-medium'), 'Gemini Neon (agy CLI)');
  assert.equal(
    getAssistantRouteLabel('custom:model-x', [
      { id: 'custom:model-x', cli: 'custom', model: 'model-x', label: 'Custom X', provider: 'Custom' },
    ]),
    'Custom X',
  );
  assert.equal(isKnownAssistantRoute('opencode:deepseek/deepseek-flash'), true);
  assert.equal(isKnownAssistantRoute('agy:gemini-helium-medium'), true);
  assert.equal(isKnownAssistantRoute('unknown:bad'), false);
  assert.equal(
    isKnownAssistantRoute('custom:model-x', [
      { id: 'custom:model-x', cli: 'custom', model: 'model-x', label: 'Custom X', provider: 'Custom' },
    ]),
    true,
  );

  const emptySession = createEmptyAssistantSession('2026-12-26T00:00:00.000Z');
  assert.deepEqual(emptySession, {
    agentId: 'cloud-main', interactEpoch: 1, compactSnapshotMsgId: null, pendingBase: null,
    activeBackgrounds: [], handoffInbox: [], pendingContextSync: [], lastSeenBoardVersion: 0, lastSeenSecretBoardVersion: 0, lastSeenSysctxVersion: 0, lastDreamedMessageId: null,
    version: 1,
    updatedAt: '2026-12-26T00:00:00.000Z',
    selectedRoute: DEFAULT_ASSISTANT_ROUTE,
    compactSummary: '',
    compactCursor: 0,
    cliSessions: {},
    messages: [],
  });
  const emptyBoard = createEmptyAssistantBoard('2026-12-26T00:00:00.000Z');
  assert.deepEqual(emptyBoard, {
    version: 1,
    updatedAt: '2026-12-26T00:00:00.000Z',
    content: '',
  });

  assert.equal(buildAiDeskAssistantPath(), '/ai-desk/assistant');
  assert.equal(buildAiDeskAssistantUrl(), 'https://visuhive.com/ai-desk/assistant');
  assert.equal(
    buildAiDeskAssistantUrl('https://dev.visuhive.com/ai-desk/'),
    'https://dev.visuhive.com/ai-desk/assistant',
  );

  assert.deepEqual(parseAiDeskRoute('/ai-desk/assistant'), {
    view: 'assistant',
    itemId: null,
    canonicalPath: '/ai-desk/assistant',
    needsNormalize: false,
  });
  assert.deepEqual(parseAiDeskRoute('/ai-desk/assistant/'), {
    view: 'assistant',
    itemId: null,
    canonicalPath: '/ai-desk/assistant',
    needsNormalize: true,
  });
  assert.deepEqual(parseAiDeskRoute('/ai-desk/assistant', '?item=plan'), {
    view: 'assistant',
    itemId: null,
    canonicalPath: '/ai-desk/assistant',
    needsNormalize: true,
  });
});

test('计划任务协议常量、ID/时区校验、路由解析与 AssistantMessage 定时元信息', () => {
  assert.equal(ASSISTANT_SCHEDULES_KEY, 'assistant_schedules.json');
  assert.equal(MAX_ASSISTANT_SCHEDULES, 100);
  assert.equal(DEFAULT_SCHEDULE_TZ, 'Asia/Tokyo');
  assert.equal(SCHEDULE_ID_RE.test('sched_a1b2c3d4e5f6'), true);

  assert.equal(isValidScheduleId('sched_abcd'), true);
  assert.equal(isValidScheduleId('sched_my-task_01'), true);
  assert.equal(isValidScheduleId('sched_abc'), false); // 过短
  assert.equal(isValidScheduleId('sched_UPPER'), false);
  assert.equal(isValidScheduleId('mem_a1b2c3d4'), false);
  assert.equal(isValidScheduleId(null), false);

  assert.equal(isValidIanaTimeZone('Asia/Tokyo'), true);
  assert.equal(isValidIanaTimeZone('America/New_York'), true);
  assert.equal(isValidIanaTimeZone('UTC'), true);
  assert.equal(isValidIanaTimeZone('Invalid/Zone'), false);
  assert.equal(isValidIanaTimeZone(''), false);

  const emptyDoc: AssistantScheduleDoc = createEmptyAssistantSchedules('2026-12-26T00:00:00.000Z');
  assert.deepEqual(emptyDoc, {
    version: 1,
    updatedAt: '2026-12-26T00:00:00.000Z',
    items: [],
  });

  // 路径与路由
  assert.equal(buildAiDeskSchedulesPath(), '/ai-desk/schedules');
  assert.equal(buildAiDeskSchedulesUrl(), 'https://visuhive.com/ai-desk/schedules');
  assert.equal(
    buildAiDeskSchedulesUrl('https://dev.visuhive.com'),
    'https://dev.visuhive.com/ai-desk/schedules',
  );
  assert.equal(
    buildAiDeskSchedulesUrl('https://dev.visuhive.com/ai-desk/'),
    'https://dev.visuhive.com/ai-desk/schedules',
  );

  assert.deepEqual(parseAiDeskRoute('/ai-desk/schedules'), {
    view: 'schedules',
    itemId: null,
    canonicalPath: '/ai-desk/schedules',
    needsNormalize: false,
  });
  assert.deepEqual(parseAiDeskRoute('/ai-desk/schedules/'), {
    view: 'schedules',
    itemId: null,
    canonicalPath: '/ai-desk/schedules',
    needsNormalize: true,
  });

  // AssistantMessage 兼容可选定时元信息字段
  const scheduledMsg: AssistantMessage = {
    id: 'msg_1',
    runId: 'run_1',
    role: 'user',
    content: '[计划任务] 晨会提醒',
    route: DEFAULT_ASSISTANT_ROUTE,
    createdAt: '2026-12-26T00:00:00.000Z',
    triggerSource: 'schedule',
    scheduleId: 'sched_morning01',
    scheduleTitle: '晨会提醒',
  };
  assert.equal(scheduledMsg.triggerSource, 'schedule');
  assert.equal(scheduledMsg.scheduleId, 'sched_morning01');
});

test('computeNextScheduleRunAt：once（带偏移与无偏移按 tz）、interval 与 5 段 Cron（含多语法与跨时区/DST）', () => {
  // 1. once：带显式时区偏移
  assert.equal(
    computeNextScheduleRunAt({
      triggerType: 'once',
      at: '2026-12-27T09:00:00+09:00',
      tz: 'Asia/Tokyo',
    }),
    '2026-12-27T00:00:00.000Z',
  );
  // once：无时区偏移时按 tz（Asia/Tokyo = UTC+9）解释
  assert.equal(
    computeNextScheduleRunAt({
      triggerType: 'once',
      at: '2026-12-27 09:30',
      tz: 'Asia/Tokyo',
    }),
    '2026-12-27T00:30:00.000Z',
  );
  // once：按 America/New_York 夏令时（EDT = UTC-4）解释
  assert.equal(
    computeNextScheduleRunAt({
      triggerType: 'once',
      at: '2026-07-01T10:00:00',
      tz: 'America/New_York',
    }),
    '2026-07-01T14:00:00.000Z',
  );
  // once：非法日期（2 月 30 日）返回 null
  assert.equal(
    computeNextScheduleRunAt({
      triggerType: 'once',
      at: '2026-02-30T09:00:00',
      tz: 'Asia/Tokyo',
    }),
    null,
  );

  // 2. interval：从 fromDate 加 intervalMinutes
  const base = new Date('2026-12-26T05:00:00.000Z');
  assert.equal(
    computeNextScheduleRunAt({ triggerType: 'interval', intervalMinutes: 45, tz: 'Asia/Tokyo' }, base),
    '2026-12-26T05:45:00.000Z',
  );
  assert.equal(
    computeNextScheduleRunAt({ triggerType: 'interval', intervalMinutes: 0, tz: 'Asia/Tokyo' }, base),
    null,
  );
  assert.equal(
    computeNextScheduleRunAt({ triggerType: 'interval', intervalMinutes: 43201, tz: 'Asia/Tokyo' }, base),
    null,
  );

  // 3. cron：每天 09:00 Asia/Tokyo（即 00:00 UTC）
  // fromDate = 2026-12-26T00:00:00Z (JST 09:00) -> 应严格向后推到次日 09:00 JST (2026-12-27T00:00:00Z)
  assert.equal(
    computeNextScheduleRunAt(
      { triggerType: 'cron', cron: '0 9 * * *', tz: 'Asia/Tokyo' },
      new Date('2026-12-26T00:00:00.000Z'),
    ),
    '2026-12-27T00:00:00.000Z',
  );
  // fromDate = 2026-12-25T23:59:30Z (JST 08:59:30) -> 下一次应为 2026-12-26T00:00:00Z
  assert.equal(
    computeNextScheduleRunAt(
      { triggerType: 'cron', cron: '0 9 * * *', tz: 'Asia/Tokyo' },
      new Date('2026-12-25T23:59:30.000Z'),
    ),
    '2026-12-26T00:00:00.000Z',
  );

  // cron：步进 */15 与列表 10,20 与范围 1-5（周一至周五）
  // 2026-12-26 是周六，下一个工作日 09:15 JST 为周一 2026-12-28 09:15 JST = 2026-12-28T00:15:00Z
  assert.equal(
    computeNextScheduleRunAt(
      { triggerType: 'cron', cron: '*/15 9 * * 1-5', tz: 'Asia/Tokyo' },
      new Date('2026-12-26T01:00:00.000Z'),
    ),
    '2026-12-28T00:00:00.000Z',
  );
  assert.equal(
    computeNextScheduleRunAt(
      { triggerType: 'cron', cron: '15,45 9 * * 1-5', tz: 'Asia/Tokyo' },
      new Date('2026-12-28T00:05:00.000Z'),
    ),
    '2026-12-28T00:15:00.000Z',
  );

  // cron：dow=7 等价周日（2026-12-27 为周日）
  assert.equal(
    computeNextScheduleRunAt(
      { triggerType: 'cron', cron: '30 8 * * 7', tz: 'Asia/Tokyo' },
      new Date('2026-12-26T10:00:00.000Z'),
    ),
    '2026-12-26T23:30:00.000Z', // 2026-12-27 08:30 JST
  );

  // cron：跨夏令时切换（America/New_York 2026-03-08 02:00 跳到 03:00 EDT，UTC-5 -> UTC-4）
  // 2026-03-08 09:00 EDT = 2026-03-08T13:00:00.000Z
  assert.equal(
    computeNextScheduleRunAt(
      { triggerType: 'cron', cron: '0 9 * * *', tz: 'America/New_York' },
      new Date('2026-03-07T15:00:00.000Z'),
    ),
    '2026-03-08T13:00:00.000Z',
  );

  // cron：非法表达式与不可能匹配（2 月 30 日）返回 null
  assert.equal(parseCronExpression('0 9 * *'), null);
  assert.equal(parseCronExpression('60 9 * * *'), null);
  assert.equal(parseCronExpression('*/0 * * * *'), null);
  assert.equal(
    computeNextScheduleRunAt(
      { triggerType: 'cron', cron: '0 9 30 2 *', tz: 'Asia/Tokyo' },
      new Date('2026-01-01T00:00:00.000Z'),
    ),
    null,
  );
});

test('normalizeAssistantScheduleDoc：去重、过滤非法 ID/类型、补全 nextRunAt 与截断字段', () => {
  const nowIso = '2026-12-26T05:00:00.000Z';
  const doc = normalizeAssistantScheduleDoc(
    {
      version: 1,
      updatedAt: nowIso,
      items: [
        {
          id: 'sched_valid001',
          title: '  每日晨报\n汇总  ',
          triggerType: 'cron',
          cron: '0   9  *  *  *',
          tz: 'Asia/Tokyo',
          prompt: '汇总今日待办',
          status: 'active',
          source: 'agent',
          runCount: 2,
          lastStatus: 'done',
          lastResult: 'x'.repeat(600),
        },
        // 重复 id 应被忽略
        {
          id: 'sched_valid001',
          title: '重复条目',
          triggerType: 'interval',
          intervalMinutes: 10,
          prompt: 'dup',
        },
        // 非法 id 应被忽略
        {
          id: 'bad_id',
          title: '非法',
          triggerType: 'once',
          at: '2026-12-27T09:00:00Z',
          prompt: 'bad',
        },
        // 已暂停任务不保留 nextRunAt
        {
          id: 'sched_paused01',
          title: '已暂停任务',
          triggerType: 'interval',
          intervalMinutes: 30,
          tz: 'Invalid/Zone',
          prompt: 'check',
          status: 'paused',
          nextRunAt: '2026-12-26T06:00:00.000Z',
          source: 'migrated:opencode',
          sourceRef: 'oc-job-42',
        },
      ],
    },
    nowIso,
  );

  assert.equal(doc.items.length, 2);
  const first: AssistantScheduleItem = doc.items[0]!;
  assert.equal(first.id, 'sched_valid001');
  assert.equal(first.title, '每日晨报 汇总');
  assert.equal(first.cron, '0 9 * * *');
  assert.equal(first.nextRunAt, '2026-12-27T00:00:00.000Z');
  assert.equal(first.lastResult?.length, 500);
  assert.equal(first.runCount, 2);

  const second: AssistantScheduleItem = doc.items[1]!;
  assert.equal(second.id, 'sched_paused01');
  assert.equal(second.tz, 'Asia/Tokyo'); // 非法时区回退默认
  assert.equal(second.status, 'paused');
  assert.equal(second.nextRunAt, null);
  assert.equal(second.source, 'migrated:opencode');
  assert.equal(second.sourceRef, 'oc-job-42');
});

test('assistant attachment constants', () => {
  assert.equal(MAX_ASSISTANT_ATTACHMENTS, 10);
  assert.equal(ASSISTANT_CHAT_UPLOAD_GROUP, 'temp');
});

test('normalizeAssistantAttachment: 合法字段与可选项', () => {
  const att = normalizeAssistantAttachment({
    fileId: '  file_abcd1234  ',
    fileName: 'a\r\nb\0.png',
    title: '  截图  ',
    mimeType: 'image/png',
    size: 1234,
    group: ' temp ',
    extra: 'ignored',
  });
  assert.deepEqual(att, {
    fileId: 'file_abcd1234',
    fileName: 'ab.png',
    title: '截图',
    mimeType: 'image/png',
    size: 1234,
    group: 'temp',
  });
});

test('normalizeAssistantAttachment: 非法 fileId / 大小 / 文件名被拒绝', () => {
  const base = { fileId: 'file_abcd1234', fileName: 'x.txt', mimeType: 'text/plain', size: 1 };
  assert.ok(normalizeAssistantAttachment(base));
  assert.equal(normalizeAssistantAttachment({ ...base, fileId: 'abcd1234' }), null);
  assert.equal(normalizeAssistantAttachment({ ...base, fileId: 'file_ab' }), null);
  assert.equal(normalizeAssistantAttachment({ ...base, fileId: 'file_../etc' }), null);
  assert.equal(normalizeAssistantAttachment({ ...base, fileId: 42 }), null);
  assert.equal(normalizeAssistantAttachment({ ...base, fileName: '' }), null);
  assert.equal(normalizeAssistantAttachment({ ...base, fileName: '\r\n' }), null);
  assert.equal(normalizeAssistantAttachment({ ...base, size: -1 }), null);
  assert.equal(normalizeAssistantAttachment({ ...base, size: 1.5 }), null);
  assert.equal(normalizeAssistantAttachment({ ...base, size: 512 * 1024 * 1024 + 1 }), null);
  assert.ok(normalizeAssistantAttachment({ ...base, size: 512 * 1024 * 1024 }));
  assert.ok(normalizeAssistantAttachment({ ...base, size: 0 }));
  assert.equal(normalizeAssistantAttachment(null), null);
  assert.equal(normalizeAssistantAttachment('file_abcd1234'), null);
  assert.equal(normalizeAssistantAttachment([]), null);
});

test('normalizeAssistantAttachment: MIME 回退与截断', () => {
  const base = { fileId: 'file_abcd1234', fileName: 'x.bin', size: 1 };
  assert.equal(normalizeAssistantAttachment(base)?.mimeType, 'application/octet-stream');
  assert.equal(
    normalizeAssistantAttachment({ ...base, mimeType: 'not a mime' })?.mimeType,
    'application/octet-stream',
  );
  assert.equal(
    normalizeAssistantAttachment({ ...base, mimeType: 'text/plain\r\n' })?.mimeType,
    'text/plain',
  );
  const long = normalizeAssistantAttachment({
    ...base,
    fileName: 'n'.repeat(400),
    title: 't'.repeat(400),
    group: 'g'.repeat(400),
  });
  assert.equal(long?.fileName.length, 260);
  assert.equal(long?.title?.length, 200);
  assert.equal(long?.group?.length, 80);
  const blank = normalizeAssistantAttachment({ ...base, title: '  ', group: '' });
  assert.equal('title' in (blank ?? {}), false);
  assert.equal('group' in (blank ?? {}), false);
});

test('normalizeAssistantAttachments: 去重与最多 10 项', () => {
  assert.deepEqual(normalizeAssistantAttachments(undefined), []);
  assert.deepEqual(normalizeAssistantAttachments('x'), []);
  const mk = (i: number) => ({
    fileId: `file_item${String(i).padStart(3, '0')}`,
    fileName: `f${i}.txt`,
    mimeType: 'text/plain',
    size: i,
  });
  const dup = normalizeAssistantAttachments([mk(1), mk(1), { bad: true }, mk(2)]);
  assert.deepEqual(dup.map((a) => a.fileId), ['file_item001', 'file_item002']);
  const many = normalizeAssistantAttachments(Array.from({ length: 15 }, (_, i) => mk(i)));
  assert.equal(many.length, MAX_ASSISTANT_ATTACHMENTS);
  assert.equal(many[9]?.fileId, 'file_item009');
});

test('files.json v1/v2 归一化兼容：neco-linux 允许 blobId=null、非法 sourceRef 过滤与 secret+google-drive 硬拦截', () => {
  assert.deepEqual(FILE_BACKEND_VALUES, ['visuhive', 'neco-linux', 'google-drive']);
  assert.deepEqual(FILE_ACCESS_VALUES, ['normal', 'secret']);
  assert.equal(isFileBackend('visuhive'), true);
  assert.equal(isFileBackend('neco-linux'), true);
  assert.equal(isFileBackend('google-drive'), true);
  assert.equal(isFileBackend('s3'), false);
  assert.equal(isFileAccess('normal'), true);
  assert.equal(isFileAccess('secret'), true);
  assert.equal(isFileAccess('read'), false);
  assert.equal(isForbiddenSecretBackend('secret', 'google-drive'), true);
  assert.equal(isForbiddenSecretBackend('secret', 'neco-linux'), false);
  assert.equal(isForbiddenSecretBackend('normal', 'google-drive'), false);

  const shaA = 'a'.repeat(64);
  const shaB = 'b'.repeat(64);
  const refA = `aa/${shaA}`;
  const refB = `bb/${shaB}`;
  assert.equal(NECO_DRIVE_SOURCE_REF_RE.test(refA), true);
  assert.equal(isValidNecoDriveSourceRef(refA), true);
  assert.equal(isValidNecoDriveSourceRef('../etc/passwd'), false);
  assert.equal(isValidNecoDriveSourceRef(`AA/${shaA}`), false);
  assert.equal(isValidNecoDriveSourceRef(`aa/${'a'.repeat(63)}`), false);

  const normalized = getValidFileManifestItems({
    version: 2,
    files: [
      // 1. 合法 v1 旧条目（无 backend/protected/access/rev/cache）
      {
        id: 'file_v1_legacy',
        blobId: `blob_${'1'.repeat(32)}`,
        title: '旧版 PDF',
        fileName: 'legacy.pdf',
        mimeType: 'application/pdf',
        size: 1024,
        sha256: shaA,
        createdAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-10T00:00:00.000Z',
      },
      // 2. 合法 neco-linux v2 条目（blobId=null、带 resident cache、protected=true、access=secret）
      {
        id: 'file_v2_neco_cached',
        backend: 'neco-linux',
        sourceRef: refA,
        blobId: null,
        rev: 3,
        protected: true,
        access: 'secret',
        cache: {
          state: 'resident',
          blobId: `blob_${'2'.repeat(32)}`,
          cachedSha256: shaA,
          cachedAt: '2026-12-27T01:00:00.000Z',
          lastAccessedAt: '2026-12-27T02:00:00.000Z',
        },
        title: '学位认证报告',
        fileName: 'degree.pdf',
        mimeType: 'application/pdf',
        size: 2048,
        sha256: shaA,
        createdAt: '2026-12-27T00:00:00.000Z',
        updatedAt: '2026-12-27T02:00:00.000Z',
      },
      // 3. 合法 neco-linux 未缓存条目（blobId=null、cache 省略）
      {
        id: 'file_v2_neco_cold',
        backend: 'neco-linux',
        sourceRef: refB,
        blobId: null,
        title: '冷数据归档',
        fileName: 'archive.tar.gz',
        mimeType: 'application/gzip',
        size: 900_000_000,
        sha256: shaB,
        createdAt: '2026-12-27T00:00:00.000Z',
        updatedAt: '2026-12-27T00:00:00.000Z',
      },
      // 4. 合法 google-drive normal 条目
      {
        id: 'file_v2_gdrive_ok',
        backend: 'google-drive',
        sourceRef: 'gdrive_id_123',
        blobId: null,
        access: 'normal',
        title: '公开分享资料',
        fileName: 'public.pdf',
        mimeType: 'application/pdf',
        size: 100,
        sha256: shaA,
        createdAt: '2026-12-27T00:00:00.000Z',
        updatedAt: '2026-12-27T00:00:00.000Z',
      },
      // 5. 非法：secret + google-drive 必须被硬拦截丢弃
      {
        id: 'file_v2_gdrive_secret_bad',
        backend: 'google-drive',
        sourceRef: 'gdrive_id_456',
        blobId: null,
        access: 'secret',
        title: '机密合同',
        fileName: 'secret.pdf',
        mimeType: 'application/pdf',
        size: 100,
        sha256: shaA,
        createdAt: '2026-12-27T00:00:00.000Z',
        updatedAt: '2026-12-27T00:00:00.000Z',
      },
      // 6. 非法：neco-linux 缺少或格式错误的 sourceRef（路径穿越 / 前缀不匹配 sha256）
      {
        id: 'file_v2_neco_bad_ref',
        backend: 'neco-linux',
        sourceRef: '../evil/file',
        blobId: null,
        title: '非法路径',
        fileName: 'evil.bin',
        mimeType: 'application/octet-stream',
        size: 10,
        sha256: shaA,
        createdAt: '',
        updatedAt: '',
      },
      {
        id: 'file_v2_neco_mismatch_ref',
        backend: 'neco-linux',
        sourceRef: refB,
        blobId: null,
        title: 'sha256不匹配',
        fileName: 'mismatch.bin',
        mimeType: 'application/octet-stream',
        size: 10,
        sha256: shaA,
        createdAt: '',
        updatedAt: '',
      },
      // 7. 非法：visuhive 缺少 blobId
      {
        id: 'file_v2_vh_no_blob',
        backend: 'visuhive',
        blobId: null,
        title: '无块',
        fileName: 'nob.bin',
        mimeType: 'application/octet-stream',
        size: 10,
        sha256: shaA,
        createdAt: '',
        updatedAt: '',
      },
      // 8. 非法：未知 backend
      {
        id: 'file_v2_unknown_backend',
        backend: 'dropbox',
        blobId: `blob_${'9'.repeat(32)}`,
        title: '未知后端',
        fileName: 'x.bin',
        mimeType: 'application/octet-stream',
        size: 10,
        sha256: shaA,
        createdAt: '',
        updatedAt: '',
      },
    ],
  });

  assert.deepEqual(
    normalized.map((f) => f.id),
    ['file_v1_legacy', 'file_v2_neco_cached', 'file_v2_neco_cold', 'file_v2_gdrive_ok'],
  );

  const v1 = normalized[0]!;
  assert.equal(v1.backend, 'visuhive');
  assert.equal(v1.sourceRef, null);
  assert.equal(v1.rev, 1);
  assert.equal(v1.protected, false);
  assert.equal(v1.access, 'normal');
  assert.equal(v1.cache, null);

  const cached = normalized[1]!;
  assert.equal(cached.backend, 'neco-linux');
  assert.equal(cached.blobId, null);
  assert.equal(cached.sourceRef, refA);
  assert.equal(cached.rev, 3);
  assert.equal(cached.protected, true);
  assert.equal(cached.access, 'secret');
  assert.deepEqual(cached.cache, {
    state: 'resident',
    blobId: `blob_${'2'.repeat(32)}`,
    cachedSha256: shaA,
    cachedAt: '2026-12-27T01:00:00.000Z',
    lastAccessedAt: '2026-12-27T02:00:00.000Z',
  });

  const cold = normalized[2]!;
  assert.equal(cold.backend, 'neco-linux');
  assert.equal(cold.blobId, null);
  assert.deepEqual(cold.cache, {
    state: 'none',
    blobId: null,
    cachedSha256: null,
    cachedAt: null,
    lastAccessedAt: null,
  });
});

test('长期助手分片、旧文档与消息扩展字段归一化', () => {
  for (const raw of [undefined, null, '']) assert.equal(normalizeAssistantAgentId(raw), 'cloud-main');
  for (const raw of ['/', 'ab.json', '../abc', '_aa', 'a', 'a'.repeat(49), 'AB', ' test', 'a b', 5, {}]) {
    assert.throws(() => normalizeAssistantAgentId(raw), /agentId/);
  }
  assert.equal(assistantSessionKey(), 'assistant_session_cloud-main.json');
  assert.equal(assistantShareboardKey('win-desktop'), 'assistant_shareboard_win-desktop.json');
  assert.equal(assistantSysctxKey('a_b'), 'assistant_sysctx_a_b.json');
  assert.equal(assistantMailboxKey('12'), 'assistant_mailbox_12.json');
  assert.throws(() => assistantMailboxKey('../../'), /agentId/);
  const text = '旧'.repeat(8000);
  assert.deepEqual(normalizeTrackedBoardDoc({ content: text }, 'now'), { text, updatedAt: 'now' });
  assert.equal(normalizeTrackedBoardDoc({ text: '', content: text }).text, '');
  const session = normalizeAssistantSessionDoc({
    interactEpoch: 0, lastSeenBoardVersion: -1, pendingBase: {}, pendingContextSync: ['sync', null],
    messages: [{
      id: 'msg', runId: 'run', role: 'assistant', triggerSource: 'mailbox', mailId: 'mail', fromAgentId: 'win-desktop',
      secret: true, desensitizeStatus: 'done', redactedContent: '***',
      toolCalls: Array(40).fill({ name: 'test', summary: text }), fileSummaries: [{ fileId: 'file_test', summary: text }],
    }],
  });
  assert.equal(session.interactEpoch, 1);
  assert.equal(session.lastSeenBoardVersion, 0);
  assert.equal(session.pendingBase, null);
  assert.deepEqual(session.pendingContextSync, ['sync']);
  const m = session.messages[0]!;
  assert.equal(m.triggerSource, 'mailbox');
  assert.equal(m.secret, true);
  assert.equal(m.toolCalls?.length, 30);
  assert.equal(m.toolCalls?.[0]?.summary?.length, 300);
  assert.equal(m.fileSummaries?.[0]?.summary.length, 1000);
  assert.deepEqual(normalizeAssistantSessionDoc(session), session);
});

test('assistant file summaries: strict IDs, first nonblank, control cleanup and limits', () => {
  const items = normalizeAssistantFileSummaries([
    null, { fileId: 'file_123', summary: 'bad' }, { fileId: 'file_1234', summary: '\0 ' },
    { fileId: 'file_1234', summary: ' a\nb\0' }, { fileId: 'file_1234', summary: 'duplicate' },
    ...Array.from({ length: 12 }, (_, i) => ({ fileId: `file_test${i}`, summary: 'x'.repeat(1200) })),
  ]);
  assert.equal(items.length, MAX_ASSISTANT_ATTACHMENTS);
  assert.deepEqual(items[0], { fileId: 'file_1234', summary: 'a b' });
  assert.equal(items[1]?.summary.length, 1000);
});

test('assistant tool calls: control cleanup, caps, truncation aggregate, assistant-only', () => {
  const raw = [
    null,
    { name: '  \0  ' },
    { id: 'c1', name: 'read\nfile', status: 'ok', durationMs: 12.7, summary: ' a\nb\0' },
    { name: 'x'.repeat(200), status: 'invalid', durationMs: -5, summary: 'y'.repeat(500) },
    ...Array.from({ length: 35 }, (_, i) => ({ id: `t${i}`, name: `tool_${i}`, status: i % 2 ? 'error' : 'ok' })),
  ];
  const normalized = normalizeAssistantToolCalls(raw);
  assert.equal(normalized.length, MAX_ASSISTANT_TOOL_CALLS);
  assert.deepEqual(normalized[0], { id: 'c1', name: 'read file', status: 'ok', durationMs: 13, summary: 'a b' });
  assert.equal(normalized[1]?.name.length, 120);
  assert.equal('status' in normalized[1]!, false);
  assert.equal('durationMs' in normalized[1]!, false);
  assert.equal(normalized[1]?.summary?.length, 300);
  assert.equal(normalized[29]?.name, '…（已截断）');
  assert.match(normalized[29]?.summary || '', /共省略 8 条后续工具调用/);

  // Non-assistant messages never carry toolCalls.
  const userSession = normalizeAssistantSessionDoc({
    messages: [{ id: 'u1', runId: 'r1', role: 'user', content: 'hi', toolCalls: [{ name: 'nope' }] }],
  });
  assert.equal(userSession.messages[0]?.toolCalls, undefined);
});


test('保密投影是不可逆白名单，不变更原始消息/明细，拒绝看似合法的姓名、地点及越界类别', () => {
  for (const bad of ['用户张三北京', '账单1234', '咨询疗法\n北京', '口令', '一般信息咨询多余文本', '<img>']) {
    assert.equal(secretPlaceholder('assistant', bad), '[保密回复]');
  }
  for (const topic of ASSISTANT_TOPICS) assert.match(topic, /^[\u4e00-\u9fff]{4,8}$/);
  const session = normalizeAssistantSessionDoc({ messages: [{
    role: 'assistant', runId: 'r', id: 'm', content: 'private', secret: true, redactedContent: '[保密回复：提供健康参考]',
    desensitizeStatus: 'done', statusDetail: 'private', error: 'private', usage: { data: 'private' },
    toolCalls: [{ name: 'private' }], fileSummaries: [{ fileId: 'file_demo', summary: 'private' }],
    attachments: [{ fileName: 'private', fileId: 'file_demo', size: 1 }],
  }] });
  const safe = projectSessionForRunner(session);
  assert.equal(safe.messages[0]?.content, '[保密回复：提供健康参考]');
  assert.equal(safe.messages[0]?.desensitizeStatus, 'done');
  assert.doesNotMatch(JSON.stringify(safe), /private|toolCalls|fileSummaries|attachments/);
  assert.equal(session.messages[0]?.content, 'private');
  assert.equal(session.messages[0]?.toolCalls?.[0]?.name, 'private');
  assert.deepEqual(projectSessionForRunner(safe), safe);
});

test('私密模式协议：assistantSecretboardKey、lastSeenSecretBoardVersion 与未压缩窗口私密投影', () => {
  assert.equal(assistantSecretboardKey(), 'assistant_secretboard_cloud-main.json');
  assert.equal(assistantSecretboardKey('win-desk_1'), 'assistant_secretboard_win-desk_1.json');
  assert.throws(() => assistantSecretboardKey('../bad'), TypeError);

  // 旧文档缺省归一化为 0；非法值/负数归一化为 0；合法正整数保留
  assert.equal(normalizeAssistantSessionDoc({}).lastSeenSecretBoardVersion, 0);
  assert.equal(normalizeAssistantSessionDoc({ lastSeenSecretBoardVersion: -3 }).lastSeenSecretBoardVersion, 0);
  assert.equal(normalizeAssistantSessionDoc({ lastSeenSecretBoardVersion: 1.5 }).lastSeenSecretBoardVersion, 0);
  assert.equal(normalizeAssistantSessionDoc({ lastSeenSecretBoardVersion: 7 }).lastSeenSecretBoardVersion, 7);

  const session = normalizeAssistantSessionDoc({
    compactCursor: 2,
    messages: [
      {
        id: 'old_u', runId: 'r_old', role: 'user', content: 'old-secret-text', secret: true,
        redactedContent: '[保密提问：咨询医疗建议]', desensitizeClaim: { id: 'claim_1', at: 1 },
      },
      {
        id: 'old_a', runId: 'r_old', role: 'assistant', content: 'old-secret-reply', secret: true,
        redactedContent: '[保密回复：提供健康参考]',
        fileSummaries: [{ fileId: 'file_old1', summary: 'old-file-summary' }],
        toolCalls: [{ name: 'old-tool' }],
      },
      {
        id: 'cur_u', runId: 'r_cur', role: 'user', content: 'recent-secret-question', secret: true,
        desensitizeClaim: { id: 'claim_2', at: 2 },
        attachments: [{ fileId: 'file_cur1', fileName: 'lab.pdf', mimeType: 'application/pdf', size: 123 }],
      },
      {
        id: 'cur_a', runId: 'r_cur', role: 'assistant', content: 'recent-secret-answer', secret: true,
        fileSummaries: [{ fileId: 'file_cur1', summary: 'recent-file-summary' }],
        toolCalls: [{ name: 'visuhive_file_download', status: 'ok' }],
      },
      {
        id: 'pub_u', runId: 'r_pub', role: 'user', content: 'normal-question',
      },
    ],
  });
  session.recentBackgrounds = [{ bgId: 'bg_1', kind: 'worker' }];
  session.wakeInput = { runId: 'r_wake', content: 'internal-wake' };

  // 默认投影严格脱敏
  const redacted = projectSessionForRunner(session);
  assert.doesNotMatch(JSON.stringify(redacted), /old-secret|recent-secret|recent-file-summary|old-file-summary|desensitizeClaim|recentBackgrounds|wakeInput/);

  // 私密轮投影：仅未压缩窗口 (index >= compactCursor) 保留原文、attachments、fileSummaries、toolCalls；仍裁剪内部字段
  const revealed = projectSessionForRunner(session, { includeSecret: true });
  assert.equal(revealed.messages[0]?.content, '[保密提问：咨询医疗建议]');
  assert.equal(revealed.messages[1]?.content, '[保密回复：提供健康参考]');
  assert.equal(revealed.messages[1]?.fileSummaries, undefined);
  assert.equal(revealed.messages[1]?.toolCalls, undefined);
  assert.equal(revealed.messages[2]?.content, 'recent-secret-question');
  assert.equal(revealed.messages[2]?.attachments?.[0]?.fileName, 'lab.pdf');
  assert.equal(revealed.messages[2]?.desensitizeClaim, undefined);
  assert.equal(revealed.messages[3]?.content, 'recent-secret-answer');
  assert.equal(revealed.messages[3]?.fileSummaries?.[0]?.summary, 'recent-file-summary');
  assert.equal(revealed.messages[3]?.toolCalls?.[0]?.name, 'visuhive_file_download');
  assert.equal(revealed.messages[4]?.content, 'normal-question');
  assert.equal('recentBackgrounds' in revealed, false);
  assert.equal('wakeInput' in revealed, false);
  assert.equal(revealed.pendingBase, null);
  assert.deepEqual(revealed.pendingContextSync, []);
  assert.deepEqual(revealed.handoffInbox, []);
  assert.deepEqual(revealed.activeBackgrounds, []);
});

test('长期助手注册表归一化（assistant_agents.json）、上限保护与 lastSeenSysctxVersion', () => {
  assert.equal(isAssistantHostKind('cloud'), true);
  assert.equal(isAssistantHostKind('windows'), true);
  assert.equal(isAssistantHostKind('custom'), true);
  assert.equal(isAssistantHostKind('linux'), false);

  const emptyReg = normalizeAssistantAgentsRegistry(null, '2026-12-30T00:00:00Z');
  assert.equal(emptyReg.defaultAgentId, 'cloud-main');
  assert.equal(emptyReg.agents.length, 1);
  assert.equal(emptyReg.agents[0]?.agentId, 'cloud-main');
  assert.equal(emptyReg.agents[0]?.hostKind, 'cloud');

  const rawAgents = [
    { agentId: '../bad', title: '恶意', hostKind: 'cloud' },
    { agentId: 'win-desktop', title: 'Windows 桌面', hostKind: 'windows', deviceSlug: 'my-pc' },
    { agentId: 'win-desktop', title: '重复忽略', hostKind: 'cloud' },
    ...Array.from({ length: 20 }, (_, i) => ({
      agentId: `cloud-${i + 1}`,
      title: `云端助手 ${i + 1}`,
      hostKind: 'cloud',
    })),
  ];
  const reg = normalizeAssistantAgentsRegistry({ defaultAgentId: 'win-desktop', agents: rawAgents });
  assert.equal(reg.agents.length, MAX_ASSISTANT_AGENTS + 1); // 16 capped + auto-prepended cloud-main
  assert.equal(reg.defaultAgentId, 'win-desktop');
  assert.equal(reg.agents[0]?.agentId, 'cloud-main');
  assert.equal(reg.agents[1]?.agentId, 'win-desktop');
  assert.equal(reg.agents[1]?.deviceSlug, 'my-pc');

  const session = normalizeAssistantSessionDoc({ agentId: 'cloud-2', lastSeenSysctxVersion: 4 });
  assert.equal(session.lastSeenSysctxVersion, 4);
  const fresh = createEmptyAssistantSession('2026-12-30T00:00:00Z', 'cloud-2');
  assert.equal(fresh.lastSeenSysctxVersion, 0);
});
