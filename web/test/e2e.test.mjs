import { DEFAULT_ASSISTANT_ROUTE, LEGACY_ASSISTANT_ROUTES } from '../../assistant/src/protocol/index.ts';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import {
  SECRET_ACCESS_KEY,
  findActiveSecretTicket,
  loadSecretAccessLedger,
  requestSecretRead,
} from '../../mcp/secret-access.mjs';
import { createSampleManifest, startAiDeskWorld } from './helpers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.resolve(__dirname, '../dist');

function resolveChromeExecutable() {
  const candidates = [
    process.env.CHROME_BIN,
    process.env.WINAUTO_TEST_CHROME,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('找不到本机 Chrome/Chromium 可执行文件，请设置 CHROME_BIN 或 WINAUTO_TEST_CHROME');
}

let browser;

before(async () => {
  assert.ok(
    fs.existsSync(path.join(DIST_DIR, 'index.html')),
    `请先运行 npm --prefix web run build 生成静态产物：${DIST_DIR}`,
  );
  browser = await chromium.launch({
    executablePath: resolveChromeExecutable(),
    headless: true,
    args: ['--no-sandbox', '--password-store=basic', '--use-mock-keychain'],
  });
});

after(async () => {
  await browser?.close();
});

async function createMobileContext(world, { authenticated = true } = {}) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  });

  if (authenticated) {
    const url = new URL(world.bffOrigin);
    await context.addCookies([
      {
        name: 'vh_session',
        value: world.sessionToken,
        domain: url.hostname,
        path: '/',
        httpOnly: true,
        sameSite: 'Lax',
      },
    ]);
  }

  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  const externalRequests = [];

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });
  page.on('pageerror', (err) => {
    pageErrors.push(String(err));
  });
  page.on('request', (req) => {
    const reqUrl = req.url();
    if (reqUrl.startsWith('http://') || reqUrl.startsWith('https://')) {
      if (!reqUrl.startsWith(world.bffOrigin)) {
        externalRequests.push(reqUrl);
      }
    }
  });

  return { context, page, consoleErrors, pageErrors, externalRequests };
}

test('E2E-1: 未登录访问 /ai-desk/item/plan 自动重定向到 /login?next=%2Fai-desk%2Fitem%2Fplan', async () => {
  const world = await startAiDeskWorld({ staticDir: DIST_DIR });
  const { context, page, externalRequests } = await createMobileContext(world, { authenticated: false });
  try {
    await page.goto(`${world.bffOrigin}/ai-desk/item/plan`, { waitUntil: 'domcontentloaded' });
    await page.waitForURL((u) => u.pathname === '/login', { timeout: 10_000 });
    const finalUrl = new URL(page.url());
    assert.equal(finalUrl.pathname, '/login');
    assert.equal(finalUrl.searchParams.get('next'), '/ai-desk/item/plan');
    assert.equal(finalUrl.search, '?next=%2Fai-desk%2Fitem%2Fplan');
    assert.deepEqual(externalRequests, []);
  } finally {
    await context.close();
    await world.close();
  }
});

test('E2E-2 & E2E-3 & E2E-4: 深链直达查看/CSV编辑、计划表表头防呆、双栏列表切换与离线 KaTeX Markdown 编辑', async () => {
  const world = await startAiDeskWorld({ staticDir: DIST_DIR });
  const { context, page, consoleErrors, pageErrors, externalRequests } = await createMobileContext(world, {
    authenticated: true,
  });

  try {
    // --- 旅程 2：Gemini 深链直达查看与纯文本 CSV 改表 ---
    await page.goto(`${world.bffOrigin}/ai-desk/item/plan`, { waitUntil: 'networkidle' });

    // 底部导航栏包含「空间」「助手」两项，且查看属于「空间」
    const navButtons = page.locator('nav.desk-nav button');
    assert.equal(await navButtons.count(), 2);
    assert.deepEqual(await navButtons.allInnerTexts(), ['空间', '助手']);
    assert.equal(await navButtons.nth(0).getAttribute('aria-current'), 'page');

    // 直接渲染完整计划表与状态胶囊
    await page.locator('table.data-table').waitFor({ state: 'visible' });
    const statusBadges = page.locator('.plan-badge');
    assert.equal(await statusBadges.count(), 2);
    assert.equal(await statusBadges.nth(0).innerText(), '待办');
    assert.equal(await statusBadges.nth(1).innerText(), '完成');

    // 右上角按钮严格为「编辑」
    const editBtn = page.getByRole('button', { name: '编辑' });
    await editBtn.waitFor({ state: 'visible' });
    await editBtn.click();

    // 进入编辑模式：右上角变为「保存」，且 textarea font-size 为 16px 防 iOS 放大
    const viewBtn = page.getByRole('button', { name: '保存', exact: true });
    await viewBtn.waitFor({ state: 'visible' });
    const textarea = page.locator('textarea.editor-textarea');
    await textarea.waitFor({ state: 'visible' });
    const fontSize = await textarea.evaluate((el) => getComputedStyle(el).fontSize);
    assert.equal(fontSize, '16px');

    const currentCsv = await textarea.inputValue();
    const updatedCsv = `${currentCsv}\n进行中,联调手机网页,"15:30, 线上",测试逗号转义`;
    await textarea.fill(updatedCsv);
    await viewBtn.click();

    // 回到查看模式：渲染新行含「进行中」状态胶囊与「15:30, 线上」，后端密文版本 +1
    await page.locator('table.data-table').waitFor({ state: 'visible' });
    await page.getByText('15:30, 线上').waitFor({ state: 'visible' });
    await page.locator('.plan-badge--doing', { hasText: '进行中' }).waitFor({ state: 'visible' });
    await page.locator('.version-pill', { hasText: 'v2' }).waitFor({ state: 'visible' });

    const vaultPlan = world.vault.readDecrypted('plan');
    assert.equal(world.vault.getMeta('plan').version, 2);
    assert.deepEqual(vaultPlan.rows[2], ['进行中', '联调手机网页', '15:30, 线上', '测试逗号转义']);

    // --- 旅程 3：计划表误删/改坏表头防呆 + 取消恢复 ---
    await page.getByRole('button', { name: '编辑' }).click();
    const brokenCsv = (await textarea.inputValue()).replace('状态,任务,时间,备注', '状态,名称,时间,备注');
    await textarea.fill(brokenCsv);
    await page.getByRole('button', { name: '保存', exact: true }).click();

    // 停留在编辑模式，显示中文校验报错且草稿不丢失
    const alertBox = page.locator('[role="alert"]');
    await alertBox.waitFor({ state: 'visible' });
    assert.ok((await alertBox.innerText()).includes('计划表第一行表头必须保持为'));
    assert.equal(await textarea.inputValue(), brokenCsv);

    // 点「取消」恢复查看模式，原数据完好
    await page.getByRole('button', { name: '取消' }).click();
    await page.getByRole('button', { name: '放弃修改' }).click();
    await page.locator('table.data-table').waitFor({ state: 'visible' });
    await page.getByText('15:30, 线上').waitFor({ state: 'visible' });

    // --- 旅程 4：返回「空间」+ 本人可见只读/保密项 + Markdown 离线 KaTeX 渲染与编辑 ---
    await page.getByRole('button', { name: '返回列表' }).click();
    await page.locator('.group-list').waitFor({ state: 'visible' });

    // 确认 AI 只读与仅自己可见条目本人均可看到
    await page.getByText('团队规范').waitFor({ state: 'visible' });
    await page.getByText('AI 只读').waitFor({ state: 'visible' });
    await page.getByText('私人备忘').waitFor({ state: 'visible' });
    await page.getByText('仅自己可见').waitFor({ state: 'visible' });

    // 点击含公式的 Markdown 文档
    await page.getByRole('button', { name: /物理公式笔记/ }).click();
    await page.waitForURL((u) => u.pathname === '/ai-desk/item/notebook.md');

    // 验证离线 KaTeX 渲染（行内与块级均有 .katex 元素），且无外部请求或报错
    await page.locator('.markdown-body .katex').first().waitFor({ state: 'visible' });
    const katexCount = await page.locator('.markdown-body .katex').count();
    assert.ok(katexCount >= 2, `期望至少渲染 2 个 KaTeX 公式，实际 ${katexCount}`);
    assert.ok(await page.locator('.markdown-body .md-math-block .katex').count() >= 1);

    // 切编辑模式追加一段文字再点「保存」保存
    await page.getByRole('button', { name: '编辑' }).click();
    const docTa = page.locator('textarea.editor-textarea');
    const origMd = await docTa.inputValue();
    await docTa.fill(`${origMd}\n\n## 手机端保存验证\n\n纯文本编辑保存顺滑。`);
    await page.getByRole('button', { name: '保存', exact: true }).click();

    await page.getByRole('heading', { name: '手机端保存验证' }).waitFor({ state: 'visible' });
    assert.equal(world.vault.getMeta('notebook.md').version, 2);
    assert.ok(world.vault.readDecrypted('notebook.md').text.includes('纯文本编辑保存顺滑。'));

    // 零外部 CDN 请求、零控制台报错、零页面异常
    assert.deepEqual(externalRequests, []);
    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
    await world.close();
  }
});

test('E2E-5: 兼容 ?item= 深链规范化、visibilitychange 自动同步与 409 冲突草稿保护', async () => {
  const world = await startAiDeskWorld({ staticDir: DIST_DIR });
  const { context, page, consoleErrors, pageErrors, externalRequests } = await createMobileContext(world, {
    authenticated: true,
  });

  try {
    // 1. ?item=table 自动规范化为 /ai-desk/item/table 并直接展示完整表格
    await page.goto(`${world.bffOrigin}/ai-desk/?item=table`, { waitUntil: 'networkidle' });
    await page.waitForURL((u) => u.pathname === '/ai-desk/item/table' && u.search === '');
    await page.getByText('笔记本, A5').waitFor({ state: 'visible' });

    // 2. 模拟云端（如 Gemini MCP）更新 table，页面从后台切回触发 visibilitychange 自动同步
    world.vault.seed('table', {
      cols: ['分类', '物品', '数量', '备注'],
      rows: [
        ['水果', '苹果', '6', '红富士'],
        ['办公', '笔记本, A5', '2', '第一行\n第二行'],
        ['饮品', '气泡水', '12', 'Gemini 追加'],
      ],
    });
    await page.evaluate(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.getByText('Gemini 追加').waitFor({ state: 'visible' });
    await page.getByText('已同步最新内容').waitFor({ state: 'visible' });

    // 3. 409 并发冲突保护：保留用户草稿，提供复制草稿与加载云端最新版按钮
    await page.getByRole('button', { name: '编辑' }).click();
    const ta = page.locator('textarea.editor-textarea');
    const myDraft = `${await ta.inputValue()}\n零食,黑巧,3,手机本地草稿`;
    await ta.fill(myDraft);

    // 模拟在用户保存前另一台设备抢先更新了一版
    world.vault.seed('table', {
      cols: ['分类', '物品', '数量', '备注'],
      rows: [
        ['水果', '苹果', '6', '红富士'],
        ['办公', '笔记本, A5', '2', '第一行\n第二行'],
        ['饮品', '气泡水', '12', 'Gemini 追加'],
        ['家居', '台灯', '1', '桌面端并发写入'],
      ],
    });

    await page.getByRole('button', { name: '保存', exact: true }).click();

    // 停留在编辑模式且保留本地草稿
    const conflictBanner = page.locator('.alert-banner--conflict');
    await conflictBanner.waitFor({ state: 'visible' });
    assert.equal(await ta.inputValue(), myDraft);
    await page.getByRole('button', { name: '复制当前草稿' }).waitFor({ state: 'visible' });

    // 点击「放弃草稿加载云端最新版」恢复云端最新内容
    await page.getByRole('button', { name: '放弃草稿加载云端最新版' }).click();
    await page.getByText('桌面端并发写入').waitFor({ state: 'visible' });

    assert.deepEqual(externalRequests, []);
    // E2E-5 主动制造了一次预期的 409 Conflict 响应，其余不应有任何控制台错误
    const unexpectedConsoleErrors = consoleErrors.filter((m) => !m.includes('409 (Conflict)'));
    assert.deepEqual(unexpectedConsoleErrors, []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
    await world.close();
  }
});

// 1x1 像素透明 PNG，用于真实浏览器 <img> 预览渲染验证
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf0000000501015b79f0b30000000049454e44ae426082',
  'hex',
);
const TINY_PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n',
  'utf8',
);

test('E2E-6: 手机视口切换「文件」列表、存储配额、深链 /ai-desk/file/<id> 预览、重命名、删除与未登录重定向', async () => {
  const world = await startAiDeskWorld({ staticDir: DIST_DIR });
  const pngFile = world.vault.seedFile({
    id: 'file_img00000001',
    title: '架构示意图',
    fileName: 'arch.png',
    mimeType: 'image/png',
    content: TINY_PNG,
    group: '设计',
    summary: 'Stage 1 拓扑图',
  });
  const pptxFile = world.vault.seedFile({
    id: 'file_ppt00000002',
    title: '季度总结演示',
    fileName: 'q4.pptx',
    mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    content: Buffer.from('PK\x03\x04pptx-binary'),
    previewContent: TINY_PDF,
    group: '汇报',
  });
  const zipFile = world.vault.seedFile({
    id: 'file_zip00000003',
    title: '实验数据集',
    fileName: 'dataset.zip',
    mimeType: 'application/zip',
    content: Buffer.from('PK\x05\x06empty-zip'),
  });

  // 1. 未登录访问 /ai-desk/file/<id> 自动重定向到 /login?next=...
  const anon = await createMobileContext(world, { authenticated: false });
  try {
    await anon.page.goto(`${world.bffOrigin}/ai-desk/file/${pngFile.id}`, { waitUntil: 'domcontentloaded' });
    await anon.page.waitForURL((u) => u.pathname === '/login', { timeout: 10_000 });
    const loginUrl = new URL(anon.page.url());
    assert.equal(loginUrl.searchParams.get('next'), `/ai-desk/file/${pngFile.id}`);
  } finally {
    await anon.context.close();
  }

  // 2. 已登录手机视口（390x844）：列表页切「文件」-> 配额进度条 -> 预览 -> 重命名 -> 删除
  const { context, page, consoleErrors, pageErrors, externalRequests } = await createMobileContext(world, {
    authenticated: true,
  });
  try {
    await page.goto(`${world.bffOrigin}/ai-desk/`, { waitUntil: 'networkidle' });

    // 分段控件切到「文件」并切至平铺视图以校验平铺模式无退化
    const filesTab = page.getByRole('tab', { name: /云盘/ });
    await filesTab.waitFor({ state: 'visible' });
    await filesTab.click();
    await page.getByTestId('files-view-mode-flat').click();

    // 校验配额进度条与文件列表
    const quotaCard = page.locator('.quota-card');
    await quotaCard.waitFor({ state: 'visible' });
    assert.match(await quotaCard.innerText(), /已用 .* \/ 2\.00 GB/);
    await page.getByText('架构示意图').waitFor({ state: 'visible' });
    await page.getByText('季度总结演示').waitFor({ state: 'visible' });
    await page.getByText('实验数据集').waitFor({ state: 'visible' });

    // 点击图片文件 -> URL 变为 /ai-desk/file/<id> 并渲染 <img> 预览
    await page.getByRole('button', { name: /架构示意图/ }).click();
    await page.waitForURL((u) => u.pathname === `/ai-desk/file/${pngFile.id}`);
    const previewImg = page.locator('img.file-preview-image');
    await previewImg.waitFor({ state: 'visible' });
    const imgSrc = await previewImg.getAttribute('src');
    assert.equal(imgSrc, `/api/ai-desk/files/${pngFile.id}/content?disposition=inline`);
    await page.waitForFunction(() => {
      const el = document.querySelector('img.file-preview-image');
      return Boolean(el && el.complete && el.naturalWidth > 0);
    });

    // 重命名文件
    await page.locator('.reader-actions .more').click();
    await page.getByRole('button', { name: '重命名' }).click();
    const titleInput = page.locator('#file-title-input');
    await titleInput.waitFor({ state: 'visible' });
    await titleInput.fill('系统架构总图');
    await page.getByRole('button', { name: '保存' }).click();
    await page.getByRole('heading', { name: '系统架构总图' }).waitFor({ state: 'visible' });
    assert.equal(
      world.vault.readDecrypted('files.json').files.find((f) => f.id === pngFile.id).title,
      '系统架构总图',
    );

    // 3. 深链直达带 PDF 预览的 PPTX（?file=<id> 规范化 -> /ai-desk/file/<id> + iframe preview=1）
    await page.goto(`${world.bffOrigin}/ai-desk/?file=${pptxFile.id}`, { waitUntil: 'networkidle' });
    await page.waitForURL((u) => u.pathname === `/ai-desk/file/${pptxFile.id}` && u.search === '');
    const iframe = page.locator('iframe.file-preview-iframe');
    await iframe.waitFor({ state: 'visible' });
    assert.equal(
      await iframe.getAttribute('src'),
      `/api/ai-desk/files/${pptxFile.id}/content?disposition=inline&preview=1`,
    );
    const dlLink = page.getByRole('link', { name: '下载原文件' });
    assert.equal(
      await dlLink.getAttribute('href'),
      `/api/ai-desk/files/${pptxFile.id}/content?disposition=attachment`,
    );

    // 4. 删除 PPTX 文件 -> 跳回「文件」列表且彻底删除 Vault 中的 blob
    await page.locator('.reader-actions .more').click();
    await page.getByRole('button', { name: '删除' }).click();
    await page.getByRole('button', { name: '确认删除' }).click();
    await page.locator('.quota-card').waitFor({ state: 'visible' });
    assert.equal(await page.getByText('季度总结演示').count(), 0);
    assert.equal(world.vault.blobs.has(pptxFile.blobId), false);
    assert.equal(world.vault.blobs.has(pptxFile.previewBlobId), false);

    // 5. 深链直达非预览类型（ZIP）：展示文件信息卡片与「下载文件」主按钮（无 iframe/img）
    await page.goto(`${world.bffOrigin}/ai-desk/file/${zipFile.id}`, { waitUntil: 'networkidle' });
    await page.locator('.file-info-card').waitFor({ state: 'visible' });
    assert.equal(await page.locator('iframe').count(), 0);
    const zipDl = page.getByRole('link', { name: '下载文件' });
    assert.equal(
      await zipDl.getAttribute('href'),
      `/api/ai-desk/files/${zipFile.id}/content?disposition=attachment`,
    );

    assert.deepEqual(externalRequests, []);
    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
    await world.close();
  }
});

test('E2E-7: 手机视口「记忆」分栏、新建、Markdown/KaTeX 查看、编辑与置顶、删除及 /ai-desk/memory/<id> 深链直达', async () => {
  const world = await startAiDeskWorld({ staticDir: DIST_DIR });
  const seeded = world.vault.seedMemory({
    id: 'mem_seed00000001',
    title: '初始核心画像',
    category: 'profile',
    tags: ['身份', '语言'],
    summary: '偏好简体中文与直接结论',
    pinned: true,
    content: '# 核心画像\n\n质能方程：$E=mc^2$。',
  });

  // 1. 未登录访问 /ai-desk/memory/<id> 自动重定向到 /login?next=%2Fai-desk%2Fmemory%2F...
  const anon = await createMobileContext(world, { authenticated: false });
  try {
    await anon.page.goto(`${world.bffOrigin}/ai-desk/memory/${seeded.memory.id}`, { waitUntil: 'domcontentloaded' });
    await anon.page.waitForURL((u) => u.pathname === '/login', { timeout: 10_000 });
    const loginUrl = new URL(anon.page.url());
    assert.equal(loginUrl.searchParams.get('next'), `/ai-desk/memory/${seeded.memory.id}`);
  } finally {
    await anon.context.close();
  }

  // 2. 已登录手机视口（390x844）：切换「记忆」分栏 -> 搜索 -> 新建 -> 查看 -> 编辑与置顶 -> 409 冲突 -> 删除 -> 深链直达
  const { context, page, consoleErrors, pageErrors, externalRequests } = await createMobileContext(world, {
    authenticated: true,
  });
  try {
    await page.goto(`${world.bffOrigin}/ai-desk/`, { waitUntil: 'networkidle' });

    // 切到「记忆」标签
    const memoryTab = page.getByRole('tab', { name: /记忆/ });
    await memoryTab.waitFor({ state: 'visible' });
    await memoryTab.click();
    await page.waitForURL((u) => u.pathname === '/ai-desk/memory');

    // 验证初始记忆显示且 390px 视口无水平溢出
    await page.getByText('初始核心画像').waitFor({ state: 'visible' });
    await page.locator('.memory-card').filter({ hasText: '初始核心画像' }).locator('use[href="#vh-tack"]').first().waitFor({ state: 'visible' });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    assert.equal(overflow, false, '390x844 视口记忆列表不应出现水平溢出');

    // 新建一条记忆
    await page.getByRole('button', { name: '新建记忆' }).click();
    await page.locator('#memory-title-input').fill('代码评审习惯');
    await page.locator('#memory-category-input').fill('preferences');
    await page.locator('#memory-tags-input').fill('CodeReview, 规范');
    await page.locator('#memory-summary-input').fill('先看边界条件与测试覆盖');
    await page.locator('#memory-content-input').fill('## 评审清单\n\n- 检查加密隔离\n- 验证公式：$\\alpha + \\beta = \\gamma$');
    await page.getByRole('button', { name: '保存', exact: true }).click();

    // 跳转到新记忆深链并渲染 Markdown + 离线 KaTeX
    await page.waitForURL((u) => /^\/ai-desk\/memory\/mem_[a-z0-9_-]+$/.test(u.pathname));
    const createdId = new URL(page.url()).pathname.split('/').pop();
    assert.ok(createdId && createdId.startsWith('mem_'));
    await page.getByRole('heading', { name: '评审清单' }).waitFor({ state: 'visible' });
    await page.locator('.markdown-body .katex').first().waitFor({ state: 'visible' });
    await page.locator('.byline').getByText('#CodeReview').waitFor({ state: 'visible' });

    // 编辑并置顶该记忆，先验证未保存离开弹窗，再继续编辑保存
    await page.getByRole('button', { name: '编辑' }).click();
    await page.locator('#memory-pinned-checkbox').check();
    await page.locator('#memory-content-input').fill('## 评审清单\n\n- 已置顶的核心评审标准');

    // 点击返回应触发未保存离开确认弹窗
    await page.getByRole('button', { name: '返回记忆列表' }).click();
    await page.getByRole('heading', { name: '放弃未保存的修改？' }).waitFor({ state: 'visible' });
    await page.getByRole('button', { name: '继续编辑' }).click();

    // 正常保存
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await page.locator('.reader-scroll').getByText('已置顶的核心评审标准').waitFor({ state: 'visible' });
    await page.locator('.version-pill', { hasText: 'v2' }).waitFor({ state: 'visible' });
    assert.equal(world.vault.readDecrypted(createdId).pinned, true);

    // 模拟 409 冲突保护
    await page.getByRole('button', { name: '编辑' }).click();
    await page.locator('#memory-content-input').fill('手机本地未提交草稿');
    world.vault.seedMemory({
      id: createdId,
      title: '代码评审习惯',
      category: 'preferences',
      tags: ['CodeReview', '规范'],
      summary: '先看边界条件与测试覆盖',
      pinned: true,
      content: 'AI 刚刚写入的云端最新版',
    });
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await page.locator('.alert-banner--conflict').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#memory-content-input').inputValue(), '手机本地未提交草稿');
    await page.getByRole('button', { name: '放弃草稿加载云端最新版' }).click();
    await page.getByText('AI 刚刚写入的云端最新版').waitFor({ state: 'visible' });

    // 删除该记忆（二次确认）-> 返回 /ai-desk/memory 列表
    await page.locator('.reader-actions .more').click();
    await page.getByRole('button', { name: '删除' }).click();
    await page.getByRole('button', { name: '确认删除' }).click();
    await page.waitForURL((u) => u.pathname === '/ai-desk/memory');
    assert.equal(await page.getByText('代码评审习惯').count(), 0);
    assert.equal(world.vault.readDecrypted(createdId), null);
    assert.equal(world.vault.getMeta(createdId)?.deleted, true);

    // 深链直达已有记忆 /ai-desk/memory/<id>
    await page.goto(`${world.bffOrigin}/ai-desk/memory/${seeded.memory.id}`, { waitUntil: 'networkidle' });
    await page.getByRole('heading', { name: '初始核心画像' }).waitFor({ state: 'visible' });
    await page.locator('.markdown-body .katex').first().waitFor({ state: 'visible' });

    assert.deepEqual(externalRequests, []);
    const unexpectedConsoleErrors = consoleErrors.filter((m) => !m.includes('409 (Conflict)'));
    assert.deepEqual(unexpectedConsoleErrors, []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
    await world.close();
  }
});

test('E2E-8: 手机视口记事本新建分组、移动分组、重命名、归档隐藏与归档箱展开搜索一键恢复', async () => {
  const world = await startAiDeskWorld({ staticDir: DIST_DIR });
  const { context, page, consoleErrors, pageErrors, externalRequests } = await createMobileContext(world, {
    authenticated: true,
  });

  try {
    await page.goto(`${world.bffOrigin}/ai-desk/`, { waitUntil: 'networkidle' });
    await page.locator('.group-list').waitFor({ state: 'visible' });

    // 1. 新建自定义分组「研究专题」
    await page.getByRole('button', { name: '新建文件夹' }).click();
    await page.locator('#new-group-title-input').fill('研究专题');
    await page.getByRole('button', { name: '创建', exact: true }).click();
    await page.locator('.sectionHead').getByText('研究专题', { exact: true }).waitFor({ state: 'visible' });

    // 2. 通过条目「管理」弹窗重命名、移动到「研究专题」并归档「团队规范」
    await page.locator('[data-manage-item="doc_readonly"]').click();
    await page.locator('#manage-item-title-input').fill('旧版团队规范');
    const newGroupValue = await page.locator('#manage-item-group-select option', { hasText: '研究专题' }).getAttribute('value');
    assert.ok(newGroupValue);
    await page.locator('#manage-item-group-select').selectOption(newGroupValue);
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await page.getByText('旧版团队规范').waitFor({ state: 'visible' });

    // 归档「旧版团队规范」
    await page.locator('[data-manage-item="doc_readonly"]').click();
    await page.getByRole('button', { name: '移入归档箱' }).click();

    // 等待归档箱角标更新为 1，验证常规列表与默认搜索隐藏已归档条目
    const archiveToggle = page.locator('.archive-box__toggle');
    await page.locator('.archive-box__badge', { hasText: '1' }).waitFor({ state: 'visible' });
    assert.equal(await page.locator('.group-list').getByText('旧版团队规范').count(), 0);
    const searchInput = page.getByRole('searchbox', { name: '搜索表格或文档' });
    await searchInput.fill('旧版团队规范');
    await page.getByText(/没有找到匹配/).waitFor({ state: 'visible' });
    await searchInput.fill('');
    assert.match(await archiveToggle.innerText(), /归档箱\s*1/);

    // 3. 展开归档箱 -> 搜索 -> 看到原分组「研究专题」 -> 一键恢复
    await archiveToggle.click();
    const archiveSearch = page.getByRole('searchbox', { name: '搜索归档箱' });
    await archiveSearch.fill('旧版团队规范');
    await page.locator('.archive-box').getByText('原分组：研究专题').waitFor({ state: 'visible' });

    await page.locator('.archive-box').getByRole('button', { name: '恢复' }).click();

    // 恢复后回到「研究专题」分组，归档箱角标归 0
    await page.locator(`.group-section[data-group-id="${newGroupValue}"]`).getByText('旧版团队规范').waitFor({ state: 'visible' });
    assert.match(await archiveToggle.innerText(), /归档箱\s*0/);

    // 4. 验证 plan 详情页不提供归档按钮，普通文档详情页提供归档/恢复按钮
    await page.getByRole('button', { name: /计划表/ }).first().click();
    await page.waitForURL((u) => u.pathname === '/ai-desk/item/plan');
    await page.locator('.byline').waitFor({ state: 'visible' });
    await page.locator('.reader-actions .more').click();
    assert.equal(await page.locator('.desk-menu').getByRole('button', { name: '归档' }).count(), 0);

    // 390px 视口无水平溢出
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    assert.equal(overflow, false, '390x844 视口不应出现水平溢出');

    assert.deepEqual(externalRequests, []);
    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
    await world.close();
  }
});

test('E2E-9: 手机视口（390×844）打开条目历史抽屉、查看文档/表格 Diff 高亮、原文预览与一键无损恢复', async () => {
  const world = await startAiDeskWorld({ staticDir: DIST_DIR });
  const { context, page, consoleErrors, pageErrors, externalRequests } = await createMobileContext(world, {
    authenticated: true,
  });

  try {
    // 1. 先通过 BFF 接口写入多版文档与表格（含显式摘要）
    const cookie = `vh_session=${world.sessionToken}`;
    const bootRes = await fetch(`${world.bffOrigin}/api/ai-desk/bootstrap`, { headers: { cookie } });
    const boot = await bootRes.json();
    const headers = {
      cookie,
      origin: world.bffOrigin,
      'content-type': 'application/json',
      'x-csrf-token': boot.csrfToken,
    };

    const docRes = await fetch(`${world.bffOrigin}/api/ai-desk/items/notebook.md`, { headers: { cookie } });
    const docData = await docRes.json();
    const originalText = docData.item.payload.text;

    await fetch(`${world.bffOrigin}/api/ai-desk/items/notebook.md`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        baseVersion: docData.item.version,
        payload: { text: `${originalText}\n\n第二版追加内容：新增移动端历史对比` },
        summary: '补充移动端历史说明',
      }),
    });

    const tableRes = await fetch(`${world.bffOrigin}/api/ai-desk/items/plan`, { headers: { cookie } });
    const tableData = await tableRes.json();
    await fetch(`${world.bffOrigin}/api/ai-desk/items/plan`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        baseVersion: tableData.item.version,
        payload: {
          cols: tableData.item.payload.cols,
          rows: [
            ['进行中', '准备第一阶段上线清单', '10:00', '更新后备注'],
            ...tableData.item.payload.rows.slice(1),
          ],
        },
      }),
    });

    // 2. 在 390×844 视口打开文档详情页并点击「历史」按钮
    await page.goto(`${world.bffOrigin}/ai-desk/item/notebook.md`, { waitUntil: 'networkidle' });
    await page.getByText('第二版追加内容：新增移动端历史对比').waitFor({ state: 'visible' });
    await page.locator('.reader-actions .more').click();
    await page.getByRole('button', { name: '历史', exact: true }).click();

    const drawer = page.getByTestId('history-drawer');
    await drawer.waitFor({ state: 'visible' });
    await drawer.getByText('补充移动端历史说明').waitFor({ state: 'visible' });

    // 确认默认选中上一版并展示 Unified Diff 高亮
    const docDiff = drawer.getByTestId('doc-diff-view');
    await docDiff.waitFor({ state: 'visible' });
    await docDiff.getByText('第二版追加内容：新增移动端历史对比').waitFor({ state: 'visible' });

    // 检查 390px 视口无水平溢出
    const overflowDoc = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    assert.equal(overflowDoc, false, '历史抽屉在 390x844 视口不应水平溢出');

    // 切换至「原文预览」
    await drawer.getByRole('tab', { name: '原文预览' }).click();
    await drawer.locator('.markdown-body').waitFor({ state: 'visible' });

    // 一键「恢复到此版本」并确认
    await drawer.getByRole('button', { name: '恢复到此版本' }).click();
    await drawer.getByRole('button', { name: '确认恢复' }).click();

    // 抽屉关闭，页面刷新为 v3 且恢复回第 1 版原文
    await drawer.waitFor({ state: 'hidden' });
    await page.locator('.version-pill', { hasText: 'v3' }).waitFor({ state: 'visible' });
    assert.equal(await page.getByText('第二版追加内容：新增移动端历史对比').count(), 0);

    // 3. 验证表格历史单元格 Diff 高亮对比
    await page.goto(`${world.bffOrigin}/ai-desk/item/plan`, { waitUntil: 'networkidle' });
    await page.locator('.reader-actions .more').click();
    await page.getByRole('button', { name: '历史', exact: true }).click();
    await drawer.waitFor({ state: 'visible' });
    const tableDiff = drawer.getByTestId('table-diff-view');
    await tableDiff.waitFor({ state: 'visible' });
    await tableDiff.getByText('对齐契约').waitFor({ state: 'visible' });
    await tableDiff.getByText('更新后备注').waitFor({ state: 'visible' });
    await drawer.getByRole('button', { name: '关闭' }).click();
    await drawer.waitFor({ state: 'hidden' });

    assert.deepEqual(externalRequests, []);
    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
    await world.close();
  }
});

test('E2E-10: 归档箱永久删除二次确认（取消保留、确认删除）、管理弹窗删除、已归档详情页删除跳转与 plan 保护', async () => {
  const world = await startAiDeskWorld({ staticDir: DIST_DIR });
  // 预置三条已归档条目分别验证：归档箱行内删除、管理弹窗删除、详情页删除
  const m = world.vault.readDecrypted('notebook.json');
  for (const id of ['doc_readonly', 'doc_secret', 'table']) {
    const target = m.items.find((i) => i.id === id);
    target.archived = true;
    target.archived_at = '2026-12-25T10:00:00.000Z';
  }
  world.vault.seed('notebook.json', m);

  const { context, page, consoleErrors, pageErrors, externalRequests } = await createMobileContext(world, {
    authenticated: true,
  });

  const deleteRequests = [];
  page.on('request', (req) => {
    if (req.method() === 'DELETE' && req.url().includes('/api/ai-desk/items/')) {
      deleteRequests.push(req.url());
    }
  });

  try {
    await page.goto(`${world.bffOrigin}/ai-desk/`, { waitUntil: 'networkidle' });
    await page.locator('.group-list').waitFor({ state: 'visible' });

    // 1. 展开归档箱，校验角标为 3 且 390px 视口无水平溢出
    const archiveToggle = page.locator('.archive-box__toggle');
    await page.locator('.archive-box__badge', { hasText: '3' }).waitFor({ state: 'visible' });
    await archiveToggle.click();
    await page.locator('.archive-box').getByText('团队规范').waitFor({ state: 'visible' });

    const overflowArchive = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    assert.equal(overflowArchive, false, '390x844 视口展开归档箱（含恢复+删除按钮）不应出现水平溢出');

    // 2. 点击「团队规范」行内「删除」 -> 弹窗展示标题与不可恢复警示 -> 点「取消」不发请求且条目保留
    await page.locator('[data-delete-item="doc_readonly"]').click();
    const dialog = page.locator('[role="dialog"]');
    await dialog.waitFor({ state: 'visible' });
    const dialogText = await dialog.innerText();
    assert.ok(dialogText.includes('团队规范'));
    assert.ok(dialogText.includes('永久删除不可恢复，将同步移除云端与桌面端数据'));

    await dialog.getByRole('button', { name: '取消' }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(deleteRequests.length, 0, '取消二次确认不应发起 DELETE 请求');
    await page.locator('.archive-box').getByText('团队规范').waitFor({ state: 'visible' });
    assert.ok(world.vault.readDecrypted('doc_readonly'));

    // 3. 再次点击「团队规范」行内「删除」 -> 点「确认永久删除」 -> 条目消失、写入 deleted 墓碑、Vault 键已清理
    await page.locator('[data-delete-item="doc_readonly"]').click();
    await page.getByRole('button', { name: '确认永久删除' }).click();
    await page.locator('.archive-box__badge', { hasText: '2' }).waitFor({ state: 'visible' });
    assert.equal(await page.locator('.archive-box').getByText('团队规范').count(), 0);
    assert.equal(deleteRequests.length, 1);
    assert.ok(world.vault.readDecrypted('notebook.json').deleted.includes('doc_readonly'));
    assert.equal(world.vault.readDecrypted('doc_readonly'), null);
    assert.equal(world.vault.getMeta('doc_readonly')?.deleted, true);

    // 4. 在归档箱条目管理弹窗中点击「永久删除」删除「私人备忘」
    await page.locator('.archive-box [data-manage-item="doc_secret"]').click();
    const manageDialog = page.locator('[role="dialog"]');
    await manageDialog.getByRole('button', { name: '永久删除' }).click();
    await page.getByRole('heading', { name: /永久删除「私人备忘」/ }).waitFor({ state: 'visible' });
    await page.getByRole('button', { name: '确认永久删除' }).click();
    await page.locator('.archive-box__badge', { hasText: '1' }).waitFor({ state: 'visible' });
    assert.equal(await page.locator('.archive-box').getByText('私人备忘').count(), 0);
    assert.ok(world.vault.readDecrypted('notebook.json').deleted.includes('doc_secret'));
    assert.equal(world.vault.readDecrypted('doc_secret'), null);

    // 5. 打开已归档条目「采购清单」详情页 -> 点击「永久删除」 -> 确认后跳回列表页且彻底删除
    await page.locator('.archive-box').getByRole('button', { name: /采购清单/ }).click();
    await page.waitForURL((u) => u.pathname === '/ai-desk/item/table');
    await page.locator('.reader-actions .more').click();
    await page.locator('.desk-menu').getByRole('button', { name: '永久删除' }).click();
    await page.getByRole('heading', { name: /永久删除「采购清单」/ }).waitFor({ state: 'visible' });
    await page.getByRole('button', { name: '确认永久删除' }).click();
    await page.waitForURL((u) => u.pathname === '/ai-desk/');
    await page.locator('.archive-box__badge', { hasText: '0' }).waitFor({ state: 'visible' });
    assert.ok(world.vault.readDecrypted('notebook.json').deleted.includes('table'));
    assert.equal(world.vault.readDecrypted('table'), null);

    // 6. 验证 plan 在管理弹窗和详情页均不渲染删除按钮
    await page.locator('[data-manage-item="plan"]').click();
    assert.equal(await page.locator('[role="dialog"]').getByRole('button', { name: /删除/ }).count(), 0);
    await page.locator('[role="dialog"]').getByRole('button', { name: '取消' }).click();

    await page.getByRole('button', { name: /本周计划表/ }).click();
    await page.waitForURL((u) => u.pathname === '/ai-desk/item/plan');
    await page.locator('.byline').waitFor({ state: 'visible' });
    await page.locator('.reader-actions .more').click();
    assert.equal(await page.locator('.desk-menu').getByRole('button', { name: /删除/ }).count(), 0);

    assert.deepEqual(externalRequests, []);
    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
    await world.close();
  }
});

async function settings(page) {
  const gear = page.locator('#settings');
  if (await gear.getAttribute('aria-expanded') !== 'true') await gear.click();
  await page.locator('.desk-menu').waitFor();
}

test('Assistant 态势板在初始加载和失败时禁止编辑，重试后使用真实版本与正文', async () => {
  const world = await startAiDeskWorld({ staticDir: DIST_DIR });
  const { context, page } = await createMobileContext(world);
  const key = 'assistant_shareboard_cloud-main.json';
  world.vault.seed(key, { text: '第一版' });
  world.vault.seed(key, { text: '第二版' });
  const gate = Promise.withResolvers();
  try {
    // Keep SSE from supplying a valid snapshot while the initial GET is stalled.
    await page.addInitScript(() => { window.EventSource = undefined; });
    await page.route('**/api/ai-desk/assistant/state*', async route => {
      await gate.promise;
      await route.fulfill({ status: 503, json: { ok: false, message: '加载失败' } });
    }, { times: 1 });
    await page.goto(`${world.bffOrigin}/ai-desk/assistant`);
    await settings(page);
    const open = page.getByRole('button', { name: '态势板 (Board)' });
    await open.waitFor({ state: 'visible' });
    assert.ok(await open.isDisabled());
    gate.resolve();
    const retry = page.getByRole('button', { name: '重试', exact: true });
    await retry.waitFor({ state: 'visible' });
    assert.ok(await open.isDisabled());
    await page.keyboard.press('Escape');
    await retry.click();
    await settings(page);
    await open.click();
    const input = page.locator('#assistant-board-input');
    assert.equal(await input.inputValue(), '第二版');
    await input.fill('第三版');
    const put = page.waitForRequest(req => req.method() === 'PUT' && req.url().endsWith('/assistant/board'));
    await page.getByRole('button', { name: '保存态势板' }).click();
    assert.equal((await put).postDataJSON().ifVersion, 2);
    await input.waitFor({ state: 'hidden' });
    assert.equal(world.vault.readDecrypted(key).text, '第三版');
  } finally {
    gate.resolve();
    await context.close();
    await world.close();
  }
});

test('E2E-11: Assistant 常驻对话视图、模型切换、SSE 实时流式输出 + KaTeX、IME 防误触、中途停止、态势板编辑与 /ai-desk/assistant 刷新直达', async () => {
  const world = await startAiDeskWorld({ staticDir: DIST_DIR });

  // 1. 未登录直接访问 /ai-desk/assistant -> 重定向 /login?next=%2Fai-desk%2Fassistant
  const anon = await createMobileContext(world, { authenticated: false });
  try {
    await anon.page.goto(`${world.bffOrigin}/ai-desk/assistant`, { waitUntil: 'domcontentloaded' });
    await anon.page.waitForURL((u) => u.pathname === '/login', { timeout: 10_000 });
    const loginUrl = new URL(anon.page.url());
    assert.equal(loginUrl.searchParams.get('next'), '/ai-desk/assistant');
  } finally {
    await anon.context.close();
  }

  // 2. 已登录手机视口（390x844）：底栏切换 Assistant -> Runner 在线与额度 -> 切换模型 -> SSE 流式输出 + KaTeX -> 态势板 -> 停止生成 -> 刷新直达
  const { context, page, consoleErrors, pageErrors, externalRequests } = await createMobileContext(world, {
    authenticated: true,
  });

  async function runnerPost(ep, payload) {
    const res = await fetch(`${world.bffOrigin}/api/ai-desk/assistant/${ep}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${world.mcpKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    return res.json();
  }

  try {
    await page.goto(`${world.bffOrigin}/ai-desk/`, { waitUntil: 'networkidle' });

    // 点击底部导航「Assistant」按钮，地址栏同步为 /ai-desk/assistant
    const assistantNavBtn = page.locator('nav.desk-nav button', { hasText: '助手' });
    await assistantNavBtn.waitFor({ state: 'visible' });
    await assistantNavBtn.click();
    await page.waitForURL((u) => u.pathname === '/ai-desk/assistant');
    assert.equal(await assistantNavBtn.getAttribute('aria-current'), 'page');

    // 初始显示 Runner 离线 & 默认选中 DeepSeek V4 Flash (OpenCode)
    await page.locator('.runner-badge.is-offline', { hasText: 'Runner 离线' }).waitFor({ state: 'visible' });
    const routeSelect = page.locator('.controls');
    assert.ok(await page.locator('#model').isDisabled());
    assert.equal(await routeSelect.getAttribute('data-route'), DEFAULT_ASSISTANT_ROUTE);

    // 390px 视口无水平溢出
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    assert.equal(overflow, false, '390x844 视口 Assistant 页面不应出现水平溢出');

    // 模拟 Runner 上线并挂起长轮询（携带 Gemini 额度）
    const poll1Promise = runnerPost('runner/poll', {
      timeoutMs: 15_000,
      runnerInfo: {
        routes: LEGACY_ASSISTANT_ROUTES,
        quotas: { gemini: { weeklyPct: 32, fiveHourPct: 72 } },
        activeRunId: null,
      },
    });
    await page.locator('.runner-badge.is-online', { hasText: 'Runner 在线' }).waitFor({ state: 'visible' });
    assert.equal(await page.locator('.quota-pill').count(), 0);

    // 切换模型至 Antigravity agy CLI (Gemini Neon)
    await page.locator('#cli').click();
    await page.getByRole('button', { name: 'agy', exact: true }).click();
    await page.getByText(/已切换至 Gemini Neon/).waitFor({ state: 'visible' });
    await page.locator('.quota-pill', { hasText: 'Gemini 周 32% · 5h 72%' }).waitFor({ state: 'visible' });

    // 校验 IME 组合输入期间按 Enter 不误触发送
    const msgInput = page.locator('#assistant-message-input');
    await msgInput.fill('测试中文输入法');
    await msgInput.evaluate((el) => {
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: 'ni' }));
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }));
    });
    await page.waitForTimeout(150);
    // 确认未触发发送（输入框文本仍在且未生成消息气泡）
    assert.equal(await msgInput.inputValue(), '测试中文输入法');
    assert.equal(await page.locator('.assistant-msg').count(), 0);

    // 正常发送提问
    await msgInput.fill('请用公式解释质能方程');
    await page.getByRole('button', { name: '发送', exact: true }).click();

    // Runner 立即被唤醒拿到任务（route 为刚切换的 agy:gemini-4-neon-medium）
    const poll1 = await poll1Promise;
    assert.equal(poll1.ok, true);
    assert.equal(poll1.job.kind, 'turn');
    assert.equal(poll1.job.route, 'agy:gemini-4-neon-medium');
    const run1Id = poll1.job.runId;

    // Runner 推送状态与含 KaTeX 的流式增量
    await runnerPost('runner/event', {
      runId: run1Id,
      type: 'tool',
      detail: '正在通过 Gemini Neon (agy CLI) 思考…',
    });
    await page.getByText('正在通过 Gemini Neon (agy CLI) 思考…').first().waitFor({ state: 'visible' });

    await runnerPost('runner/event', {
      runId: run1Id,
      type: 'delta',
      text: '## 质能方程\n\n爱因斯坦公式为 $E=mc^2$。',
    });
    await page.locator('.assistant-bubble--assistant .katex').first().waitFor({ state: 'visible' });
    await page.locator('.assistant-model-tag', { hasText: /agy.*Gemini Neon.*中/ }).waitFor({ state: 'visible' });

    // Runner 完结并附带态势板更新
    await runnerPost('runner/complete', {
      runId: run1Id,
      kind: 'turn',
      status: 'done',
      content: '## 质能方程\n\n爱因斯坦公式为 $E=mc^2$。',
      routeUsed: 'agy:gemini-4-neon-medium',
      routeLabel: 'Gemini Neon (agy CLI)',
      boardUpdate: '当前主题：相对论公式整理',
    });
    await page.locator('.assistant-state-tag--running').waitFor({ state: 'hidden' });

    // 打开态势板弹窗：能看到 Runner 更新的 Board，手动编辑保存并验证密文落盘
    await settings(page);
    await page.getByRole('button', { name: '态势板 (Board)' }).click();
    const boardTextarea = page.locator('#assistant-board-input');
    await boardTextarea.waitFor({ state: 'visible' });
    assert.equal(await boardTextarea.inputValue(), '当前主题：相对论公式整理');
    await boardTextarea.fill('当前主题：相对论与量子力学整理');
    await page.getByRole('button', { name: '保存态势板' }).click();
    await boardTextarea.waitFor({ state: 'hidden' });
    assert.equal(world.vault.readDecrypted('assistant_shareboard_cloud-main.json').text, '当前主题：相对论与量子力学整理');

    // 第二轮提问 + 中途点击「停止生成」-> Runner 收到 cancelRequested: true
    await msgInput.fill('展开推导广义相对论');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    const poll2 = await runnerPost('runner/poll', { timeoutMs: 2000 });
    const run2Id = poll2.job.runId;
    await runnerPost('runner/event', { runId: run2Id, type: 'delta', text: '正在推导度规张量…' });
    await page.getByText('正在推导度规张量…').waitFor({ state: 'visible' });

    await page.getByRole('button', { name: '停止生成' }).click();
    const cancelCheck = await runnerPost('runner/event', { runId: run2Id, type: 'ping' });
    assert.equal(cancelCheck.cancelRequested, true);
    await runnerPost('runner/complete', {
      runId: run2Id,
      kind: 'turn',
      status: 'canceled',
      content: '',
    });
    await page.locator('.assistant-state-tag--canceled', { hasText: '已停止' }).waitFor({ state: 'visible' });

    // 直接刷新 /ai-desk/assistant：直达 Assistant 视图且模型路由、消息与态势板完整恢复
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForURL((u) => u.pathname === '/ai-desk/assistant');
    await page.locator('.assistant-bubble--assistant .katex').first().waitFor({ state: 'visible' });
    assert.equal(await routeSelect.getAttribute('data-route'), 'agy:gemini-4-neon-medium');
    await page.getByText('正在推导度规张量…').waitFor({ state: 'visible' });

    assert.deepEqual(externalRequests, []);
    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
    await world.close();
  }
});

test('E2E-12: 手机视口（390×844）保密条目点名读取拦截 → 顶栏授权卡片 → 批准 5 分钟倒计时放行 → 立即锁回全链路', async () => {
  const world = await startAiDeskWorld({ staticDir: DIST_DIR });
  const otherMcpKey = `mcpk_${randomBytes(24).toString('base64url')}`;
  world.mcpSecrets.set(otherMcpKey, {
    keyId: 'login_mcp_other',
    keyName: 'Other Device MCP',
    account: world.account,
    revoked: false,
  });

  // 若本地已链接 visuhive-mcp，则启动真实 MCP 网关直连同一个 Account + Vault；否则退化为同账本直调验证
  const visuhiveMcpEntry = path.resolve(__dirname, '../../mcp/node_modules/visuhive-mcp/src/index.mjs');
  let mcpServer = null;
  let mcpReadSecret;

  if (fs.existsSync(visuhiveMcpEntry)) {
    const [{ createAccountResolver, createMcpGateway }, { createAssistantPlugin }] = await Promise.all([
      import(pathToFileURL(visuhiveMcpEntry).href),
      import(pathToFileURL(path.resolve(__dirname, '../../mcp/index.mjs')).href),
    ]);
    const resolver = createAccountResolver({
      accountOrigin: world.accountOrigin,
      internalSecret: world.internalSecret,
    });
    const plugin = createAssistantPlugin({ vaultOrigin: world.vaultOrigin });
    const gateway = createMcpGateway({ resolver, plugins: [plugin], rateLimitPerMin: 120, log: () => {} });
    mcpServer = http.createServer(gateway);
    const mcpOrigin = await new Promise((resolve) => {
      mcpServer.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${mcpServer.address().port}`));
    });
    let rpcId = 1;
    mcpReadSecret = async (mcpKey, args) => {
      const res = await fetch(`${mcpOrigin}/assistant/${mcpKey}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: rpcId++,
          method: 'tools/call',
          params: { name: 'visuhive_notebook_read', arguments: args },
        }),
      });
      const body = await res.json();
      return {
        isError: Boolean(body.result.isError),
        text: body.result.content.map((c) => c.text).join('\n'),
      };
    };
  } else {
    const directStore = {
      async read(key) {
        const meta = world.vault.getMeta(key);
        if (!meta || meta.deleted) return { version: meta?.version ?? 0, exists: false, payload: null };
        return { version: meta.version, exists: true, payload: world.vault.readDecrypted(key) };
      },
      async write(key, baseVersion, payload) {
        const meta = world.vault.getMeta(key);
        if ((meta?.version ?? 0) !== baseVersion) throw Object.assign(new Error('conflict'), { isConflict: true });
        return world.vault.seed(key, payload);
      },
      isConflict: (err) => Boolean(err?.isConflict),
    };
    mcpReadSecret = async (mcpKey, args) => {
      const sec = world.mcpSecrets.get(mcpKey);
      const { ledger } = await loadSecretAccessLedger(directStore, Date.now());
      const ticket = findActiveSecretTicket(ledger, args.id, sec.keyId, Date.now());
      if (!ticket) {
        await requestSecretRead(directStore, {
          itemId: args.id,
          itemTitle: '私人备忘',
          itemKind: 'doc',
          keyId: sec.keyId,
          keyName: sec.keyName,
        });
        return { isError: true, text: '该条目受保密保护，已向用户的 AI Desk 发送临时读取申请。' };
      }
      const doc = world.vault.readDecrypted(args.id);
      return { isError: false, text: `[保密 · 临时只读放行中] ${doc.text}` };
    };
  }

  const { context, page, consoleErrors, pageErrors, externalRequests } = await createMobileContext(world, {
    authenticated: true,
  });

  try {
    // 1. 外部 MCP 精确点名读取 secret 条目 -> 未批准，零正文泄露并写入加密 secret_access.json
    const beforeApprove = await mcpReadSecret(world.mcpKey, { id: 'doc_secret' });
    assert.equal(beforeApprove.isError, true);
    assert.match(beforeApprove.text, /该条目受保密保护/);
    assert.doesNotMatch(beforeApprove.text, /仅自己可见/);
    assert.ok(world.vault.readDecrypted(SECRET_ACCESS_KEY));

    // 2. 打开手机端 AI Desk Web：顶栏立即渲染保密读取申请卡片（且 390px 视口零水平溢出）
    await page.goto(`${world.bffOrigin}/ai-desk/`, { waitUntil: 'networkidle' });
    const bar = page.getByTestId('secret-access-bar');
    await bar.waitFor({ state: 'visible' });
    await bar.getByText('保密读取申请').waitFor({ state: 'visible' });
    await bar.getByRole('button', { name: '私人备忘' }).waitFor({ state: 'visible' });
    await bar.getByText('请求密钥：Local Bridge').waitFor({ state: 'visible' });

    const overflowPending = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    assert.equal(overflowPending, false, '待批授权卡在 390x844 视口不应水平溢出');

    // 点击条目名跳转至该保密条目详情页确认内容，且顶栏授权卡持续可见
    await bar.getByRole('button', { name: '私人备忘' }).click();
    await page.waitForURL((u) => u.pathname === '/ai-desk/item/doc_secret');
    await page.getByText('仅自己可见，MCP 不可见。').waitFor({ state: 'visible' });
    await bar.waitFor({ state: 'visible' });

    // 3. 点击「批准读取（5 分钟）」-> 切换为「保密条目临时开放中」+ 实时 MM:SS 倒计时 +「立即锁回」
    await bar.getByRole('button', { name: '批准读取（5 分钟）' }).click();
    await bar.getByText('保密条目临时开放中').waitFor({ state: 'visible' });
    const countdown = bar.getByTestId('secret-access-countdown');
    await countdown.waitFor({ state: 'visible' });
    assert.match(await countdown.innerText(), /^0[45]:\d{2}$/);
    const revokeBtn = bar.getByRole('button', { name: '立即锁回' });
    await revokeBtn.waitFor({ state: 'visible' });

    // 4. 此时获批密钥调用 MCP 读取成功，而同账号另一把密钥依然被硬拒！
    const afterApprove = await mcpReadSecret(world.mcpKey, { id: 'doc_secret', start_line: 1, end_line: 3 });
    assert.equal(afterApprove.isError, false);
    assert.match(afterApprove.text, /保密 · 临时只读放行中/);
    assert.match(afterApprove.text, /仅自己可见，MCP 不可见/);

    const otherKeyBlocked = await mcpReadSecret(otherMcpKey, { id: 'doc_secret' });
    assert.equal(otherKeyBlocked.isError, true);
    assert.doesNotMatch(otherKeyBlocked.text, /仅自己可见/);

    // 5. 先拒绝 otherMcpKey 刚触发的待批卡，再点击「立即锁回」关闭 Local Bridge 的活跃票据
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await bar.getByText('请求密钥：Other Device MCP').waitFor({ state: 'visible' });
    await bar.locator('[data-secret-access-status="pending"]').getByRole('button', { name: '拒绝' }).click();
    await bar.locator('[data-secret-access-status="pending"]').waitFor({ state: 'hidden' });

    await bar.getByRole('button', { name: '立即锁回' }).click();
    await bar.waitFor({ state: 'hidden' });
    assert.equal(await page.getByTestId('secret-access-bar').count(), 0, '无待批和活跃票据时应渲染 null');

    // 6. 锁回后外部 MCP 再次读取立即被拒且零正文泄露
    const afterRevoke = await mcpReadSecret(world.mcpKey, { id: 'doc_secret' });
    assert.equal(afterRevoke.isError, true);
    assert.match(afterRevoke.text, /该条目受保密保护/);
    assert.doesNotMatch(afterRevoke.text, /仅自己可见/);

    assert.deepEqual(externalRequests, []);
    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
    if (mcpServer) {
      mcpServer.closeAllConnections?.();
      await new Promise((r) => mcpServer.close(r));
    }
    await world.close();
  }
});

test('E2E-13: Assistant 超长对话 + 工具调用 + 流式输出 + 顶栏授权卡下视口锁定、输入栏不裁切且精准贴底并尊重用户上滚', async () => {
  const world = await startAiDeskWorld({ staticDir: DIST_DIR });

  // 构造超出一屏高度的列表项，保证「列表」页可真实向下滚动
  const longManifest = createSampleManifest();
  for (let i = 1; i <= 20; i += 1) {
    longManifest.items.push({
      id: `doc_long_${i}`,
      kind: 'doc',
      title: `长列表条目 ${String(i).padStart(2, '0')} - 用于测试切换页签前外层窗口滚动归零`,
      group: 'doc',
      access: 'write',
    });
  }
  world.vault.seed('notebook.json', longManifest);

  // 构造 22 条长对话（> 2.5 倍视口高度）写入 assistant_session.json
  const seededMessages = [];
  const baseTs = Date.now() - 30 * 60_000;
  for (let i = 1; i <= 11; i += 1) {
    const runId = `run_seed_${i}`;
    const userTs = new Date(baseTs + i * 20_000).toISOString();
    const asstTs = new Date(baseTs + i * 20_000 + 8_000).toISOString();
    seededMessages.push({
      id: `msg_u_${i}`,
      runId,
      role: 'user',
      content: `第 ${i} 轮提问：请详细梳理项目里程碑与部署验证清单，并给出可执行步骤说明（${i}）。`,
      route: 'opencode:deepseek/deepseek-flash',
      routeLabel: 'DeepSeek V4 Flash (OpenCode)',
      status: 'done',
      createdAt: userTs,
    });
    seededMessages.push({
      id: `msg_a_${i}`,
      runId,
      role: 'assistant',
      content: [
        `### 第 ${i} 轮分析结论`,
        '',
        `1. 检查构建与类型检查输出，确认所有模块边界清晰（轮次 ${i}）。`,
        `2. 核对单层 Flex 视口高度与内部滚动容器边界，确保在手机端与桌面端均不出现外层双滚动条。`,
        `3. 持续跟踪工具调用状态与流式输出增量，保持最新内容完整展示在输入栏上方。`,
      ].join('\n'),
      route: 'opencode:deepseek/deepseek-flash',
      routeLabel: 'DeepSeek V4 Flash (OpenCode)',
      status: 'done',
      createdAt: asstTs,
      completedAt: asstTs,
    });
  }
  world.vault.seed('assistant_session.json', {
    version: 1,
    updatedAt: new Date().toISOString(),
    selectedRoute: 'opencode:deepseek/deepseek-flash',
    compactSummary: '',
    compactCursor: 0,
    cliSessions: {},
    messages: seededMessages,
  });

  const { context, page, consoleErrors, pageErrors, externalRequests } = await createMobileContext(world, {
    authenticated: true,
  });

  async function runnerPost(ep, payload) {
    const res = await fetch(`${world.bffOrigin}/api/ai-desk/assistant/${ep}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${world.mcpKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    return res.json();
  }

  async function measureAssistantGeometry() {
    return page.evaluate(
      () =>
        new Promise((resolve) => {
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              const timeline = document.querySelector('.assistant-timeline');
              const composer = document.querySelector('.assistant-composer');
              const nav = document.querySelector('.desk-nav');
              const assistantBubbles = document.querySelectorAll('.assistant-bubble--assistant');
              const lastBubble = assistantBubbles[assistantBubbles.length - 1] ?? null;

              const timelineRect = timeline?.getBoundingClientRect();
              const composerRect = composer?.getBoundingClientRect();
              const navRect = nav?.getBoundingClientRect();
              const lastBubbleRect = lastBubble?.getBoundingClientRect();

              resolve({
                scrollY: window.scrollY,
                innerHeight: window.innerHeight,
                docScrollHeight: document.documentElement.scrollHeight,
                docOverflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
                timelineScrollHeight: timeline ? timeline.scrollHeight : 0,
                timelineScrollTop: timeline ? timeline.scrollTop : 0,
                timelineClientHeight: timeline ? timeline.clientHeight : 0,
                timelineBottomGap: timeline
                  ? timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight
                  : Number.POSITIVE_INFINITY,
                timelineRect: timelineRect
                  ? { top: timelineRect.top, bottom: timelineRect.bottom, height: timelineRect.height }
                  : null,
                composerRect: composerRect
                  ? { top: composerRect.top, bottom: composerRect.bottom, height: composerRect.height }
                  : null,
                navRect: navRect
                  ? { top: navRect.top, bottom: navRect.bottom, height: navRect.height }
                  : null,
                lastBubbleRect: lastBubbleRect
                  ? { top: lastBubbleRect.top, bottom: lastBubbleRect.bottom, height: lastBubbleRect.height }
                  : null,
              });
            });
          });
        }),
    );
  }

  function assertViewportAndPinnedBottom(g, label) {
    assert.equal(g.scrollY, 0, `${label}: window.scrollY 必须为 0`);
    assert.ok(
      g.docScrollHeight <= g.innerHeight + 1,
      `${label}: 文档高度(${g.docScrollHeight})不应超出视口(${g.innerHeight})`,
    );
    assert.equal(g.docOverflowX, false, `${label}: 不应出现水平溢出`);
    assert.ok(g.composerRect && g.navRect && g.lastBubbleRect, `${label}: 关键 DOM 元素均应可见`);
    assert.ok(g.composerRect.top >= 0, `${label}: 输入栏顶部(${g.composerRect.top})应在视口内`);
    assert.ok(
      g.composerRect.bottom <= g.navRect.top + 1,
      `${label}: 输入栏底边(${g.composerRect.bottom})不得掉到底部导航栏(${g.navRect.top})下方`,
    );
    assert.ok(
      g.lastBubbleRect.bottom <= g.composerRect.top + 1,
      `${label}: 最新助手气泡底边(${g.lastBubbleRect.bottom})应完整位于输入栏(${g.composerRect.top})上方`,
    );
    assert.ok(
      g.timelineBottomGap <= 2,
      `${label}: timeline 贴底误差(${g.timelineBottomGap}px)应 <= 2px`,
    );
  }

  try {
    // 1. 先在「列表」页真实向下滚动外层窗口，再点击底部 Assistant 切入
    await page.goto(`${world.bffOrigin}/ai-desk/`, { waitUntil: 'networkidle' });
    await page.getByText('长列表条目 20').waitFor({ state: 'visible' });
    const listScrollY = await page.evaluate(() => {
      const library = document.querySelector('#library');
      library.scrollTo(0, 600);
      return library.scrollTop;
    });
    assert.ok(listScrollY > 200, `列表页应可真实向下滚动，当前 scrollY=${listScrollY}`);

    const assistantNavBtn = page.locator('nav.desk-nav button', { hasText: '助手' });
    await assistantNavBtn.click();
    await page.waitForURL((u) => u.pathname === '/ai-desk/assistant');
    await page.locator('.assistant-msg').nth(19).waitFor({ state: 'visible' });

    const afterEnter = await measureAssistantGeometry();
    assert.ok(
      afterEnter.timelineScrollHeight > afterEnter.innerHeight * 2.5,
      `长对话高度(${afterEnter.timelineScrollHeight})应超过 2.5 倍视口(${afterEnter.innerHeight * 2.5})`,
    );
    assertViewportAndPinnedBottom(afterEnter, '从已滚动列表页切入 Assistant 后');

    // 2. 启动 Runner 并发送新消息 -> 触发 running + tool（调用工具: write 令 .assistant-stop-row 出现）
    const pollPromise = runnerPost('runner/poll', {
      timeoutMs: 15_000,
      runnerInfo: { activeRunId: null },
    });
    const msgInput = page.locator('#assistant-message-input');
    await msgInput.fill('请写入最新的实验分析报告并汇总关键指标');
    await page.getByRole('button', { name: '发送', exact: true }).click();

    const poll = await pollPromise;
    assert.equal(poll.ok, true);
    const runId = poll.job.runId;

    await page.locator('.assistant-stop-row').waitFor({ state: 'visible' });
    await runnerPost('runner/event', {
      runId,
      type: 'tool',
      detail: '调用工具: write',
    });
    await page.locator('.assistant-stop-row__hint', { hasText: '调用工具: write' }).waitFor({ state: 'visible' });

    const duringTool = await measureAssistantGeometry();
    assertViewportAndPinnedBottom(duringTool, 'running + 调用工具: write 状态栏出现后');

    // 3. 连续推送流式 delta（含多段正文与代码块显著撑高气泡），验证始终精准贴底且无外层滚动跳位
    await runnerPost('runner/event', {
      runId,
      type: 'delta',
      text: [
        '## 工具写入进度',
        '',
        '已完成 `write` 工具调用并落盘第一阶段报告，关键验证项如下：',
        '',
        '- 外层视口锁定 `100dvh`，`window.scrollY === 0`',
        '- 底部输入栏与停止生成条完整停靠在底部导航栏正上方',
        '',
        '```txt',
        'line 1: viewport height locked',
        'line 2: timeline scrollTop pinned to bottom',
        'line 3: no outer scrollbar leak',
        '```',
      ].join('\n'),
    });
    await page.getByText('line 3: no outer scrollbar leak').waitFor({ state: 'visible' });

    const duringDelta = await measureAssistantGeometry();
    assertViewportAndPinnedBottom(duringDelta, '流式 delta 撑高气泡后');

    // 4. 在生成期间让输入框多行撑高（触发 timeline 容器可视高度缩小），验证 ResizeObserver 仍保持精准贴底且不掉底栏
    await msgInput.fill('草稿第一行\n草稿第二行\n草稿第三行\n草稿第四行');
    const afterTextareaGrow = await measureAssistantGeometry();
    assertViewportAndPinnedBottom(afterTextareaGrow, '多行输入框撑高后');
    await msgInput.fill('');

    // 4b. 在 Assistant 视图下弹出顶部 SecretAccessBar：总高度仍严格锁在 100dvh 内、输入栏不被挤出且 timeline 仍贴底
    await requestSecretRead(
      {
        async read(key) {
          const meta = world.vault.getMeta(key);
          if (!meta || meta.deleted) return { version: meta?.version ?? 0, exists: false, payload: null };
          return { version: meta.version, exists: true, payload: world.vault.readDecrypted(key) };
        },
        async write(key, baseVersion, payload) {
          const meta = world.vault.getMeta(key);
          if ((meta?.version ?? 0) !== baseVersion) throw Object.assign(new Error('conflict'), { isConflict: true });
          return world.vault.seed(key, payload);
        },
        isConflict: (err) => Boolean(err?.isConflict),
      },
      {
        itemId: 'doc_secret',
        itemTitle: '私人备忘',
        itemKind: 'doc',
        keyId: 'login_mcp_1',
        keyName: 'Local Bridge',
      },
    );
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.getByTestId('secret-access-bar').waitFor({ state: 'visible' });
    const afterSecretBar = await measureAssistantGeometry();
    assertViewportAndPinnedBottom(afterSecretBar, '顶栏 SecretAccessBar 出现后');

    // 5. 模拟用户主动向上滚动查看历史，后续流式 delta 不应强行把用户拉回底部
    const scrollTopAfterUserScrollUp = await page.evaluate(() => {
      const el = document.querySelector('.assistant-timeline');
      if (!el) return -1;
      el.scrollTop = Math.max(0, el.scrollTop - 420);
      el.dispatchEvent(new Event('scroll'));
      return el.scrollTop;
    });
    assert.ok(scrollTopAfterUserScrollUp >= 0);

    await runnerPost('runner/event', {
      runId,
      type: 'delta',
      text: '\n\n补充一段后续流式输出，用于验证用户上滚阅读历史时不会被强行拽回底部。',
    });
    await page.getByText('补充一段后续流式输出').waitFor({ state: 'visible' });

    const whileReadingHistory = await measureAssistantGeometry();
    assert.equal(whileReadingHistory.scrollY, 0, '阅读历史期间 window.scrollY 仍须为 0');
    assert.ok(
      whileReadingHistory.composerRect.bottom <= whileReadingHistory.navRect.top + 1,
      '阅读历史期间输入栏仍应紧贴底栏上方',
    );
    assert.ok(
      Math.abs(whileReadingHistory.timelineScrollTop - scrollTopAfterUserScrollUp) <= 2,
      `用户上滚阅读历史位置应被保留（期望 ${scrollTopAfterUserScrollUp}，实际 ${whileReadingHistory.timelineScrollTop}）`,
    );

    // 6. 完结本轮生成，确认零报错与零外部请求
    await runnerPost('runner/complete', {
      runId,
      kind: 'turn',
      status: 'done',
      content: '## 工具写入进度\n\n已完成 `write` 工具调用并落盘第一阶段报告。',
    });
    await page.locator('.assistant-stop-row').waitFor({ state: 'hidden' });

    assert.deepEqual(externalRequests, []);
    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
    await world.close();
  }
});

test('E2E-14: Assistant 消息分页加载、顶部“加载更多”图标按钮、滚动锚定与新消息贴底', async () => {
  const world = await startAiDeskWorld({ staticDir: DIST_DIR });

  // 预置 46 条消息（23 轮），超过默认单页 20 条上限（将分成 20 + 20 + 6 三页）
  const seededMessages = [];
  const baseTs = Date.now() - 90 * 60_000;
  for (let i = 1; i <= 23; i += 1) {
    const runId = `run_pg_${i}`;
    const userTs = new Date(baseTs + i * 20_000).toISOString();
    const asstTs = new Date(baseTs + i * 20_000 + 6_000).toISOString();
    seededMessages.push({
      id: `msg_pg_u_${i}`,
      runId,
      role: 'user',
      content: `分页测试第 ${i} 轮提问：记录历史阶段进展与关键结论（U-${i}）。`,
      route: 'opencode:deepseek/deepseek-flash',
      routeLabel: 'DeepSeek V4 Flash (OpenCode)',
      status: 'done',
      createdAt: userTs,
    });
    seededMessages.push({
      id: `msg_pg_a_${i}`,
      runId,
      role: 'assistant',
      content: [
        `### 第 ${i} 轮回复摘要（A-${i}）`,
        '',
        `- 本轮归档关键事项 ${i}A，确保首屏只渲染最新分页以减轻 Markdown 渲染开销。`,
        `- 向上滚动到顶部后显示加载更多图标按钮，点击后锚定视口位置不跳底。`,
      ].join('\n'),
      route: 'opencode:deepseek/deepseek-flash',
      routeLabel: 'DeepSeek V4 Flash (OpenCode)',
      status: 'done',
      createdAt: asstTs,
      completedAt: asstTs,
    });
  }
  world.vault.seed('assistant_session.json', {
    version: 1,
    updatedAt: new Date().toISOString(),
    selectedRoute: 'opencode:deepseek/deepseek-flash',
    compactSummary: '',
    compactCursor: 0,
    cliSessions: {},
    messages: seededMessages,
  });

  const { context, page, consoleErrors, pageErrors, externalRequests } = await createMobileContext(world, {
    authenticated: true,
  });

  const historyRequests = [];
  page.on('request', (req) => {
    if (req.method() === 'GET' && req.url().includes('/api/ai-desk/assistant/messages')) {
      historyRequests.push(req.url());
    }
  });

  async function runnerPost(ep, payload) {
    const res = await fetch(`${world.bffOrigin}/api/ai-desk/assistant/${ep}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${world.mcpKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    return res.json();
  }

  async function scrollTimelineTo(top) {
    await page.evaluate((targetTop) => {
      const el = document.querySelector('.assistant-timeline');
      if (!el) return;
      el.scrollTop = targetTop;
      el.dispatchEvent(new Event('scroll'));
    }, top);
  }

  try {
    // 1. 首屏进入 Assistant：仅渲染最新 20 条（msg_pg_u_14 .. msg_pg_a_23），贴底且不显示顶部加载更多按钮，也不请求历史分页接口
    await page.goto(`${world.bffOrigin}/ai-desk/assistant`, { waitUntil: 'networkidle' });
    await page.locator('.assistant-msg').nth(19).waitFor({ state: 'visible' });

    const initialIds = await page.locator('.assistant-msg').evaluateAll((els) =>
      els.map((el) => el.getAttribute('data-msg-id')),
    );
    assert.equal(initialIds.length, 20, '首屏应仅渲染最新一页 20 条消息');
    assert.equal(initialIds[0], 'msg_pg_u_14');
    assert.equal(initialIds[19], 'msg_pg_a_23');
    assert.equal(historyRequests.length, 0, '首屏不在顶部时不应自动触发 GET /messages');

    const loadMoreBtn = page.getByTestId('assistant-load-more-btn');
    assert.equal(await loadMoreBtn.count(), 0, '在底部查看最新对话时不显示“加载更多”按钮');

    // 向上滚到中间位置（未到顶）仍不显示按钮、不触发加载
    await scrollTimelineTo(400);
    assert.equal(await loadMoreBtn.count(), 0, '未滚到最顶部时不应显示“加载更多”按钮');
    assert.equal(historyRequests.length, 0);

    // 2. 滚到最顶部 -> 显示带 SVG 图标的“加载更多”按钮
    await scrollTimelineTo(0);
    await loadMoreBtn.waitFor({ state: 'visible' });
    assert.match(await loadMoreBtn.innerText(), /加载更多/);
    assert.equal(await loadMoreBtn.locator('svg').count(), 1, '“加载更多”按钮应包含 SVG 图标');

    // 3. 点击一次“加载更多”前记录当前最早消息（msg_pg_u_14）的屏幕位置；点击后加载 20 条并锚定视口不跳底也不跳顶
    const beforeAnchor = await page.evaluate(() => {
      const timeline = document.querySelector('.assistant-timeline');
      const anchorEl = document.querySelector('[data-msg-id="msg_pg_u_14"]');
      return {
        scrollTop: timeline.scrollTop,
        scrollHeight: timeline.scrollHeight,
        anchorTop: anchorEl.getBoundingClientRect().top,
      };
    });

    await loadMoreBtn.click();
    await page.waitForFunction(() => document.querySelectorAll('.assistant-msg').length === 40);

    const afterFirstLoad = await page.evaluate(() => {
      const timeline = document.querySelector('.assistant-timeline');
      const anchorEl = document.querySelector('[data-msg-id="msg_pg_u_14"]');
      return {
        scrollTop: timeline.scrollTop,
        scrollHeight: timeline.scrollHeight,
        bottomGap: timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight,
        anchorTop: anchorEl.getBoundingClientRect().top,
        firstId: document.querySelector('.assistant-msg')?.getAttribute('data-msg-id'),
      };
    });
    assert.equal(afterFirstLoad.firstId, 'msg_pg_u_4');
    assert.ok(afterFirstLoad.scrollHeight > beforeAnchor.scrollHeight + 200);
    assert.ok(
      Math.abs(afterFirstLoad.anchorTop - beforeAnchor.anchorTop) <= 4,
      `前插历史后锚点消息应停留在原视口位置（前 ${beforeAnchor.anchorTop}px，后 ${afterFirstLoad.anchorTop}px）`,
    );
    assert.ok(afterFirstLoad.scrollTop > 100, '加载历史后不应跳回 scrollTop=0');
    assert.ok(afterFirstLoad.bottomGap > 100, '加载历史后不应强行跳到底部');
    assert.equal(await loadMoreBtn.count(), 0, '锚定后已离开顶部，按钮应自动隐藏');

    // 4. 模拟切屏后切回（visibilitychange 静默刷新 GET /state）：已展开的 40 条历史消息不被最新 20 条覆盖冲掉
    const stateRefreshPromise = page.waitForResponse(
      (res) => res.url().includes('/api/ai-desk/assistant/state') && res.status() === 200,
    );
    await page.evaluate(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await stateRefreshPromise;
    await page.waitForTimeout(80);
    assert.equal(
      await page.locator('.assistant-msg').count(),
      40,
      '切屏静默刷新后应保留用户已展开的 40 条历史消息',
    );

    // 5. 再次滚到最顶部并点击“加载更多”加载剩余最后 6 条 -> 全部加载完后按钮彻底隐藏
    await scrollTimelineTo(0);
    await loadMoreBtn.waitFor({ state: 'visible' });

    const beforeSecondAnchor = await page.evaluate(() => {
      const anchorEl = document.querySelector('[data-msg-id="msg_pg_u_4"]');
      return { anchorTop: anchorEl.getBoundingClientRect().top };
    });

    await loadMoreBtn.click();
    await page.waitForFunction(() => document.querySelectorAll('.assistant-msg').length === 46);

    const afterSecondLoad = await page.evaluate(() => {
      const timeline = document.querySelector('.assistant-timeline');
      const anchorEl = document.querySelector('[data-msg-id="msg_pg_u_4"]');
      return {
        scrollTop: timeline.scrollTop,
        bottomGap: timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight,
        anchorTop: anchorEl.getBoundingClientRect().top,
        firstId: document.querySelector('.assistant-msg')?.getAttribute('data-msg-id'),
      };
    });
    assert.equal(afterSecondLoad.firstId, 'msg_pg_u_1');
    assert.ok(
      Math.abs(afterSecondLoad.anchorTop - beforeSecondAnchor.anchorTop) <= 4,
      `最后一页加载后锚点消息位置应保持稳定（前 ${beforeSecondAnchor.anchorTop}px，后 ${afterSecondLoad.anchorTop}px）`,
    );
    assert.ok(afterSecondLoad.bottomGap > 100, '加载完最后一页后仍不应强行跳到底部');

    // 滚到最顶确认已无更多历史 -> 按钮不再出现
    await scrollTimelineTo(0);
    await page.waitForTimeout(80);
    assert.equal(await loadMoreBtn.count(), 0, '全部历史加载完成后顶部不应再显示“加载更多”按钮');
    assert.equal(await page.locator('.assistant-load-more-slot').count(), 0);

    // 6. 发送新消息并流式输出 -> 应恢复正常贴底，视口不溢出
    const pollPromise = runnerPost('runner/poll', {
      timeoutMs: 15_000,
      runnerInfo: { activeRunId: null },
    });
    await page.locator('#assistant-message-input').fill('请汇总分页加载测试结果');
    await page.getByRole('button', { name: '发送', exact: true }).click();

    const poll = await pollPromise;
    assert.equal(poll.ok, true);
    const runId = poll.job.runId;
    assert.equal(poll.job.session.messages.length, 48, 'Runner 仍应收到全部 48 条完整消息');

    await runnerPost('runner/event', {
      runId,
      type: 'delta',
      text: '分页加载与流式贴底均工作正常。',
    });
    await page.getByText('分页加载与流式贴底均工作正常。').waitFor({ state: 'visible' });

    const pinnedGeom = await page.evaluate(
      () =>
        new Promise((resolve) => {
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              const timeline = document.querySelector('.assistant-timeline');
              const composer = document.querySelector('.assistant-composer');
              const nav = document.querySelector('.desk-nav');
              resolve({
                scrollY: window.scrollY,
                msgCount: document.querySelectorAll('.assistant-msg').length,
                bottomGap: timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight,
                composerBottom: composer.getBoundingClientRect().bottom,
                navTop: nav.getBoundingClientRect().top,
              });
            });
          });
        }),
    );
    assert.equal(pinnedGeom.scrollY, 0);
    assert.equal(pinnedGeom.msgCount, 48);
    assert.ok(pinnedGeom.bottomGap <= 2, `发送新消息与流式输出应精准贴底，当前误差 ${pinnedGeom.bottomGap}px`);
    assert.ok(pinnedGeom.composerBottom <= pinnedGeom.navTop + 1);

    await runnerPost('runner/complete', {
      runId,
      kind: 'turn',
      status: 'done',
      content: '分页加载与流式贴底均工作正常。',
    });
    await page.locator('.assistant-stop-row').waitFor({ state: 'hidden' });

    assert.deepEqual(externalRequests, []);
    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
    await world.close();
  }
});

test('E2E-15: 行内 KaTeX 公式在桌面与手机视口下不产生横纵滚动条、不裁切且不触发页面横向溢出（文档 / 记忆 / Assistant）', async () => {
  const world = await startAiDeskWorld({ staticDir: DIST_DIR });

  const mathMarkdown = [
    '# 神经网络与门控激活公式',
    '',
    '线性加权项记作 $w_i x_i$，加上偏置后的累加形式为 $z = \\sum w_i x_i + b$，带上下标与分式时写作 $z = \\sum_{i=1}^{n} \\frac{w_i x_i}{\\sqrt{d_k}} + b$。',
    '',
    '现代大模型常用的门控前馈层写作 $\\text{SwiGLU}(x) = (\\text{Swish}(xW) \\otimes xV)W_2$，长行内公式可在运算符处自然换行而绝不生成滚动条。',
    '',
    '极端无运算符长行内片段：$\\text{VeryLongUnbreakableIdentifierToken}(x_1,x_2,x_3,x_4,x_5,x_6)$。',
    '',
    '$$',
    '\\text{SwiGLU}(x) = (\\text{Swish}(xW_1) \\otimes xV) W_2 + \\sum_{i=1}^{N} \\frac{\\alpha_i \\cdot \\exp(\\beta_i x_i)}{\\sum_{j=1}^{N} \\exp(\\beta_j x_j)} + \\int_{-\\infty}^{\\infty} e^{-t^2} dt',
    '$$',
    '',
    '$$',
    '\\begin{pmatrix} a_{11} & a_{12} & a_{13} \\\\ a_{21} & a_{22} & a_{23} \\\\ a_{31} & a_{32} & a_{33} \\end{pmatrix}',
    '$$',
  ].join('\n');

  world.vault.seed('notebook.md', { text: mathMarkdown });
  const seededMem = world.vault.seedMemory({
    id: 'mem_math_regression',
    title: 'KaTeX 公式回归记忆',
    category: 'notes',
    tags: ['math', 'katex'],
    summary: '验证记忆详情页的行内与块级公式渲染',
    content: mathMarkdown,
  });

  const nowIso = new Date().toISOString();
  world.vault.seed('assistant_session.json', {
    version: 1,
    updatedAt: nowIso,
    selectedRoute: 'opencode:deepseek/deepseek-flash',
    compactSummary: '',
    compactCursor: 0,
    cliSessions: {},
    messages: [
      {
        id: 'msg_math_u1',
        runId: 'run_math_1',
        role: 'user',
        content: '给出单行高公式',
        status: 'done',
        createdAt: nowIso,
      },
      {
        id: 'msg_math_a1',
        runId: 'run_math_1',
        role: 'assistant',
        content: '$z = \\sum_{i=1}^{n} \\frac{w_i x_i}{\\sqrt{d_k}} + b$ 与 $\\text{SwiGLU}(x) = (\\text{Swish}(xW) \\otimes xV)W_2$',
        status: 'done',
        createdAt: nowIso,
        completedAt: nowIso,
      },
      {
        id: 'msg_math_u2',
        runId: 'run_math_2',
        role: 'user',
        content: '给出完整公式说明',
        status: 'done',
        createdAt: nowIso,
      },
      {
        id: 'msg_math_a2',
        runId: 'run_math_2',
        role: 'assistant',
        content: mathMarkdown,
        status: 'done',
        createdAt: nowIso,
        completedAt: nowIso,
      },
    ],
  });

  async function createViewportContext({ width, height, isMobile }) {
    const context = await browser.newContext({
      viewport: { width, height },
      deviceScaleFactor: isMobile ? 2 : 1,
      isMobile,
      hasTouch: isMobile,
    });
    const url = new URL(world.bffOrigin);
    await context.addCookies([
      {
        name: 'vh_session',
        value: world.sessionToken,
        domain: url.hostname,
        path: '/',
        httpOnly: true,
        sameSite: 'Lax',
      },
    ]);
    const page = await context.newPage();
    const consoleErrors = [];
    const pageErrors = [];
    const externalRequests = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => pageErrors.push(String(err)));
    page.on('request', (req) => {
      const reqUrl = req.url();
      if ((reqUrl.startsWith('http://') || reqUrl.startsWith('https://')) && !reqUrl.startsWith(world.bffOrigin)) {
        externalRequests.push(reqUrl);
      }
    });
    return { context, page, consoleErrors, pageErrors, externalRequests };
  }

  async function assertMathLayout(page, { label, expectedWidth, expectWideBlockScroll }) {
    await page.locator('.markdown-body .md-math .katex').first().waitFor({ state: 'visible' });
    await page.locator('.markdown-body .md-math-block .katex').first().waitFor({ state: 'visible' });

    const metrics = await page.evaluate(() => {
      const inlineMaths = [...document.querySelectorAll('.markdown-body .md-math')].map((el) => {
        const cs = getComputedStyle(el);
        el.scrollTop = 10;
        el.scrollLeft = 10;
        return {
          math: el.getAttribute('data-math') || '',
          display: cs.display,
          overflowX: cs.overflowX,
          overflowY: cs.overflowY,
          scrollTopAfterAttempt: el.scrollTop,
          scrollLeftAfterAttempt: el.scrollLeft,
        };
      });

      const blockMaths = [...document.querySelectorAll('.markdown-body .md-math-block')].map((el) => {
        const cs = getComputedStyle(el);
        const katexEl = el.querySelector('.katex-display') || el.querySelector('.katex');
        const box = el.getBoundingClientRect();
        const katexBox = katexEl ? katexEl.getBoundingClientRect() : null;
        return {
          math: el.getAttribute('data-math') || '',
          overflowX: cs.overflowX,
          overflowY: cs.overflowY,
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
          clippedTop: katexBox ? katexBox.top < box.top - 1 : false,
          clippedBottom: katexBox ? katexBox.bottom > box.top + el.clientHeight + 1 : false,
        };
      });

      const cards = [...document.querySelectorAll('.markdown-card')].map((el) => {
        const cs = getComputedStyle(el);
        return {
          overflowX: cs.overflowX,
          overflowY: cs.overflowY,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
        };
      });

      const assistantWraps = [...document.querySelectorAll('.assistant-bubble__markdown')].map((el) => {
        const cs = getComputedStyle(el);
        return {
          overflowX: cs.overflowX,
          overflowY: cs.overflowY,
        };
      });

      return {
        docScrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        inlineMaths,
        blockMaths,
        cards,
        assistantWraps,
      };
    });

    assert.equal(metrics.innerWidth, expectedWidth, `${label}: 视口宽度不应被撑宽`);
    assert.ok(
      metrics.docScrollWidth <= metrics.innerWidth + 1,
      `${label}: 页面不应横向溢出（scrollWidth=${metrics.docScrollWidth}, innerWidth=${metrics.innerWidth}）`,
    );
    assert.ok(metrics.inlineMaths.length >= 4, `${label}: 应渲染多个行内公式，实际 ${metrics.inlineMaths.length}`);
    for (const item of metrics.inlineMaths) {
      assert.equal(item.display, 'inline', `${label}: 行内公式 "${item.math}" display 应为 inline`);
      assert.equal(item.overflowX, 'visible', `${label}: 行内公式 "${item.math}" overflowX 必须为 visible`);
      assert.equal(item.overflowY, 'visible', `${label}: 行内公式 "${item.math}" overflowY 必须为 visible`);
      assert.equal(item.scrollTopAfterAttempt, 0, `${label}: 行内公式 "${item.math}" 不应为纵向滚动容器`);
      assert.equal(item.scrollLeftAfterAttempt, 0, `${label}: 行内公式 "${item.math}" 不应为横向滚动容器`);
    }

    assert.ok(metrics.blockMaths.length >= 2, `${label}: 应渲染至少 2 个块级公式`);
    for (const blk of metrics.blockMaths) {
      assert.notEqual(blk.overflowY, 'auto', `${label}: 块级公式 overflowY 不得为 auto`);
      assert.notEqual(blk.overflowY, 'scroll', `${label}: 块级公式 overflowY 不得为 scroll`);
      assert.ok(
        blk.scrollHeight <= blk.clientHeight + 1,
        `${label}: 块级公式不应产生纵向溢出（scrollHeight=${blk.scrollHeight}, clientHeight=${blk.clientHeight}）`,
      );
      assert.equal(blk.clippedTop, false, `${label}: 块级公式上沿不应被裁切`);
      assert.equal(blk.clippedBottom, false, `${label}: 块级公式下沿不应被裁切`);
    }
    if (expectWideBlockScroll) {
      const hasScrollableWideBlock = metrics.blockMaths.some(
        (b) => b.overflowX === 'auto' && b.scrollWidth > b.clientWidth,
      );
      assert.equal(hasScrollableWideBlock, true, `${label}: 窄视口下宽块级公式应允许内部横向滚动`);
    }

    for (const card of metrics.cards) {
      assert.notEqual(card.overflowY, 'auto', `${label}: .markdown-card overflowY 不得为 auto`);
      assert.notEqual(card.overflowY, 'scroll', `${label}: .markdown-card overflowY 不得为 scroll`);
      assert.ok(
        card.scrollHeight <= card.clientHeight + 1,
        `${label}: .markdown-card 不应出现纵向溢出或裁切（scrollHeight=${card.scrollHeight}, clientHeight=${card.clientHeight}）`,
      );
    }

    for (const wrap of metrics.assistantWraps) {
      assert.equal(wrap.overflowX, 'visible', `${label}: .assistant-bubble__markdown overflowX 应为 visible`);
      assert.equal(wrap.overflowY, 'visible', `${label}: .assistant-bubble__markdown overflowY 应为 visible`);
    }
  }

  const viewports = [
    { name: 'desktop', width: 1280, height: 800, isMobile: false, expectWideBlockScroll: false },
    { name: 'mobile', width: 390, height: 844, isMobile: true, expectWideBlockScroll: true },
  ];

  try {
    for (const vp of viewports) {
      const { context, page, consoleErrors, pageErrors, externalRequests } = await createViewportContext(vp);
      try {
        await page.goto(`${world.bffOrigin}/ai-desk/item/notebook.md`, { waitUntil: 'networkidle' });
        await assertMathLayout(page, {
          label: `${vp.name}/doc`,
          expectedWidth: vp.width,
          expectWideBlockScroll: vp.expectWideBlockScroll,
        });

        await page.goto(`${world.bffOrigin}/ai-desk/memory/${seededMem.memory.id}`, { waitUntil: 'networkidle' });
        await assertMathLayout(page, {
          label: `${vp.name}/memory`,
          expectedWidth: vp.width,
          expectWideBlockScroll: vp.expectWideBlockScroll,
        });

        await page.goto(`${world.bffOrigin}/ai-desk/assistant`, { waitUntil: 'networkidle' });
        await assertMathLayout(page, {
          label: `${vp.name}/assistant`,
          expectedWidth: vp.width,
          expectWideBlockScroll: vp.expectWideBlockScroll,
        });

        assert.deepEqual(externalRequests, []);
        assert.deepEqual(consoleErrors, []);
        assert.deepEqual(pageErrors, []);
      } finally {
        await context.close();
      }
    }
  } finally {
    await world.close();
  }
});

test('E2E-16: 计划任务表格视图（/ai-desk/schedules 直达与顶栏切换）、新建/暂停/恢复/立即执行、对话流定时徽标与删除', async () => {
  const world = await startAiDeskWorld({
    staticDir: DIST_DIR,
    seedDefault: true,
  });

  let context;
  try {
    const mobile = await createMobileContext(world);
    context = mobile.context;
    const { page, consoleErrors, pageErrors, externalRequests } = mobile;
    // 1. 从 /ai-desk/assistant 顶栏进入「计划任务 (0)」并同步 URL 为 /ai-desk/schedules
    await page.goto(`${world.bffOrigin}/ai-desk/assistant`, { waitUntil: 'networkidle' });
    await settings(page);
    const schedBtn = page.getByTestId('assistant-schedules-btn');
    await schedBtn.waitFor({ state: 'visible' });
    assert.match((await schedBtn.textContent()) || '', /计划任务\s*\(0\)/);

    await schedBtn.click();
    await page.waitForURL((u) => u.pathname === '/ai-desk/schedules');
    await page.getByTestId('schedules-view').waitFor({ state: 'visible' });

    // 2. 点击「+ 新建计划任务」，创建一条 Cron 任务
    await page.getByTestId('schedules-create-btn').click();
    await page.locator('#schedule-title-input').fill('每日晨会提醒');
    await page.locator('#schedule-trigger-type').selectOption('cron');
    await page.locator('#schedule-cron-input').fill('0 9 * * *');
    await page.locator('#schedule-prompt-input').fill('请总结今日待办与会议重点');
    await page.getByTestId('schedule-form-submit').click();

    const row = page.locator('.schedules-row', { hasText: '每日晨会提醒' });
    await row.waitFor({ state: 'visible' });
    assert.match((await row.textContent()) || '', /待触发/);
    assert.match((await row.textContent()) || '', /Cron \(0 9 \* \* \*\)/);
    assert.match((await row.textContent()) || '', /用户/);

    // 3. 暂停 -> 恢复
    await row.getByRole('button', { name: '暂停' }).click();
    await row.locator('.schedule-status-badge--paused').waitFor({ state: 'visible' });
    await row.getByRole('button', { name: '恢复' }).click();
    await row.locator('.schedule-status-badge--active').waitFor({ state: 'visible' });

    // 4. 点击「立即执行」-> 返回对话，验证消息流中显示 ⏰ 计划任务：每日晨会提醒 徽标
    await row.getByRole('button', { name: '立即执行' }).click();
    await page.waitForFunction(
      () => document.querySelector('.schedules-row')?.textContent?.includes('1 次') ?? false,
    );

    await page.getByTestId('schedules-back-btn').click();
    await page.waitForURL((u) => u.pathname === '/ai-desk/assistant');
    await page.getByTestId('schedule-msg-badge').first().waitFor({ state: 'visible' });
    assert.equal(await page.getByTestId('schedule-msg-badge').first().locator('use[href="#vh-calendar"]').count(), 1);
    assert.match((await page.getByTestId('schedule-msg-badge').first().textContent()) || '', /计划任务：每日晨会提醒/);
    await settings(page);
    assert.match((await page.getByTestId('assistant-schedules-btn').textContent()) || '', /计划任务\s*\(1\)/);

    // 5. 直接刷新 /ai-desk/schedules 直达计划任务页，创建跨时区 once 任务并暂停验证不偏移，随后清理
    await page.goto(`${world.bffOrigin}/ai-desk/schedules`, { waitUntil: 'networkidle' });
    await page.getByTestId('schedules-view').waitFor({ state: 'visible' });

    await page.getByTestId('schedules-create-btn').click();
    await page.locator('#schedule-title-input').fill('纽约一次性提醒');
    await page.locator('#schedule-trigger-type').selectOption('once');
    await page.locator('#schedule-tz-input').fill('America/New_York');
    await page.locator('#schedule-at-input').fill('2026-12-27T09:30');
    await page.locator('#schedule-prompt-input').fill('提醒检查美东日程');
    await page.getByTestId('schedule-form-submit').click();

    const onceRow = page.locator('.schedules-row', { hasText: '纽约一次性提醒' });
    await onceRow.waitFor({ state: 'visible' });
    assert.match((await onceRow.textContent()) || '', /2026-12-27 09:30/);
    await onceRow.getByRole('button', { name: '暂停' }).click();
    await onceRow.locator('.schedule-status-badge--paused').waitFor({ state: 'visible' });
    assert.match(
      (await onceRow.textContent()) || '',
      /2026-12-27 09:30/,
      '非激活状态 once 任务仍应按任务 tz 准确展示时间而非浏览器本地时区',
    );

    // 从直达的 /ai-desk/schedules 返回对话流后，滚动与输入框仍正常工作
    await page.getByTestId('schedules-back-btn').click();
    await page.waitForURL((u) => u.pathname === '/ai-desk/assistant');
    await page.locator('#assistant-message-input').waitFor({ state: 'visible' });

    // 返回计划任务页删除两条任务
    await settings(page);
    await page.getByTestId('assistant-schedules-btn').click();
    await page.waitForURL((u) => u.pathname === '/ai-desk/schedules');
    for (const title of ['每日晨会提醒', '纽约一次性提醒']) {
      const targetRow = page.locator('.schedules-row', { hasText: title });
      await targetRow.waitFor({ state: 'visible' });
      await targetRow.getByRole('button', { name: '删除' }).click();
      await page.getByTestId('schedule-delete-confirm').click();
    }
    await page.locator('.schedules-empty').waitFor({ state: 'visible' });

    assert.deepEqual(externalRequests, []);
    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await context?.close();
    await world.close();
  }
});

test('E2E-17: 文件页点击上传与分组筛选 + Assistant 聊天上传（按钮/粘贴/拖拽）强制归入 temp 组、纯附件发送、气泡缩略图与取消回收', async () => {
  const world = await startAiDeskWorld({ staticDir: DIST_DIR });
  const { context, page, consoleErrors, pageErrors, externalRequests } = await createMobileContext(world, {
    authenticated: true,
  });
  const PNG_1X1 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );

  async function runnerPost(ep, payload) {
    const res = await fetch(`${world.bffOrigin}/api/ai-desk/assistant/${ep}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${world.mcpKey}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return res.json();
  }

  async function composerGeometry() {
    return page.evaluate(() => {
      const composer = document.querySelector('.assistant-composer')?.getBoundingClientRect();
      const nav = document.querySelector('nav.desk-nav')?.getBoundingClientRect();
      return {
        scrollY: window.scrollY,
        innerHeight: window.innerHeight,
        docScrollHeight: document.documentElement.scrollHeight,
        composerBottom: composer ? composer.bottom : null,
        composerTop: composer ? composer.top : null,
        navTop: nav ? nav.top : null,
      };
    });
  }

  try {
    await page.goto(`${world.bffOrigin}/ai-desk/`, { waitUntil: 'networkidle' });

    // ---- 入口一：「文件」页切至平铺视图点击上传（指定分组 docs），跨 4 MiB 多块文件校验浏览器端流式 SHA-256 ----
    await page.getByRole('tab', { name: /云盘/ }).click();
    await page.getByTestId('files-view-mode-flat').click();
    await page.locator('#files-upload-btn').waitFor({ state: 'visible' });
    await page.locator('#files-upload-group-input').fill('docs');
    const bigBuf = randomBytes(4 * 1024 * 1024 + 1234);
    await page.locator('#files-upload-input').setInputFiles([
      { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('你好，云盘上传') },
      { name: 'big.bin', mimeType: 'application/octet-stream', buffer: bigBuf },
    ]);
    const queue = page.getByTestId('files-upload-queue');
    await queue.locator('[data-upload-status="done"]').nth(1).waitFor({ state: 'visible', timeout: 20_000 });
    assert.equal(await queue.locator('[data-upload-status="error"]').count(), 0);

    await page.locator('.file-card', { hasText: 'notes.txt' }).waitFor({ state: 'visible' });
    await page.locator('.file-card', { hasText: 'big.bin' }).waitFor({ state: 'visible' });
    assert.match(await page.locator('.quota-card__meta').innerText(), /2 个文件/);

    const manifestAfterFiles = world.vault.readDecrypted('files.json');
    const bigEntry = manifestAfterFiles.files.find((f) => f.fileName === 'big.bin');
    assert.equal(bigEntry.group, 'docs');
    assert.equal(bigEntry.size, bigBuf.length);
    assert.equal(bigEntry.sha256, createHash('sha256').update(bigBuf).digest('hex'), '浏览器增量 SHA-256 必须与 Node 一致');
    assert.equal(world.vault.blobs.get(bigEntry.blobId).chunkCount, 2);
    assert.equal(world.vault.blobUploads.size, 0);

    // 分组芯片筛选：docs 芯片带计数；点击后仅显示该组；「全部」恢复
    const docsChip = page.locator('[data-group-chip="docs"]');
    await docsChip.waitFor({ state: 'visible' });
    assert.match(await docsChip.innerText(), /docs\s*2/);
    assert.equal(await page.locator('[data-group-chip="temp"]').count(), 0);
    await docsChip.click();
    assert.equal(await docsChip.getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('.file-card').count(), 2);
    await page.locator('[data-group-chip="all"]').click();
    assert.equal(await page.locator('.file-card').count(), 2);

    // ---- 入口二：Assistant 聊天上传 ----
    const assistantNavBtn = page.locator('nav.desk-nav button', { hasText: '助手' });
    await assistantNavBtn.click();
    await page.waitForURL((u) => u.pathname === '/ai-desk/assistant');
    await page.locator('#assistant-attach-btn').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#assistant-attach-btn').getAttribute('aria-label'), '上传图片或文件');
    const sendBtn = page.locator('.assistant-send-btn');
    assert.equal(await sendBtn.isDisabled(), true, '无文字无附件时发送按钮禁用');

    // 取消：拦截分块请求使其挂起，点「取消」后浏览器 abort 并 DELETE 回收服务端 .part
    const heldRoutes = [];
    await page.route('**/api/ai-desk/files/uploads/*/chunk/*', (route) => {
      heldRoutes.push(route);
    });
    await page.locator('#assistant-file-input').setInputFiles({
      name: 'cancel-me.png',
      mimeType: 'image/png',
      buffer: PNG_1X1,
    });
    const draftBar = page.getByTestId('assistant-draft-attachments');
    await draftBar.locator('[data-upload-status="uploading"]').waitFor({ state: 'visible' });
    assert.equal(await sendBtn.isDisabled(), true, '上传中禁止发送');
    await page.waitForFunction(() => true);
    for (let i = 0; i < 50 && heldRoutes.length === 0; i++) await page.waitForTimeout(50);
    assert.equal(world.vault.blobUploads.size, 1, '取消前服务端存在 1 个进行中的上传');
    await draftBar.getByRole('button', { name: '取消' }).click();
    await page.locator('[data-testid="assistant-draft-attachments"]').waitFor({ state: 'detached' });
    for (let i = 0; i < 50 && world.vault.blobUploads.size > 0; i++) await page.waitForTimeout(50);
    assert.equal(world.vault.blobUploads.size, 0, '取消后服务端 .part 必须被回收');
    await page.unroute('**/api/ai-desk/files/uploads/*/chunk/*');

    // 方式 1：按钮选择 PNG（强制 temp 组）
    await page.locator('#assistant-file-input').setInputFiles({
      name: 'shot.png',
      mimeType: 'image/png',
      buffer: PNG_1X1,
    });
    await draftBar.locator('[data-upload-status="done"]').first().waitFor({ state: 'visible', timeout: 15_000 });
    assert.equal(await sendBtn.isEnabled(), true, '只有附件、没有文字时也可发送');
    assert.match(await draftBar.innerText(), /temp/);

    // 方式 2：粘贴截图（无文件名 -> paste-YYYYMMDD-HHmmss.png）
    await page.locator('#assistant-message-input').evaluate((el, bytes) => {
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array(bytes)], '', { type: 'image/png' }));
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }, [...PNG_1X1]);
    await page.locator('.assistant-draft-chip__name', { hasText: /^paste-\d{8}-\d{6}\.png$/ }).waitFor({ state: 'visible' });

    // 方式 3：拖拽文件到聊天区域
    await page.locator('.assistant-shell').evaluate((el) => {
      const dt = new DataTransfer();
      dt.items.add(new File([new TextEncoder().encode('拖拽上传的文本')], 'drop.txt', { type: 'text/plain' }));
      for (const type of ['dragenter', 'dragover', 'drop']) {
        el.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
      }
    });
    await page.locator('.assistant-draft-chip__name', { hasText: 'drop.txt' }).waitFor({ state: 'visible' });
    await page.waitForFunction(
      () => document.querySelectorAll('.assistant-draft-chip[data-upload-status="done"]').length === 3,
      undefined,
      { timeout: 15_000 },
    );

    // 生产 CSP 为 img-src 'self'：待发缩略图必须是同源内容接口，绝不能出现 blob:/data: 图片
    const thumbSrcs = await page.$$eval('.assistant-draft-chip__thumb', (els) => els.map((el) => el.getAttribute('src')));
    assert.equal(thumbSrcs.length, 2, '两张 PNG 上传完成后渲染同源缩略图，txt 保持类型徽标');
    for (const src of thumbSrcs) {
      assert.match(src, /^\/api\/ai-desk\/files\/file_[a-f0-9]{16}\/content\?disposition=inline$/);
    }
    assert.equal(await page.locator('img[src^="blob:"], img[src^="data:"]').count(), 0);

    // 带待发附件栏时：整页不滚动、输入栏不越界、不被底部导航遮挡
    const geo = await composerGeometry();
    assert.equal(geo.scrollY, 0);
    assert.ok(geo.docScrollHeight <= geo.innerHeight + 1, `文档高度 ${geo.docScrollHeight} 不应超出视口 ${geo.innerHeight}`);
    assert.ok(geo.composerBottom <= geo.innerHeight + 1, '输入栏不得越出视口底部');
    assert.ok(geo.composerBottom <= geo.navTop + 1, '输入栏不得压在底部导航之下');
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth),
      false,
    );

    // 三个文件都已落在 temp 组，Vault 内只有密文
    const tempFiles = world.vault.readDecrypted('files.json').files.filter((f) => f.group === 'temp');
    assert.deepEqual(tempFiles.map((f) => f.fileName).sort(), ['drop.txt', 'shot.png', tempFiles.find((f) => f.fileName.startsWith('paste-')).fileName].sort());
    assert.equal(tempFiles.length, 3);

    // 不输入文字，直接发送
    await sendBtn.click();
    const userBubble = page.locator('.assistant-msg--user').last();
    await userBubble.locator('img').first().waitFor({ state: 'visible' });
    await page.waitForFunction(() => {
      const imgs = [...document.querySelectorAll('.assistant-msg--user .assistant-attachment--image img')];
      return imgs.length === 2 && imgs.every((i) => i.complete && i.naturalWidth === 1);
    }, undefined, { timeout: 10_000 });
    assert.equal(await userBubble.locator('.assistant-user-text').count(), 0, '纯附件消息不渲染空文本块');
    assert.equal(await userBubble.locator('[data-testid="assistant-attachment-file"]').count(), 1);
    assert.match(await userBubble.locator('[data-testid="assistant-attachment-file"]').innerText(), /drop\.txt/);
    const dlHref = await userBubble.locator('[data-testid="assistant-attachment-file"] a').getAttribute('href');
    assert.match(dlHref, /^\/api\/ai-desk\/files\/file_[a-f0-9]+\/content\?disposition=attachment$/);
    assert.equal(await page.getByTestId('assistant-draft-attachments').count(), 0, '发送后待发附件栏清空');

    // 模拟 Runner 领单：收到 group=temp 的 attachments，content 为空
    const claim = await runnerPost('runner/poll', { timeoutMs: 0 });
    assert.equal(claim.job.userMessage.content, '');
    assert.equal(claim.job.userMessage.attachments.length, 3);
    for (const att of claim.job.userMessage.attachments) {
      assert.equal(att.group, 'temp');
      assert.match(att.fileId, /^file_[a-f0-9]{16}$/);
    }
    await runnerPost('runner/complete', { runId: claim.job.runId, kind: 'turn', status: 'done', content: '已收到 3 个附件' });
    await page.locator('.assistant-msg--assistant .assistant-bubble__markdown', { hasText: '已收到 3 个附件' }).waitFor({ state: 'visible' });

    // 点击缩略图跳转到文件详情页预览
    await userBubble.locator('.assistant-attachment--image').first().click();
    await page.waitForURL((u) => /^\/ai-desk\/file\/file_[a-f0-9]+$/.test(u.pathname));
    await page.locator('img').first().waitFor({ state: 'attached' });

    // 切回「文件」页：temp 文件夹组立即可见（含 3 个聊天上传文件），筛选后只剩这 3 个
    await page.getByRole('button', { name: '返回文件列表' }).click();
    await page.getByRole('tab', { name: /云盘/ }).click();
    const tempChip = page.locator('[data-group-chip="temp"]');
    await tempChip.waitFor({ state: 'visible' });
    assert.match(await tempChip.innerText(), /temp\s*3/);
    await tempChip.click();
    assert.equal(await page.locator('.file-card').count(), 3);
    await page.locator('.file-card', { hasText: 'shot.png' }).waitFor({ state: 'visible' });
    await page.locator('.file-card', { hasText: 'drop.txt' }).waitFor({ state: 'visible' });
    assert.equal(await page.locator('.file-card', { hasText: 'notes.txt' }).count(), 0);
    await page.locator('[data-group-chip="all"]').click();
    assert.equal(await page.locator('.file-card').count(), 5);

    // 刷新后消息历史仍带附件缩略图（/state 透传）
    await page.goto(`${world.bffOrigin}/ai-desk/assistant`, { waitUntil: 'networkidle' });
    await page.locator('.assistant-msg--user .assistant-attachment--image img').first().waitFor({ state: 'visible' });
    assert.equal(await page.locator('.assistant-msg--user .assistant-attachment--image').count(), 2);

    assert.deepEqual(externalRequests, []);
    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await context?.close();
    await world.close();
  }
});

test('E2E-18: File Hub v2 前端面板：后端/缓存/保护/保密徽标、防改保护禁用删除与替换、多选云盘转移弹窗（Google Drive 禁用）与保密文件顶栏审批放行', async () => {
  const world = await startAiDeskWorld({ staticDir: DIST_DIR });
  const secFile = world.vault.seedFile({
    id: 'file_e2e_v2_01',
    title: '成绩单扫描件',
    fileName: 'transcript.pdf',
    mimeType: 'application/pdf',
    content: Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n'),
    group: '証明書',
    protected: true,
    access: 'secret',
  });
  const necoFile = world.vault.seedFile({
    id: 'file_e2e_v2_02',
    backend: 'neco-linux',
    title: '实验数据备份',
    fileName: 'backup.zip',
    mimeType: 'application/zip',
    content: Buffer.from('PK\x05\x06neco-local-data'),
    group: '归档',
  });

  // 触发外部 MCP 密钥访问保密文件，生成 pending 审批卡
  const blockedRes = await fetch(`${world.bffOrigin}/api/ai-desk/mcp-blobs/files/${secFile.id}`, {
    headers: { authorization: `Bearer ${world.mcpKey}` },
  });
  assert.equal(blockedRes.status, 403);

  const { context, page, consoleErrors, pageErrors, externalRequests } = await createMobileContext(world, {
    authenticated: true,
  });
  try {
    await page.goto(`${world.bffOrigin}/ai-desk/`, { waitUntil: 'networkidle' });

    // 1. 顶栏 SecretAccessBar 自动展示保密云盘文件审批卡，并支持一键批准 5 分钟只读
    const bar = page.getByTestId('secret-access-bar');
    await bar.waitFor({ state: 'visible' });
    assert.match(await bar.innerText(), /成绩单扫描件/);
    await bar.getByRole('button', { name: '批准读取（5 分钟）' }).click();
    await bar.getByTestId('secret-access-countdown').waitFor({ state: 'visible' });

    // 批准后外部 MCP 密钥立即放行读取
    const allowedRes = await fetch(`${world.bffOrigin}/api/ai-desk/mcp-blobs/files/${secFile.id}`, {
      headers: { authorization: `Bearer ${world.mcpKey}` },
    });
    assert.equal(allowedRes.status, 200);

    // 2. 切到「文件」页（平铺视图）：核验 neco-linux 状态指示点、后端徽标、本地源、🔒已保护与保密徽标
    await page.getByRole('tab', { name: /云盘/ }).click();
    await page.getByTestId('files-view-mode-flat').click();
    await page.getByTestId('neco-drive-status').waitFor({ state: 'visible' });
    assert.match(await page.getByTestId('neco-drive-status').innerText(), /neco-linux 离线/);

    const secCard = page.locator('.file-card', { hasText: '成绩单扫描件' });
    await secCard.waitFor({ state: 'visible' });
    assert.match(await secCard.innerText(), /VisuHive/);
    assert.match(await secCard.innerText(), /已保护/);
    assert.equal(await secCard.locator('use[href="#vh-lockIcon"]').count(), 1);
    assert.match(await secCard.innerText(), /保密/);

    const necoCard = page.locator('.file-card', { hasText: '实验数据备份' });
    await necoCard.waitFor({ state: 'visible' });
    assert.match(await necoCard.innerText(), /neco-linux/);
    assert.match(await necoCard.innerText(), /本地源/);

    // 3. 多选批量云盘转移弹窗：确认 Google Drive 选项存在且禁用
    await page.getByTestId('files-batch-transfer-toggle').click();
    await page.getByTestId('files-batch-bar').waitFor({ state: 'visible' });
    await secCard.click();
    await page.getByTestId('files-batch-transfer-submit').click();
    const gdriveRadio = page.locator('input[name="transfer-backend"][value="google-drive"]');
    await gdriveRadio.waitFor({ state: 'visible' });
    assert.equal(await gdriveRadio.isDisabled(), true);
    await page.getByRole('button', { name: '取消' }).click();
    await page.getByTestId('files-batch-transfer-toggle').click();

    // 4. 点进受保护文件详情页：删除与替换新版本均禁用并提示，解除防改保护后恢复可用
    await secCard.click();
    await page.waitForURL((u) => u.pathname === `/ai-desk/file/${secFile.id}`);
    await page.getByTestId('file-protected-hint').waitFor({ state: 'visible' });
    await page.locator('.reader-actions .more').click();
    assert.equal(await page.getByRole('button', { name: '删除' }).isDisabled(), true);
    assert.equal(await page.getByTestId('file-replace-btn').isDisabled(), true);

    await page.keyboard.press("Escape");
    await page.getByTestId('file-protected-toggle').click();
    await page.waitForFunction(() => {
      const btn = document.querySelector('[data-testid="file-replace-btn"]');
      return Boolean(btn && !btn.hasAttribute('disabled'));
    });
    await page.locator('.reader-actions .more').click();
    assert.equal(await page.getByRole('button', { name: '删除' }).isDisabled(), false);

    // 验证点击 necoFile 不会报错
    await page.goto(`${world.bffOrigin}/ai-desk/file/${necoFile.id}`, { waitUntil: 'networkidle' });
    await page.getByTestId('file-controls-bar').waitFor({ state: 'visible' });

    assert.deepEqual(externalRequests, []);
    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
    await world.close();
  }
});

test('E2E-19: 文件页默认目录树层级卡片、面包屑与详情返回保持、当前目录联动上传、跨目录搜索跳转与文件夹多选批量转移', async () => {
  const world = await startAiDeskWorld({ staticDir: DIST_DIR });
  world.vault.seedFile({
    id: 'file_tree_01',
    title: '高中作品/作品/2014-10-01 155735.jpg',
    fileName: '2014-10-01 155735.jpg',
    mimeType: 'image/png',
    content: TINY_PNG,
    group: '作品帰档',
    protected: true,
  });
  world.vault.seedFile({
    id: 'file_tree_02',
    title: '高中作品/作品/2014-10-02 180000.jpg',
    fileName: '2014-10-02 180000.jpg',
    mimeType: 'image/png',
    content: Buffer.concat([TINY_PNG, Buffer.from('extra-bytes')]),
    group: '作品帰档',
  });
  world.vault.seedFile({
    id: 'file_tree_03',
    title: '猿辅导作品/宣传图.png',
    fileName: '宣传图.png',
    mimeType: 'image/png',
    content: TINY_PNG,
    group: '作品帰档',
    access: 'secret',
  });
  world.vault.seedFile({
    id: 'file_tree_04',
    title: '角色表演课.pptx',
    fileName: '角色表演课.pptx',
    mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    content: Buffer.from('PK\x03\x04pptx-tree'),
    group: '作品帰档',
    backend: 'neco-linux',
  });
  world.vault.seedFile({
    id: 'file_tree_root',
    title: '顶层备忘.txt',
    fileName: 'memo.txt',
    mimeType: 'text/plain',
    content: Buffer.from('root-memo'),
  });

  const { context, page, consoleErrors, pageErrors, externalRequests } = await createMobileContext(world, {
    authenticated: true,
  });
  try {
    await page.goto(`${world.bffOrigin}/ai-desk/`, { waitUntil: 'networkidle' });
    await page.getByRole('tab', { name: /云盘/ }).click();

    // 1. 默认处于「目录」视图：展示一级文件夹卡片与未分组直属文件卡片，不展示平铺芯片栏
    const treeModeBtn = page.getByTestId('files-view-mode-tree');
    await treeModeBtn.waitFor({ state: 'visible' });
    assert.equal(await treeModeBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(await page.getByTestId('file-group-chips').count(), 0);
    assert.equal(await page.getByTestId('files-up-btn').count(), 0);

    const archiveFolder = page.locator('[data-testid="file-folder-card"][data-folder-path="作品帰档"]');
    await archiveFolder.waitFor({ state: 'visible' });
    const archiveText = await archiveFolder.innerText();
    assert.match(archiveText, /4 个文件/);
    assert.match(archiveText, /2 个子目录/);
    assert.match(archiveText, /含受保护/);
    assert.equal(await archiveFolder.locator('use[href="#vh-lockIcon"]').count(), 1);
    assert.match(archiveText, /含保密/);

    // 根目录直属文件可见，深层文件不直接平铺在根目录
    await page.locator('.file-card', { hasText: '顶层备忘.txt' }).waitFor({ state: 'visible' });
    assert.equal(await page.locator('.file-card').count(), 1);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth),
      false,
      '手机视口目录卡片不得产生横向滚动溢出',
    );

    // 2. 逐级进入 作品帰档 -> 高中作品 -> 作品，并校验面包屑与干净文件名
    await archiveFolder.click();
    await page.getByTestId('files-up-btn').waitFor({ state: 'visible' });
    const breadcrumbs = page.getByTestId('files-breadcrumbs');
    assert.match(await breadcrumbs.innerText(), /全部文件[\s\S]*作品帰档/);
    await page.locator('[data-testid="file-folder-card"][data-folder-path="作品帰档/高中作品"]').waitFor({ state: 'visible' });
    await page.locator('[data-testid="file-folder-card"][data-folder-path="作品帰档/猿辅导作品"]').waitFor({ state: 'visible' });
    await page.locator('.file-card', { hasText: '角色表演课.pptx' }).waitFor({ state: 'visible' });

    await page.locator('[data-testid="file-folder-card"][data-folder-path="作品帰档/高中作品"]').click();
    await page.locator('[data-testid="file-folder-card"][data-folder-path="作品帰档/高中作品/作品"]').click();
    assert.equal(
      await breadcrumbs.locator('[data-breadcrumb-depth="3"]').getAttribute('aria-current'),
      'location',
    );
    assert.equal(await breadcrumbs.locator('[data-breadcrumb-depth="3"]').innerText(), '作品');

    const leafCard = page.locator('.file-card', { hasText: '2014-10-01 155735.jpg' });
    await leafCard.waitFor({ state: 'visible' });
    assert.equal(await leafCard.locator('.item-card__title').innerText(), '2014-10-01 155735.jpg');
    assert.equal(await page.locator('.file-card').count(), 2);

    // 3. 点进 FileView 预览后返回，必须仍停留在「作品帰档 / 高中作品 / 作品」
    await leafCard.click();
    await page.waitForURL((u) => u.pathname === '/ai-desk/file/file_tree_01');
    await page.getByTestId('file-detail-folder-path').waitFor({ state: 'visible' });
    assert.match(await page.getByTestId('file-detail-folder-path').innerText(), /作品帰档 \/ 高中作品 \/ 作品/);
    assert.equal(await page.locator('.reader-title').innerText(), '2014-10-01 155735.jpg');

    await page.getByRole('button', { name: '返回文件列表' }).click();
    await page.locator('.file-card', { hasText: '2014-10-01 155735.jpg' }).waitFor({ state: 'visible' });
    assert.equal(await breadcrumbs.locator('[data-breadcrumb-depth="3"]').innerText(), '作品');
    assert.equal(
      await breadcrumbs.locator('[data-breadcrumb-depth="3"]').getAttribute('aria-current'),
      'location',
    );

    // 4. 点「← 上一级」回到「作品帰档 / 高中作品」，测试当前目录直传与新建子目录上传
    await page.getByTestId('files-up-btn').click();
    assert.equal(await breadcrumbs.locator('[data-breadcrumb-depth="2"]').innerText(), '高中作品');
    assert.equal(await breadcrumbs.locator('[data-breadcrumb-depth="3"]').count(), 0);

    // (a) 直接在当前层级上传（不填额外子目录）
    await page.locator('#files-upload-input').setInputFiles({
      name: 'direct-in-hs.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('direct in high school'),
    });
    const queue = page.getByTestId('files-upload-queue');
    await queue.locator('[data-upload-status="done"]').first().waitFor({ state: 'visible', timeout: 15_000 });
    await page.locator('.file-card', { hasText: 'direct-in-hs.txt' }).waitFor({ state: 'visible' });
    const afterDirect = world.vault.readDecrypted('files.json').files.find((f) => f.fileName === 'direct-in-hs.txt');
    assert.equal(afterDirect.group, '作品帰档');
    assert.equal(afterDirect.title, '高中作品/direct-in-hs.txt');

    // (b) 填写子目录「作品」上传
    await page.locator('#files-upload-group-input').fill('作品');
    await page.locator('#files-upload-input').setInputFiles({
      name: 'in-sub-work.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('nested in work'),
    });
    await queue.locator('[data-upload-status="done"]').first().waitFor({ state: 'visible', timeout: 15_000 });
    const afterSub = world.vault.readDecrypted('files.json').files.find((f) => f.fileName === 'in-sub-work.txt');
    assert.equal(afterSub.group, '作品帰档');
    assert.equal(afterSub.title, '高中作品/作品/in-sub-work.txt');
    assert.match(
      await page.locator('[data-testid="file-folder-card"][data-folder-path="作品帰档/高中作品/作品"]').innerText(),
      /3 个文件/,
    );

    // 5. 子目录内搜索未命中时一键「在全部文件中搜索」，并点击路径芯片直接跳进目标目录
    const searchInput = page.getByRole('searchbox', { name: '搜索文件' });
    await searchInput.fill('宣传图');
    const searchAllBtn = page.getByTestId('files-search-all-btn');
    await searchAllBtn.waitFor({ state: 'visible' });
    assert.match(await searchAllBtn.innerText(), /在全部文件中搜索（共 1 项）/);
    await searchAllBtn.click();
    const pathChip = page.getByTestId('file-search-path-chip').first();
    await pathChip.waitFor({ state: 'visible' });
    assert.match(await pathChip.innerText(), /作品帰档 \/ 猿辅导作品/);
    await pathChip.click();
    assert.equal(await searchInput.inputValue(), '');
    assert.equal(await breadcrumbs.locator('[data-breadcrumb-depth="2"]').innerText(), '猿辅导作品');

    // 点击面包屑首项「全部文件」回到根目录
    await breadcrumbs.locator('[data-breadcrumb-depth="0"]').click();
    assert.equal(await page.getByTestId('files-up-btn').count(), 0);

    // 6. 开启「云盘转移」多选模式：一键勾选文件夹卡片选中全部 6 个后代文件，并验证半选（indeterminate）状态与批量转移弹窗
    await page.getByTestId('files-batch-transfer-toggle').click();
    await page.getByTestId('files-batch-bar').waitFor({ state: 'visible' });
    const archiveCheck = page.locator('[data-folder-wrap="作品帰档"] [data-testid="folder-select-checkbox"]');
    await archiveCheck.click();
    assert.match(await page.getByTestId('files-batch-bar').innerText(), /已选 6 项/);
    assert.match(await page.getByTestId('files-batch-transfer-submit').innerText(), /转移所选（6）/);

    // 多选过程中点击文件夹右侧「进入 ›」下钻取消 1 项，退回根目录验证半选 indeterminate=true
    await page.locator('[data-folder-wrap="作品帰档"] [data-testid="folder-enter-in-select"]').click();
    await page.locator('.file-card', { hasText: '角色表演课.pptx' }).click();
    assert.match(await page.getByTestId('files-batch-bar').innerText(), /已选 5 项/);
    await page.getByTestId('files-up-btn').click();
    const checkState = await archiveCheck.evaluate((el) => ({
      checked: el.checked,
      indeterminate: el.indeterminate,
    }));
    assert.deepEqual(checkState, { checked: false, indeterminate: true });

    // 再点一次复选框重新全选 6 项并打开批量转移弹窗确认数量精确匹配
    await archiveCheck.click();
    assert.match(await page.getByTestId('files-batch-transfer-submit').innerText(), /转移所选（6）/);
    await page.getByTestId('files-batch-transfer-submit').click();
    await page.locator('.modal-card', { hasText: '6 个文件' }).waitFor({ state: 'visible' });
    await page.getByRole('button', { name: '取消' }).click();

    assert.deepEqual(externalRequests, []);
    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
    await world.close();
  }
});

test('E2E: Assistant 详细模式（390×844）默认隐藏、开关持久化、toolCalls/fileSummaries/handoff 展示与 XSS 转义', async () => {
  const world = await startAiDeskWorld({ staticDir: DIST_DIR });
  const xssPayload = '<img src=x onerror="window.__detailXss=1"> javascript:alert(1)';
  world.vault.seed('assistant_session_cloud-main.json', {
    agentId: 'cloud-main',
    version: 1,
    updatedAt: '2026-12-28T12:00:00Z',
    selectedRoute: 'opencode-gemini-flash',
    compactSummary: '',
    compactCursor: 0,
    interactEpoch: 1,
    compactSnapshotMsgId: null,
    lastSeenBoardVersion: 0,
    lastDreamedMessageId: null,
    cliSessions: {},
    messages: [
      {
        id: 'msg_u1',
        runId: 'run_1',
        role: 'user',
        content: '帮我读一下周报并查下进度',
        route: 'opencode-gemini-flash',
        createdAt: '2026-12-28T11:59:00Z',
      },
      {
        id: 'msg_a1',
        runId: 'run_1',
        role: 'assistant',
        content: '已完成检查。',
        route: 'opencode-gemini-flash',
        routeLabel: 'OpenCode · Gemini Flash',
        status: 'done',
        statusDetail: '',
        error: null,
        usage: null,
        createdAt: '2026-12-28T11:59:05Z',
        completedAt: '2026-12-28T11:59:10Z',
        triggerSource: 'handoff',
        handoffFromBgId: 'bg_worker_42',
        toolCalls: [
          { id: 't1', name: 'read_file', status: 'ok', durationMs: 125, summary: `notes.md ${xssPayload}` },
          { id: 't2', name: 'bash', status: 'error', durationMs: 1800, summary: 'exit code 1' },
        ],
        fileSummaries: [
          { fileId: 'file_report1', summary: `周报要点 ${xssPayload}` },
        ],
      },
    ],
  });

  const { context, page, consoleErrors, pageErrors, externalRequests } = await createMobileContext(world);
  try {
    await page.goto(`${world.bffOrigin}/ai-desk/assistant`, { waitUntil: 'networkidle' });
    await page.locator('.assistant-bubble__markdown', { hasText: '已完成检查。' }).waitFor({ state: 'visible' });

    // 1. 默认关闭详细模式：不显示工具调用与 fileSummaries
    await settings(page);
    const toggle = page.getByTestId('assistant-detail-mode-toggle');
    await toggle.waitFor({ state: 'visible' });
    assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
    assert.equal(await page.getByTestId('assistant-detail-panel').count(), 0);

    // 2. 开启详细模式并展开明细块
    await toggle.click();
    await settings(page);
    assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
    await page.keyboard.press('Escape');
    const panel = page.getByTestId('assistant-detail-panel').first();
    await panel.waitFor({ state: 'visible' });
    await panel.locator('summary').click();

    await page.getByTestId('assistant-detail-handoff').waitFor({ state: 'visible' });
    assert.match(await page.getByTestId('assistant-detail-handoff').innerText(), /bg_worker_42/);
    const toolsText = await page.getByTestId('assistant-detail-tools').innerText();
    assert.match(toolsText, /read_file/);
    assert.match(toolsText, /125ms/);
    assert.match(toolsText, /成功/);
    assert.match(toolsText, /bash/);
    assert.match(toolsText, /失败/);
    assert.match(toolsText, /1\.8s/);
    const filesText = await page.getByTestId('assistant-detail-files').innerText();
    assert.match(filesText, /file_report1/);
    assert.match(filesText, /周报要点/);

    // 3. XSS 红线：无脚本执行、无注入 img / a[href^="javascript:"]
    const xssCheck = await page.evaluate(() => ({
      flag: window.__detailXss || 0,
      badImgs: document.querySelectorAll('[data-testid="assistant-detail-panel"] img').length,
      badLinks: document.querySelectorAll('[data-testid="assistant-detail-panel"] a[href^="javascript:"]').length,
    }));
    assert.deepEqual(xssCheck, { flag: 0, badImgs: 0, badLinks: 0 });

    // 4. 刷新页面验证 localStorage 持久化
    await page.reload({ waitUntil: 'networkidle' });
    await settings(page);
    assert.equal(await page.getByTestId('assistant-detail-mode-toggle').getAttribute('aria-pressed'), 'true');
    await page.getByTestId('assistant-detail-panel').first().waitFor({ state: 'visible' });

    // 5. 再次关闭恢复极简聊天视图
    await settings(page);
    await page.getByTestId('assistant-detail-mode-toggle').click();
    assert.equal(await page.getByTestId('assistant-detail-panel').count(), 0);

    assert.deepEqual(externalRequests, []);
    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
    await world.close();
  }
});


test('P4 保密模式 390×844：全保密分页连续、切换双视图、XSS 与切后台自动锁回', async () => {
  const world = await startAiDeskWorld({ staticDir: DIST_DIR });
  const { context, page, pageErrors } = await createMobileContext(world);
  const text = 'secret-value<img src=x onerror="window.__privateXss=1">';
  const messages = Array.from({ length: 42 }, (_, i) => ({
    id: `m${i}`, runId: `run_${Math.floor(i / 2)}`, role: i % 2 ? 'assistant' : 'user',
    content: i < 2 ? 'earliest' : text, secret: i >= 2 && i < 22,
    createdAt: '2026-12-28T12:00:00Z',
  }));
  world.vault.seed('assistant_session_cloud-main.json', { messages });
  try {
    page.setDefaultTimeout(5000);
    await page.goto(`${world.bffOrigin}/ai-desk/assistant`, { waitUntil: 'networkidle' });
    const timeline = page.locator('.assistant-timeline');
    await timeline.evaluate(el => { el.scrollTop = 0; });
    await page.getByTestId('assistant-load-more-btn').click();
    await page.locator('[data-msg-id="m0"]').waitFor();
    // The all-private pages pulled in by load-more fold into one row (m2..m21, 10 runs).
    const loadedRun = page.locator('button.assistant-private-card[data-msg-id="m2"]');
    assert.equal(await page.locator('button.assistant-private-card').count(), 1);
    assert.equal(await loadedRun.getAttribute('data-secret-count'), '20');
    assert.equal(await loadedRun.getAttribute('data-secret-rounds'), '10');
    const turn = page.locator('[data-msg-id="m40"]');
    await turn.locator('.more').click();
    await page.locator('.desk-menu').getByText('整轮设为私密', { exact: true }).click();
    await page.locator('button[data-msg-id="m40"][data-secret-count="2"]').waitFor();
    assert.doesNotMatch(await turn.innerText(), /secret-value/);
    assert.equal(await page.locator('button[data-msg-id="m41"]').count(), 0);
    await turn.click();
    await turn.locator('.more').click();
    await page.locator('.desk-menu').getByText('解除私密', { exact: true }).waitFor();
    await page.keyboard.press('Escape');
    // The mode toggles before the private state fetch replaces its placeholder.
    await turn.getByText(/secret-value/).waitFor();
    assert.match(await turn.innerText(), /secret-value/);
    await settings(page);
    assert.equal(await page.getByTestId('secret-mode').getAttribute('aria-pressed'), 'true');
    await page.keyboard.press('Escape');
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.locator('button[data-msg-id="m40"]').waitFor();
    await settings(page);
    assert.equal(await page.getByTestId('secret-mode').getAttribute('aria-pressed'), 'false');
    await page.keyboard.press('Escape');
    await page.evaluate(() => { delete document.visibilityState; });
    await settings(page);
    await page.getByTestId('secret-mode').click();
    await turn.locator('.more').click();
    await page.locator('.desk-menu').getByText('整轮解除私密', { exact: true }).click();
    await page.locator('[data-msg-id="m40"]:not([data-secret]) .more').click();
    await page.locator('.desk-menu').getByText('设为私密', { exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await settings(page);
    await page.getByTestId('secret-mode').click();
    assert.match(await turn.innerText(), /secret-value/);
    assert.equal(await page.evaluate(() => window.__privateXss), undefined);
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
    await world.close();
  }
});

test('普通模式 390×844：连续私密消息折叠为单行、普通消息分隔、切换私密模式原位展开再折叠', async () => {
  const world = await startAiDeskWorld({ staticDir: DIST_DIR });
  const { context, page, pageErrors } = await createMobileContext(world);
  const turn = (run, secret, topic) => ['user', 'assistant'].map((role, k) => ({
    id: `${run}${k}`, runId: `run_${run}`, role, secret,
    content: secret ? `secret-plain-${run}${k}` : `public-${run}${k}`,
    ...(secret && topic ? { redactedContent: topic } : {}),
    ...(role === 'assistant' ? { status: 'done' } : {}),
    createdAt: '2026-12-28T12:00:00Z',
  }));
  const messages = [
    ...turn('p', false),
    ...turn('a', true, '咨询医疗建议'), ...turn('b', true, '个人财务咨询'), ...turn('c', true, '技术问题咨询'),
    ...turn('n', false),
    ...turn('d', true), ...turn('e', true),
    ...turn('q', false),
  ];
  const secretIds = messages.filter(m => m.secret).map(m => m.id);
  world.vault.seed('assistant_session_cloud-main.json', { messages });
  const cards = page.locator('button.assistant-private-card');
  const assertFolded = async () => {
    await cards.first().waitFor();
    assert.equal(await cards.count(), 2);
    const [first, second] = [cards.nth(0), cards.nth(1)];
    assert.equal(await first.getAttribute('data-msg-id'), 'a0');
    assert.equal(await first.getAttribute('data-secret-count'), '6');
    assert.equal(await first.getAttribute('data-secret-rounds'), '3');
    assert.match(await first.textContent(), /^咨询医疗建议、个人财务咨询 等（3 轮 · 6 条） · 开启私密模式$/);
    assert.equal(await second.getAttribute('data-msg-id'), 'd0');
    assert.equal(await second.getAttribute('data-secret-count'), '4');
    assert.equal(await second.getAttribute('data-secret-rounds'), '2');
    assert.equal(await second.textContent(), '已隐藏 2 轮私密对话（4 条） · 开启私密模式');
    for (const card of [first, second]) {
      assert.equal(await card.locator('use[href="#vh-lockIcon"]').count(), 1);
      const box = await card.evaluate(el => {
        const cs = getComputedStyle(el);
        const line = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.4;
        const inner = el.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
        const r = el.getBoundingClientRect();
        return { single: inner < line * 1.5, whiteSpace: cs.whiteSpace, right: r.right, vw: window.innerWidth };
      });
      assert.equal(box.whiteSpace, 'nowrap');
      assert.ok(box.single, 'folded private row must stay on one line');
      assert.ok(box.right <= box.vw, 'folded private row must not overflow the viewport');
    }
    for (const id of secretIds.filter(id => id !== 'a0' && id !== 'd0')) {
      assert.equal(await page.locator(`[data-msg-id="${id}"]`).count(), 0);
    }
    for (const id of ['p0', 'p1', 'n0', 'n1', 'q0', 'q1']) {
      await page.locator(`.assistant-msg[data-msg-id="${id}"]`).waitFor();
    }
    assert.doesNotMatch(await page.locator('.assistant-messages').innerText(), /secret-plain/);
  };
  try {
    page.setDefaultTimeout(5000);
    await page.goto(`${world.bffOrigin}/ai-desk/assistant`, { waitUntil: 'networkidle' });
    await assertFolded();
    assert.doesNotMatch(await page.content(), /secret-plain/);

    // Clicking a folded row enters private mode and expands every private message in place.
    await cards.first().click();
    for (const id of secretIds) {
      await page.locator(`.assistant-msg[data-msg-id="${id}"]`).getByText(`secret-plain-${id}`).waitFor();
    }
    await settings(page);
    assert.equal(await page.getByTestId('secret-mode').getAttribute('aria-pressed'), 'true');
    await page.keyboard.press('Escape');
    assert.equal(await cards.count(), 0);
    const order = await page.locator('.assistant-messages > [data-msg-id]').evaluateAll(els => els.map(el => el.getAttribute('data-msg-id')));
    assert.deepEqual(order, messages.map(m => m.id));

    // Leaving private mode folds them back into one row per run.
    await settings(page);
    await page.getByTestId('secret-mode').click();
    await assertFolded();
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
    await world.close();
  }
});

for (const status of ['running', 'done']) {
  test(`P4 保密轮 SSE ${status} 先到，迟到的 POST 201 不得回退回复`, async () => {
    const world = await startAiDeskWorld({ staticDir: DIST_DIR });
    world.mcpSecrets.get(world.mcpKey).keyTier = 'internal';
    const { context, page, pageErrors } = await createMobileContext(world);
    const runner = async (op, body) => {
      const res = await fetch(`${world.bffOrigin}/api/ai-desk/assistant/runner/${op}`, {
        method: 'POST', headers: { authorization: `Bearer ${world.mcpKey}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 200);
      return res.json();
    };
    try {
      page.setDefaultTimeout(5000);
      await page.goto(`${world.bffOrigin}/ai-desk/assistant`, { waitUntil: 'networkidle' });
      const subscribed = page.waitForResponse(r => r.url().includes('/assistant/stream?includeSecret=1'));
      await settings(page);
      await page.getByTestId('secret-mode').click();
      await subscribed;
      // Keep the real request and SSE connection. Delay only the delivery of the 201 to React.
      await page.evaluate(() => {
        const send = window.fetch.bind(window);
        const gate = new Promise(resolve => { window.releasePost = resolve; });
        window.fetch = async (...args) => {
          const res = await send(...args);
          if (res.status === 201 && res.url.includes('/assistant/messages')) await gate;
          return res;
        };
      });
      await page.locator('#assistant-message-input').fill('private question');
      await page.getByRole('button', { name: '发送', exact: true }).click();
      // The deliberately stalled POST can leave the same string in the composer.
      await page.locator('.assistant-msg--user').getByText('private question', { exact: true }).waitFor();
      const { job } = await runner('poll', { timeoutMs: 0 });
      assert.equal(job.secret, true);
      const runId = job.runId;
      await runner('event', { runId, type: 'delta', text: 'private delta' });
      const reply = page.locator(`[data-msg-id="${job.assistantMessageId}"]`);
      await reply.getByText('private delta', { exact: true }).waitFor();
      const complete = () => runner('complete', { runId, runGrant: job.runGrant, status: 'done', content: 'private reply' });
      if (status === 'done') {
        await complete();
        await reply.getByText('private reply', { exact: true }).waitFor();
      }
      await page.evaluate(() => window.releasePost());
      await page.getByRole('button', { name: '发送', exact: true }).waitFor();
      assert.equal(await reply.getAttribute('data-msg-status'), status);
      assert.match(await reply.innerText(), status === 'done' ? /private reply/ : /private delta/);
      if (status === 'running') await complete();
      await reply.getByText('private reply', { exact: true }).waitFor();
      const relocked = Promise.all(['state', 'stream'].map(path => page.waitForResponse(r => {
        const url = new URL(r.url());
        return url.pathname.endsWith(`/assistant/${path}`) && !url.searchParams.has('includeSecret');
      })));
      await settings(page);
      await page.getByTestId('secret-mode').click();
      await relocked;
      await page.locator('button.assistant-private-card').first().waitFor();
      assert.doesNotMatch(await page.locator('.assistant-messages').innerText(), /private/);
      assert.deepEqual(pageErrors, []);
    } finally {
      await context.close();
      await world.close();
    }
  });
}

test('P4 清空后回到已缓存的文件页可管理原保密附件', async () => {
  const world = await startAiDeskWorld({ staticDir: DIST_DIR });
  const { context, page, pageErrors } = await createMobileContext(world);
  const { vault } = world;
  const file = vault.seedFile({ fileName: 'private.txt', content: 'private', group: 'temp', access: 'secret' });
  const manifest = vault.readDecrypted('files.json');
  manifest.files.find(f => f.id === file.id).assistantLocks = ['cloud-main:m1'];
  vault.seed('files.json', manifest);
  vault.seed('assistant_session_cloud-main.json', { messages: [{
    id: 'm1', role: 'user', runId: 'r1', content: 'private', secret: true,
    attachments: [{ fileId: file.id, fileName: file.fileName, group: 'temp', size: file.size }],
  }] });
  try {
    page.setDefaultTimeout(5000);
    await page.goto(`${world.bffOrigin}/ai-desk/`, { waitUntil: 'networkidle' });
    const list = page.waitForResponse(r => r.url().endsWith('/api/ai-desk/files'));
    await page.getByRole('tab', { name: /云盘/ }).click();
    assert.equal((await (await list).json()).files.some(f => f.id === file.id), false);
    await page.getByTestId('files-view-mode-flat').click();
    await page.locator('nav.desk-nav button', { hasText: '助手' }).click();
    await page.locator('button.assistant-private-card').waitFor();
    await settings(page);
    await page.getByRole('button', { name: '清空', exact: true }).click();
    await page.getByRole('button', { name: '确认清空' }).click();
    await page.getByText('已清空对话（态势板已保留）').waitFor();
    await page.locator('nav.desk-nav button', { hasText: '空间' }).click();
    const card = page.locator('.file-card', { hasText: file.fileName });
    assert.match(await card.innerText(), /保密/);
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
    await world.close();
  }
});

// ==================== Wave 1 P6 (#28 Web UI & Chrome E2E) ====================

async function createP6Runner(world) {
  world.mcpSecrets.get(world.mcpKey).keyTier = 'internal';
  const call = async (op, body) => {
    const res = await fetch(`${world.bffOrigin}/api/ai-desk/assistant/runner/${op}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${world.mcpKey}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 200, `${op} returned ${res.status}`);
    return res.json();
  };
  return {
    poll: () => call('poll', { timeoutMs: 0, runnerInfo: { concurrent: true, cacheLedger: true } }),
    event: (job, type, extra = {}) => call('event', { runId: job.runId, runGrant: job.runGrant, type, ...extra }),
    complete: (job, content, extra = {}) =>
      call('complete', { runId: job.runId, runGrant: job.runGrant, kind: job.kind, status: 'done', content, ...extra }),
  };
}

test('E2E P6-1: 非阻塞连发短窗合批、工具态降级无幽灵气泡、bg_steer 转交与后台直出底部成品气泡（含 #29 详细模式与 XSS）', async () => {
  const world = await startAiDeskWorld({ staticDir: DIST_DIR });
  const runner = await createP6Runner(world);
  const xss = '<img src=x onerror="window.__p6Xss=1">';
  const { context, page, consoleErrors, pageErrors, externalRequests } = await createMobileContext(world);
  try {
    page.setDefaultTimeout(6000);
    await page.goto(`${world.bffOrigin}/ai-desk/assistant`, { waitUntil: 'networkidle' });

    const input = page.locator('#assistant-message-input');
    const sendBtn = page.getByRole('button', { name: '发送', exact: true });

    // 1. 未被认领前连续发送 M0 与 M1 -> 短窗合批，仅保留 1 个 pending assistant 气泡
    await input.fill('M0 任务');
    await sendBtn.click();
    await page.locator('.assistant-msg--user', { hasText: 'M0 任务' }).waitFor({ state: 'visible' });
    assert.equal(await input.isDisabled(), false, '前台排队期间输入框必须保持可编辑');

    await input.fill('M1 补充');
    assert.equal(await sendBtn.isDisabled(), false, '前台排队期间发送按钮必须保持可用');
    await sendBtn.click();
    await page.locator('.assistant-msg--user', { hasText: 'M1 补充' }).waitFor({ state: 'visible' });
    assert.equal(await page.locator('.assistant-msg--assistant').count(), 1, '短窗合批不得产生幽灵重复气泡');
    const batchedRoles = await page.locator('.assistant-msg').evaluateAll((els) =>
      els.map((el) => el.getAttribute('data-msg-role')),
    );
    assert.deepEqual(batchedRoles, ['user', 'user', 'assistant'], '短窗合批的新用户消息必须插在复用的助手气泡之前');

    // 2. Runner 认领并执行工具（未吐字） -> 用户发 M2 -> 原回合降级后台，空气泡移除，无幽灵残留
    const job1 = (await runner.poll()).job;
    assert.equal(job1.userMessage.content, 'M0 任务\n\nM1 补充');
    await runner.event(job1, 'tool', { detail: '正在检索资料…', toolCall: { id: 't1', name: 'search', status: 'ok', summary: '检索完成' } });
    await page.locator('.assistant-streaming-bar', { hasText: '正在检索资料…' }).waitFor({ state: 'visible' });

    await input.fill('M2 独立问题');
    assert.equal(await sendBtn.isDisabled(), false, '前台执行中必须允许非阻塞插话');
    await sendBtn.click();
    await page.locator('.assistant-msg--user', { hasText: 'M2 独立问题' }).waitFor({ state: 'visible' });

    // 等 turn_demoted 清理掉未吐字的旧空气泡，仅剩 M2 的前台气泡
    await page.waitForFunction(() => document.querySelectorAll('.assistant-msg--assistant').length === 1);
    await settings(page);
    const bgBtn = page.getByTestId('assistant-bg-drawer-btn');
    await page.waitForFunction(() => {
      const btn = document.querySelector('[data-testid="assistant-bg-drawer-btn"]');
      return Boolean(btn && /后台 1/.test(btn.textContent || ''));
    });

    // 3. 在后台抽屉向降级任务发送 bg_steer(followup)，包含 XSS 载荷验证纯文本转义
    await settings(page);
    await bgBtn.click();
    const drawer = page.getByTestId('assistant-bg-drawer');
    await drawer.waitFor({ state: 'visible' });
    const card = drawer.getByTestId('bg-active-card').first();
    await card.waitFor({ state: 'visible' });
    const bgId = await card.getAttribute('data-bg-id');
    assert.ok(bgId);
    await card.getByTestId('bg-steer-input').fill(`追加格式要求 ${xss}`);
    await card.getByTestId('bg-steer-submit').click();
    await card.getByTestId('bg-queued-pill').waitFor({ state: 'visible' });
    await drawer.getByRole('button', { name: '关闭' }).click();

    // 4. 前台 M2 先吐字并完成；后台消化 followup 后在时间线底部直出成品气泡
    const job2 = (await runner.poll()).job;
    assert.equal(job2.kind, 'turn');
    await runner.event(job2, 'delta', { text: 'M2 的快速回复' });
    await runner.complete(job2, 'M2 的快速回复');
    await page.locator('.assistant-bubble__markdown', { hasText: 'M2 的快速回复' }).waitFor({ state: 'visible' });

    await runner.complete(job1, '第一步草稿');
    const step2 = (await runner.poll()).job;
    assert.equal(step2.bgId, bgId);
    await runner.complete(step2, '后台直出最终成品');

    const handoffBadge = page.getByTestId('assistant-handoff-badge').last();
    await handoffBadge.waitFor({ state: 'visible' });
    assert.match(await handoffBadge.innerText(), /后台任务完成/);
    const allReplies = await page.locator('.assistant-bubble__markdown').allInnerTexts();
    assert.deepEqual(allReplies.map((s) => s.trim()), ['M2 的快速回复', '后台直出最终成品']);

    // 5. 开启 #29 详细模式查看 handoffFromBgId 与 bg_steer 记录，并确认无 XSS 执行
    await settings(page);
    await page.getByTestId('assistant-detail-mode-toggle').click();
    const lastDetail = page.getByTestId('assistant-detail-panel').last();
    await lastDetail.locator('summary').click();
    assert.match(await lastDetail.getByTestId('assistant-detail-handoff').innerText(), new RegExp(bgId));
    const steersText = await lastDetail.getByTestId('assistant-detail-steers').innerText();
    assert.match(steersText, /followup/);
    assert.match(steersText, /追加格式要求/);
    assert.equal(await page.evaluate(() => window.__p6Xss || 0), 0);
    assert.equal(await page.locator('[data-testid="assistant-detail-steers"] img').count(), 0);

    // 6. 将后台直出成品消息设为私密 -> 必须立即清空抽屉 recentBackgrounds 明文摘要与接班锚点
    const finalBgMsg = page.locator('.assistant-msg--assistant').last();
    const finalBgMsgId = await finalBgMsg.getAttribute('data-msg-id');
    assert.ok(finalBgMsgId);
    await finalBgMsg.locator('.more').click();
    await page.locator('.desk-menu').getByText('设为私密', { exact: true }).click();
    await page.locator(`button.assistant-private-card[data-msg-id="${finalBgMsgId}"]`).waitFor({ state: 'visible' });
    await settings(page);
    await bgBtn.click();
    const drawerAfterSecret = page.getByTestId('assistant-bg-drawer');
    await drawerAfterSecret.waitFor({ state: 'visible' });
    assert.equal(await drawerAfterSecret.getByTestId('bg-recent-card').count(), 0, '设为私密后不得保留 recentBackgrounds 明文摘要');
    await drawerAfterSecret.getByRole('button', { name: '关闭' }).click();

    assert.deepEqual(externalRequests, []);
    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
    await world.close();
  }
});

test('私密模式双 Tab 态势板 390×844：普通模式隐藏、双板独立编辑保存、锁回与切后台零残留', async () => {
  const world = await startAiDeskWorld({ staticDir: DIST_DIR });
  const { context, page, pageErrors } = await createMobileContext(world);
  world.vault.seed('assistant_shareboard_cloud-main.json', {
    text: 'public-board-initial-leaked',
    updatedAt: '2026-12-28T10:00:00Z',
  });
  world.vault.seed('assistant_secretboard_cloud-main.json', {
    text: 'secret-board-initial',
    updatedAt: '2026-12-28T10:00:00Z',
  });
  world.vault.seed('assistant_session_cloud-main.json', {
    messages: [{ id: 's1', runId: 'r1', role: 'user', content: 'top-secret-msg', secret: true }],
  });
  try {
    page.setDefaultTimeout(5000);
    await page.goto(`${world.bffOrigin}/ai-desk/assistant`, { waitUntil: 'networkidle' });

    // 1. 普通模式按钮文案统一为「🔓 私密模式」，弹窗无私密态势板 Tab 且不含私密内容
    await settings(page);
    assert.match(await page.getByTestId('secret-mode').innerText(), /私密模式/);
    await settings(page);
    await page.getByRole('button', { name: '态势板 (Board)' }).click();
    await page.locator('.assistant-board-modal').waitFor();
    assert.equal(await page.getByTestId('board-tab-secret').count(), 0);
    assert.equal(await page.getByTestId('board-tab-normal').count(), 1);
    assert.equal(await page.getByTestId('board-tab-sysctx').count(), 1);
    assert.equal(await page.locator('#assistant-board-input').inputValue(), 'public-board-initial-leaked');
    await page.getByRole('button', { name: '关闭' }).click();

    // 2. 开启私密模式 -> 弹窗默认激活「🔒 私密态势板」，可切换双 Tab 分别编辑保存
    const subscribed = page.waitForResponse(r => r.url().includes('/assistant/stream?includeSecret=1'));
    await settings(page);
    await page.getByTestId('secret-mode').click();
    await subscribed;
    await settings(page);
    assert.match(await page.getByTestId('secret-mode').innerText(), /退出私密模式/);
    await page.locator('[data-msg-id="s1"]').getByText('top-secret-msg').waitFor();

    await settings(page);
    await page.getByRole('button', { name: '态势板 (Board)' }).click();
    await page.getByTestId('board-tab-secret').waitFor();
    assert.equal(await page.getByTestId('board-tab-secret').getAttribute('aria-selected'), 'true');
    assert.equal(await page.locator('#assistant-board-input').inputValue(), 'secret-board-initial');

    // 先保存私密态势板
    await page.locator('#assistant-board-input').fill('secret-board-updated');
    const saveSecretResp = page.waitForResponse(r => r.url().includes('/assistant/board') && r.request().method() === 'PUT');
    await page.getByRole('button', { name: '保存私密态势板' }).click();
    assert.equal((await saveSecretResp).status(), 200);
    assert.equal(world.vault.readDecrypted('assistant_secretboard_cloud-main.json').text, 'secret-board-updated');
    assert.equal(world.vault.readDecrypted('assistant_shareboard_cloud-main.json').text, 'public-board-initial-leaked');

    // 再切到普通态势板 Tab 手动清理泄露内容并保存
    await settings(page);
    await page.getByRole('button', { name: '态势板 (Board)' }).click();
    await page.getByTestId('board-tab-normal').click();
    assert.equal(await page.locator('#assistant-board-input').inputValue(), 'public-board-initial-leaked');
    await page.locator('#assistant-board-input').fill('public-board-cleaned');
    const saveNormalResp = page.waitForResponse(r => r.url().includes('/assistant/board') && r.request().method() === 'PUT');
    await page.getByRole('button', { name: '保存态势板' }).click();
    assert.equal((await saveNormalResp).status(), 200);
    assert.equal(world.vault.readDecrypted('assistant_shareboard_cloud-main.json').text, 'public-board-cleaned');
    assert.equal(world.vault.readDecrypted('assistant_secretboard_cloud-main.json').text, 'secret-board-updated');

    // 3. 在私密态势板编辑框打开时触发 visibilitychange hidden -> 自动锁回并关闭弹窗、清空草稿与私密消息
    await settings(page);
    await page.getByRole('button', { name: '态势板 (Board)' }).click();
    await page.getByTestId('board-tab-secret').waitFor();
    await page.locator('#assistant-board-input').fill('draft-never-leak');
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.locator('button.assistant-private-card[data-msg-id="s1"]').waitFor();
    assert.equal(await page.locator('.assistant-board-modal').count(), 0);
    await settings(page);
    assert.equal(await page.getByTestId('secret-mode').getAttribute('aria-pressed'), 'false');
    await page.keyboard.press('Escape');
    assert.doesNotMatch(await page.content(), /secret-board-updated|draft-never-leak|top-secret-msg/);

    await page.evaluate(() => { delete document.visibilityState; });
    await settings(page);
    await page.getByRole('button', { name: '态势板 (Board)' }).click();
    assert.equal(await page.getByTestId('board-tab-secret').count(), 0);
    assert.equal(await page.locator('#assistant-board-input').inputValue(), 'public-board-cleaned');
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
    await world.close();
  }
});

test('E2E P6-2: 已吐字且无 bg_steer 的 demoted 原位续吐与新 Interact 双流并发渲染互不串流', async () => {
  const world = await startAiDeskWorld({ staticDir: DIST_DIR });
  const runner = await createP6Runner(world);
  const { context, page, consoleErrors, pageErrors, externalRequests } = await createMobileContext(world);
  try {
    page.setDefaultTimeout(6000);
    await page.goto(`${world.bffOrigin}/ai-desk/assistant`, { waitUntil: 'networkidle' });

    const input = page.locator('#assistant-message-input');
    const sendBtn = page.getByRole('button', { name: '发送', exact: true });

    // 1. 发 Q1 并开始吐字
    await input.fill('问题一');
    await sendBtn.click();
    const job1 = (await runner.poll()).job;
    await runner.event(job1, 'delta', { text: '流1前半段' });
    const msg1 = page.locator(`[data-msg-id="${job1.assistantMessageId}"]`);
    await msg1.getByText('流1前半段').waitFor({ state: 'visible' });

    // 2. Q1 吐字中途用户发 Q2 -> Q1 降级为原位续吐 (inPlace: true)
    await input.fill('问题二');
    await sendBtn.click();
    await msg1.getByTestId('assistant-demoted-badge').waitFor({ state: 'visible' });
    const job2 = (await runner.poll()).job;
    const msg2 = page.locator(`[data-msg-id="${job2.assistantMessageId}"]`);
    await msg2.waitFor({ state: 'visible' });

    // 3. 交替并发吐字，严格按 messageId 渲染，互不串流
    await runner.event(job2, 'delta', { text: '流2开篇' });
    await runner.event(job1, 'delta', { text: '·流1后半段' });
    await runner.event(job2, 'delta', { text: '·流2结尾' });

    await msg1.getByText('流1前半段·流1后半段').waitFor({ state: 'visible' });
    await msg2.getByText('流2开篇·流2结尾').waitFor({ state: 'visible' });

    await runner.complete(job1, '流1前半段·流1后半段');
    await runner.complete(job2, '流2开篇·流2结尾');

    // Q1 原位完工，不产生重复的第三条 assistant 气泡
    assert.equal(await page.locator('.assistant-msg--assistant').count(), 2);
    assert.match(await msg1.locator('.assistant-bubble__markdown').innerText(), /^流1前半段·流1后半段$/);
    assert.match(await msg2.locator('.assistant-bubble__markdown').innerText(), /^流2开篇·流2结尾$/);
    assert.equal(await msg1.getAttribute('data-msg-status'), 'done');
    assert.equal(await msg2.getAttribute('data-msg-status'), 'done');

    assert.deepEqual(externalRequests, []);
    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
    await world.close();
  }
});

test('E2E P6-3: 后台任务抽屉查看实时进度、bg_steer(interrupt) 纠偏与 bg_cancel 紧急停止（含手机视口无溢出）', async () => {
  const world = await startAiDeskWorld({ staticDir: DIST_DIR });
  const runner = await createP6Runner(world);
  const { context, page, consoleErrors, pageErrors, externalRequests } = await createMobileContext(world);
  try {
    page.setDefaultTimeout(6000);
    await page.goto(`${world.bffOrigin}/ai-desk/assistant`, { waitUntil: 'networkidle' });

    // 先通过同源 CSRF 接口派发一个后台 Worker
    const xssSummary = '整理报告 <img src=x onerror="window.__bgXss=1">';
    const spawned = await page.evaluate(async (instruction) => {
      const boot = await fetch('/api/ai-desk/bootstrap', { credentials: 'same-origin' }).then((r) => r.json());
      return fetch('/api/ai-desk/assistant/bg_spawn', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', 'x-csrf-token': boot.csrfToken },
        body: JSON.stringify({ instruction }),
      }).then((r) => r.json());
    }, xssSummary);
    assert.equal(spawned.ok, true);

    // Runner 认领并上报工具与流式进度
    const job = (await runner.poll()).job;
    assert.equal(job.bgId, spawned.bgId);
    await runner.event(job, 'tool', { detail: '正在汇总第 2 章…', toolCall: { id: 'w1', name: 'read_file' } });
    await runner.event(job, 'delta', { text: '初步草稿内容…' });

    // 打开抽屉核验实时卡片、XSS 转义与 390px 无横向溢出
    await settings(page);
    await page.getByTestId('assistant-bg-drawer-btn').click();
    const drawer = page.getByTestId('assistant-bg-drawer');
    const card = drawer.locator(`[data-bg-id="${spawned.bgId}"]`);
    await card.waitFor({ state: 'visible' });
    await card.getByTestId('bg-card-progress').waitFor({ state: 'visible' });
    assert.match(await card.innerText(), /整理报告/);
    assert.match(await card.innerText(), /正在汇总第 2 章/);
    assert.equal(await page.evaluate(() => window.__bgXss || 0), 0);
    assert.equal(await drawer.locator('img').count(), 0);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth),
      false,
      '抽屉打开后手机视口不得横向溢出',
    );

    // 发送 interrupt 纠偏指令
    await card.getByTestId('bg-steer-mode').selectOption('interrupt');
    await card.getByTestId('bg-steer-input').fill('改用英文大纲');
    await card.getByTestId('bg-steer-submit').click();
    await card.getByTestId('bg-queued-pill').waitFor({ state: 'visible' });
    assert.equal((await runner.event(job, 'ping')).cancelRequested, true);

    // 点击紧急停止 -> 卡片进入近期完成并标记已停止
    await card.getByTestId('bg-cancel-btn').click();
    const recentCard = drawer.getByTestId('bg-recent-card').filter({ hasText: '整理报告' });
    await recentCard.waitFor({ state: 'visible' });
    assert.match(await recentCard.innerText(), /已停止/);
    assert.equal(await drawer.getByTestId('bg-active-card').count(), 0);

    assert.deepEqual(externalRequests, []);
    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
    await world.close();
  }
});

test('E2E P6-4: 上翻阅读滚动锚定零抖动、无感 Compact 底座接班标记与 SSE 断线重连状态一致性', async () => {
  const world = await startAiDeskWorld({ staticDir: DIST_DIR });
  const runner = await createP6Runner(world);
  const longMessages = Array.from({ length: 18 }, (_, i) => ({
    id: `hist_${i}`,
    runId: `hrun_${Math.floor(i / 2)}`,
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `历史消息 #${i}\n\n` + '这是用于撑高时间线以便测试滚动锚定的段落内容。'.repeat(6),
    route: 'opencode:deepseek/deepseek-flash',
    status: i % 2 === 0 ? undefined : 'done',
    createdAt: new Date(Date.UTC(2026, 11, 28, 10, i, 0)).toISOString(),
    completedAt: i % 2 === 0 ? undefined : new Date(Date.UTC(2026, 11, 28, 10, i, 3)).toISOString(),
  }));
  world.vault.seed('assistant_session_cloud-main.json', {
    agentId: 'cloud-main',
    version: 1,
    interactEpoch: 1,
    compactSnapshotMsgId: null,
    selectedRoute: 'opencode:deepseek/deepseek-flash',
    compactSummary: '',
    compactCursor: 0,
    cliSessions: {},
    messages: longMessages,
  });

  const { context, page, consoleErrors, pageErrors, externalRequests } = await createMobileContext(world);
  try {
    page.setDefaultTimeout(6000);
    await page.goto(`${world.bffOrigin}/ai-desk/assistant`, { waitUntil: 'networkidle' });
    await page.locator('[data-msg-id="hist_17"]').waitFor({ state: 'visible' });

    // 1. 用户主动上翻阅读历史
    const timeline = page.locator('.assistant-timeline');
    const metrics = await timeline.evaluate((el) => {
      el.scrollTop = 180;
      el.dispatchEvent(new Event('scroll'));
      return { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
    });
    assert.ok(metrics.scrollHeight > metrics.clientHeight + 300, '时间线应具备足够滚动高度');
    const pinnedTop = metrics.scrollTop;

    // 2. 上翻期间触发后台无感 Compact 切换底座 + 新后台直出气泡追加到底部
    await page.evaluate(async () => {
      const boot = await fetch('/api/ai-desk/bootstrap', { credentials: 'same-origin' }).then((r) => r.json());
      await fetch('/api/ai-desk/assistant/compact', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', 'x-csrf-token': boot.csrfToken },
        body: JSON.stringify({ clearMessages: false }),
      });
    });
    const compactJob = (await runner.poll()).job;
    assert.equal(compactJob.kind, 'compact');
    // 打开后台抽屉并手动刷新，确认进行中的 compact 压缩任务不会被 bg_list 覆盖隐藏
    await settings(page);
    await page.getByTestId('assistant-bg-drawer-btn').click();
    const drawer = page.getByTestId('assistant-bg-drawer');
    const compactCard = drawer.locator('[data-bg-kind="compact"]');
    await compactCard.waitFor({ state: 'visible' });
    await drawer.getByRole('button', { name: '刷新' }).click();
    await compactCard.waitFor({ state: 'visible' });
    await drawer.getByRole('button', { name: '关闭' }).click();
    await settings(page);
    assert.match(await page.getByTestId('assistant-bg-drawer-btn').innerText(), /压缩中/);
    await page.keyboard.press('Escape');
    await runner.complete(compactJob, '', {
      compactUpdate: { compactSummary: '无感压缩摘要', snapshotMsgId: 'hist_17' },
    });

    await page.evaluate(async () => {
      const boot = await fetch('/api/ai-desk/bootstrap', { credentials: 'same-origin' }).then((r) => r.json());
      await fetch('/api/ai-desk/assistant/bg_spawn', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', 'x-csrf-token': boot.csrfToken },
        body: JSON.stringify({ instruction: '后台生成补充说明' }),
      });
    });
    const workerJob = (await runner.poll()).job;
    await runner.complete(workerJob, '追加在底部的后台成品气泡');
    await page.locator('.assistant-bubble__markdown', { hasText: '追加在底部的后台成品气泡' }).waitFor({ state: 'attached' });

    // 验证视口滚动锚定稳定（零强拉回底部），且出现“有新消息，回到底部”提示
    const afterTop = await timeline.evaluate((el) => el.scrollTop);
    assert.ok(Math.abs(afterTop - pinnedTop) <= 2, `上翻阅读时滚动位置不得抖动：${pinnedTop} -> ${afterTop}`);
    await page.getByTestId('assistant-scroll-bottom-btn').waitFor({ state: 'visible' });

    // 3. 开启 #29 详细模式确认 compactSnapshotMsgId 无感接班标记存在且不强拉滚动条
    await settings(page);
    await page.getByTestId('assistant-detail-mode-toggle').click();
    const anchor = page.getByTestId('assistant-compact-snapshot-marker');
    await anchor.waitFor({ state: 'attached' });
    assert.match(await anchor.innerText(), /hist_17/);
    const afterAnchorTop = await timeline.evaluate((el) => el.scrollTop);
    assert.ok(Math.abs(afterAnchorTop - pinnedTop) <= 2);

    // 4. 模拟 SSE 断线重连：中断当前 stream 后服务端追加完成新消息，重连后 init 自动同步一致
    let streamCount = 0;
    await page.route('**/api/ai-desk/assistant/stream*', (route) => {
      streamCount += 1;
      if (streamCount === 1) {
        return route.abort('connectionreset');
      }
      return route.continue();
    });
    await page.reload({ waitUntil: 'networkidle' });
    await page.locator('[data-msg-id="hist_17"]').waitFor({ state: 'visible' });
    const postRes = await page.evaluate(async () => {
      const boot = await fetch('/api/ai-desk/bootstrap', { credentials: 'same-origin' }).then((r) => r.json());
      return fetch('/api/ai-desk/assistant/messages', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', 'x-csrf-token': boot.csrfToken },
        body: JSON.stringify({ content: '重连同步消息' }),
      }).then((r) => r.json());
    });
    const recJob = (await runner.poll()).job;
    await runner.complete(recJob, '重连后一致回复');
    await page.locator(`[data-msg-id="${postRes.assistantMessage.id}"]`, { hasText: '重连后一致回复' }).waitFor({ state: 'visible' });
    assert.equal(await page.locator(`[data-msg-id="${postRes.assistantMessage.id}"]`).count(), 1);

    assert.ok(streamCount >= 2, `SSE 断线后应自动重连（实际连接次数：${streamCount}）`);

    // 5. 回归：取消 R1（尚未结束）后立即发 M2，新回合 R2 的「停止生成」按钮必须保持可点（不得被 R1 的取消状态卡死）
    await page.locator('#assistant-message-input').fill('待取消回合 R1');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    const r1 = (await runner.poll()).job;
    await runner.event(r1, 'delta', { text: 'R1 正在生成…' });
    await page.locator(`[data-msg-id="${r1.assistantMessageId}"]`, { hasText: 'R1 正在生成…' }).waitFor({ state: 'visible' });
    await page.getByRole('button', { name: '停止生成' }).click();
    await page.getByRole('button', { name: '正在停止…' }).waitFor({ state: 'visible' });

    await page.locator('#assistant-message-input').fill('新回合 R2');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    const stopR2 = page.getByRole('button', { name: '停止生成' });
    await stopR2.waitFor({ state: 'visible' });
    assert.equal(await stopR2.isDisabled(), false, '新回合 R2 的停止生成按钮不得被 R1 取消状态锁定');
    await runner.complete(r1, 'R1 已取消', { status: 'canceled' });
    const r2 = (await runner.poll()).job;
    assert.notEqual(r2.runId, r1.runId);
    await runner.complete(r2, 'R2 正常完成');
    await page.locator(`[data-msg-id="${r2.assistantMessageId}"]`, { hasText: 'R2 正常完成' }).waitFor({ state: 'visible' });

    const unexpectedConsoleErrors = consoleErrors.filter(
      (msg) => !msg.includes('ERR_CONNECTION_RESET'),
    );
    assert.deepEqual(externalRequests, []);
    assert.deepEqual(unexpectedConsoleErrors, []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
    await world.close();
  }
});

test('单轮私密 320px：隔离旧轮、流式预览、立即隐藏、过期、离开、刷新和下一次普通发送', async t => {
  const world = await startAiDeskWorld({ staticDir: DIST_DIR });
  t.after(() => world.close());
  const runner = await createP6Runner(world);
  world.vault.seed('assistant_session_cloud-main.json', { messages: [
    { id: 'earlier', role: 'user', runId: 'previous', content: 'EARLIER-PRIVATE', secret: true },
  ] });
  const { page, context, pageErrors } = await createMobileContext(world);
  t.after(() => context.close());
  page.setDefaultTimeout(6000);
  await page.setViewportSize({ width: 320, height: 680 });
  const leaks = [];
  page.on('request', req => {
    if (req.url().includes('includeSecret=1') || req.postDataJSON?.()?.includeSecret) leaks.push(req.url());
  });
  const address = `${world.bffOrigin}/ai-desk/assistant`;
  await page.goto(address);
  await page.locator('.assistant-private-card').waitFor();
  const send = async (text, oneShot) => {
    if (oneShot) await page.locator('#lock').click();
    await page.locator('.chat-input').fill(text);
    const sent = page.waitForResponse(r => r.url().endsWith('/assistant/messages') && r.request().method() === 'POST');
    await page.locator('.assistant-send-btn').click();
    const response = await sent;
    assert.equal(response.status(), 201);
    const post = response.request().postDataJSON();
    assert.equal(Boolean(post.oneShot), oneShot);
    assert.equal(Boolean(post.secret), oneShot);
    await page.getByText(text, { exact: true }).first().waitFor();
    assert.equal(await page.locator('#lock').getAttribute('aria-pressed'), 'false');
    let { job } = await runner.poll();
    if (job.kind === 'desensitize') {
      await runner.complete(job, '', { kind: job.kind, targetRunId: job.targetRunId,
        desensitizeUpdate: { items: job.targetIds.map(id => ({ id, redactedContent: '日常交流' })) } });
      ({ job } = await runner.poll());
    }
    assert.equal(job.userMessage.content, text);
    assert.equal(job.secret, oneShot);
    assert.doesNotMatch(JSON.stringify(job), /EARLIER-PRIVATE/);
    return job;
  };
  const checkHidden = async () => {
    await page.locator('.lock-status').waitFor({ state: 'detached' });
    assert.doesNotMatch(await page.locator('body').textContent(), /EARLIER-PRIVATE|TEMP-/);
    assert.equal(await page.locator('.chat-input').inputValue(), '');
    assert.doesNotMatch(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage])), /TEMP-/);
    assert.deepEqual(leaks, []);
  };
  const first = await send('TEMP-question', true);
  await runner.event(first, 'delta', { text: 'TEMP-stream' });
  await page.getByText('TEMP-stream').waitFor();
  assert.equal(await page.getByText('EARLIER-PRIVATE').count(), 0);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.getByText('立即隐藏').click();
  await runner.complete(first, 'TEMP-late-finish');
  await checkHidden();
  const next = await send('public-question', false);
  await runner.complete(next, 'public-reply');
  await page.getByText('public-reply').waitFor();
  for (const action of ['expire', 'leave', 'reload']) {
    const job = await send(`TEMP-${action}`, true);
    await runner.complete(job, 'TEMP-answer');
    await page.getByText('TEMP-answer').waitFor();
    if (action === 'expire') {
      await page.evaluate(() => { const now = Date.now(); Date.now = () => now + 300_001; });
    } else if (action === 'leave') {
      await page.locator('.desk-nav button', { hasText: '空间' }).click();
      await page.locator('.desk-nav button', { hasText: '助手' }).click();
    } else await page.reload();
    await page.getByText('public-reply').waitFor();
    await checkHidden();
  }
  assert.deepEqual(pageErrors, []);
});

test('空间 320px：文件夹直建定位、编辑、主题偏好、目录与聊天草稿随导航保持', async t => {
  const world = await startAiDeskWorld({ staticDir: DIST_DIR });
  t.after(() => world.close());
  const manifest = createSampleManifest();
  for (let i = 0; i < 16; i++) manifest.items.push({ id: `old_${i}`, kind: 'doc', group: 'doc', title: `资料 ${i}` });
  world.vault.seed('notebook.json', manifest);
  const { page, context, pageErrors } = await createMobileContext(world);
  t.after(() => context.close());
  page.setDefaultTimeout(4000);
  await page.setViewportSize({ width: 320, height: 680 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto(`${world.bffOrigin}/ai-desk/`);
  await page.locator('.addNote').first().waitFor();
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
  await page.locator('.theme:visible').click();
  const submitName = async name => {
    await page.locator('#new-group-title-input').fill(name);
    await page.getByRole('button', { name: '创建', exact: true }).click();
  };
  await page.getByRole('button', { name: '新建文件夹' }).click();
  await submitName('实验分组');
  const add = page.getByRole('button', { name: '在「实验分组」中新建笔记' });
  await add.waitFor();
  const located = el => {
    const box = el.getBoundingClientRect();
    return box.top >= document.querySelector('.desk-head').getBoundingClientRect().bottom &&
      box.bottom <= document.querySelector('.desk-nav').getBoundingClientRect().top;
  };
  assert.ok(await add.evaluate(located), 'new folder should be in view');
  await add.click();
  await submitName('第一份记录');
  const editor = page.locator('.editor-textarea');
  await editor.fill('来自浏览器的正文');
  assert.equal(await page.locator('.location:visible').innerText(), '实验分组');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByText('来自浏览器的正文').first().waitFor();
  const id = new URL(page.url()).pathname.split('/').at(-1);
  assert.equal(world.vault.readDecrypted(id).text, '来自浏览器的正文');
  const nav = name => page.locator('nav.desk-nav button', { hasText: name }).click();
  await nav('助手');
  await page.locator('.chat-input').fill('尚未发送的草稿');
  await nav('空间');
  await page.getByText('来自浏览器的正文').first().waitFor();
  await page.locator('.desk-back').click();
  const row = page.getByText('第一份记录', { exact: true });
  await row.waitFor();
  assert.ok(await row.evaluate(located), 'new item should be in view');
  await page.getByRole('button', { name: '管理文件夹 实验分组' }).click();
  await page.getByText('新建计划表', { exact: true }).click();
  await submitName('计划');
  assert.match(await editor.inputValue(), /状态,任务,时间,备注/);
  await page.goBack();
  const search = page.locator('input[placeholder="搜索记事本"]');
  await search.fill('资料');
  const library = page.locator('#library');
  await library.evaluate(el => { el.scrollTop = el.scrollHeight; });
  const offset = await library.evaluate(el => el.scrollTop);
  assert.ok(offset > 0);
  await page.locator('.record .fileInfo').last().click();
  await page.locator('.desk-back').waitFor();
  await page.goBack();
  await search.waitFor();
  assert.equal(await search.inputValue(), '资料');
  assert.equal(await library.evaluate(el => el.scrollTop), offset);
  await nav('助手');
  assert.equal(await page.locator('.chat-input').inputValue(), '尚未发送的草稿');
  await page.reload();
  await page.locator('.chat-input').waitFor();
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
  assert.equal(await page.locator('.chat-input').inputValue(), '');
  assert.deepEqual(pageErrors, []);
});

test('助手：模型、强度联动和消息菜单单条/整轮作用域，空上报不回落到默认列表', async t => {
  const world = await startAiDeskWorld({ staticDir: DIST_DIR });
  t.after(() => world.close());
  const report = routes => fetch(`${world.bffOrigin}/api/ai-desk/assistant/runner/poll`, {
    method: 'POST', headers: { authorization: `Bearer ${world.mcpKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ timeoutMs: 0, runnerInfo: { routes } }),
  });
  world.vault.seed('assistant_session_cloud-main.json', { messages: [
    { id: 'question', role: 'user', runId: 'both', content: 'public question' },
    { id: 'answer', role: 'assistant', runId: 'both', content: 'public answer', status: 'done' },
  ] });
  const { page, context, pageErrors } = await createMobileContext(world);
  t.after(() => context.close());
  page.setDefaultTimeout(4000);
  await report(LEGACY_ASSISTANT_ROUTES);
  await page.goto(`${world.bffOrigin}/ai-desk/assistant`);
  await page.locator('.assistant-model-tag', { hasText: '来源未记录' }).waitFor();
  assert.ok(await page.locator('#effort').isDisabled());
  const options = page.locator('.desk-menu button');
  await page.locator('#model').click();
  assert.equal(await options.count(), 1);
  assert.doesNotMatch(await page.locator('.desk-menu').innerText(), /V4 Pro/);
  await page.keyboard.press('Escape');
  const choose = async (id, name, route) => {
    await page.locator(`#${id}`).click();
    await page.locator('.desk-menu').getByText(name, { exact: true }).click();
    await page.locator(`.controls[data-route="agy:gemini-4-${route}"]`).waitFor();
  };
  await choose('cli', 'agy', 'neon-medium');
  await choose('effort', '高', 'neon-high');
  await choose('model', 'Gemini Carbon', 'carbon-high');
  assert.match(await page.locator('.assistant-model-tag').innerText(), /来源未记录/);
  await report([]);
  await page.getByText('没有可用模型').waitFor();
  assert.ok(await page.locator('#model').isDisabled());
  const user = page.locator('[data-msg-id="question"]');
  const reply = page.locator('[data-msg-id="answer"]');
  await reply.locator('.more').click();
  assert.match(await options.nth(0).innerText(), /^设为私密/);
  assert.match(await options.nth(1).innerText(), /^整轮设为私密/);
  await options.first().click();
  await page.locator('[data-secret-count="1"]').waitFor();
  assert.match(await user.innerText(), /public question/);
  assert.doesNotMatch(await reply.innerText(), /public answer/);
  await reply.click();
  await reply.getByText('public answer').waitFor();
  await reply.locator('.more').click();
  assert.match(await options.first().innerText(), /^解除私密/);
  await options.first().click();
  await page.locator('[data-msg-id="answer"]:not([data-secret])').waitFor();
  await page.locator('#lock').click();
  await reply.getByText('public answer').waitFor();
  assert.deepEqual(pageErrors, []);
});

test('单轮私密：延迟 201 在立即隐藏后到达，不恢复明文或启动预览', { timeout: 15000 }, async t => {
  const world = await startAiDeskWorld({ staticDir: DIST_DIR });
  t.after(() => world.close());
  const { page, context, pageErrors } = await createMobileContext(world);
  t.after(() => context.close());
  page.setDefaultTimeout(5000);
  const delayed = Promise.withResolvers();
  const accepted = Promise.withResolvers();
  t.after(() => delayed.resolve());
  const calls = [];
  page.on('request', req => { if (req.url().endsWith('/assistant/preview')) calls.push(req.postDataJSON().hide); });
  await page.route('**/assistant/messages', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch();
    accepted.resolve(response.status());
    await delayed.promise;
    await route.fulfill({ response });
  });
  await page.goto(`${world.bffOrigin}/ai-desk/assistant`);
  await page.locator('#lock').click();
  await page.locator('.chat-input').fill('hidden-before-201');
  await page.locator('.assistant-send-btn').click();
  assert.equal(await accepted.promise, 201);
  await page.getByText('立即隐藏').click();
  assert.equal(await page.locator('.chat-input').inputValue(), '');
  const revoked = page.waitForResponse(r => r.url().endsWith('/assistant/preview'));
  delayed.resolve();
  assert.equal((await revoked).status(), 200);
  assert.deepEqual(calls, [true]);
  await page.locator('.assistant-private-card').waitFor();
  assert.doesNotMatch(await page.locator('body').textContent(), /hidden-before-201/);
  assert.deepEqual(pageErrors, []);
});

test('助手：仅按当前 CLI 显隐 Gemini 额度；禁用项、Fast 和强度切换不改历史', async t => {
  const world = await startAiDeskWorld({ staticDir: DIST_DIR });
  t.after(() => world.close());
  const model = (cli, base, label, efforts, disabled = []) => efforts.map(effort => {
    const model = cli === 'agy' ? `${base}-${effort}` : base;
    const id = `${cli}:${model}${cli === 'agy' ? '' : '#' + effort}`;
    return { id, cli, model, effort, default: id === DEFAULT_ASSISTANT_ROUTE,
      label: `${label} · ${effort} (${cli === 'agy' ? 'agy CLI' : cli})`,
      available: !disabled.includes(effort), unavailableReason: '未授权' };
  });
  const base = [
    ...model('opencode', 'deepseek/deepseek-flash', 'DeepSeek V4 Flash', ['none', 'low', 'high', 'max']),
    ...model('opencode', 'openai/gpt-6.3-astra', 'GPT-6.3 Astra', ['high'], ['high']),
    ...model('opencode', 'openai/gpt-6.3-astra-fast', 'GPT-6.3 Astra Fast', ['low', 'medium', 'high', 'xhigh', 'max']),
    ...model('agy', 'gemini-4-neon', 'Gemini 4 Neon', ['low', 'medium', 'high', 'xhigh']),
    ...model('agy', 'claude-opus-5-5', 'Claude Opus 5.5', ['low', 'medium', 'high']),
    ...model('claude', 'opus', 'Opus', ['high'], ['high']),
    ...model('codex', 'gpt-6.3-astra', 'GPT-6.3 Astra', ['high', 'ultra', 'persistent'], ['ultra']),
  ];
  world.vault.seed('assistant_session_cloud-main.json', { selectedRoute: 'opencode:deepseek/deepseek-flash', messages: [
    { id: 'past', role: 'assistant', runId: 'past', content: 'old', status: 'done', route: 'agy:gemini-4-neon-medium' },
    { id: 'bare', role: 'assistant', runId: 'bare', content: 'old', status: 'done', route: 'opencode:deepseek/deepseek-flash' },
  ] });
  await fetch(`${world.bffOrigin}/api/ai-desk/assistant/runner/poll`, {
    method: 'POST', headers: { authorization: `Bearer ${world.mcpKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ timeoutMs: 0, runnerInfo: { routes: base, quotas: { gemini: { weeklyPct: 4, fiveHourPct: 97 } } } }),
  });
  const { page, context, pageErrors } = await createMobileContext(world);
  t.after(() => context.close());
  page.setDefaultTimeout(4000);
  await page.goto(`${world.bffOrigin}/ai-desk/assistant`);
  const menu = page.locator('.desk-menu');
  const pick = async (id, name, route) => {
    await page.locator(`#${id}`).click();
    await menu.getByText(name, { exact: true }).click();
    await page.locator(`.controls[data-route="${route}"]`).waitFor();
  };
  const quota = async visible => {
    assert.equal(await page.locator('.quota-pill').count(), Number(visible));
    await page.locator('#settings').click();
    assert.equal((await menu.innerText()).includes('Gemini 周 4% · 5h 97%'), visible);
    await page.keyboard.press('Escape');
  };
  await page.locator(`.controls[data-route="${DEFAULT_ASSISTANT_ROUTE}"] #cli:enabled`).waitFor();
  assert.match(await page.locator('#effort').innerText(), /高/);
  await quota(false);
  await page.locator('#cli').click();
  assert.match(await menu.locator('button:disabled').innerText(), /Claude Code\s*未授权/);
  await page.keyboard.press('Escape');
  await page.locator('#model').click();
  assert.match(await menu.locator('button:disabled').innerText(), /GPT-6.3 Astra\s*未授权/);
  await page.keyboard.press('Escape');
  await pick('effort', '关闭', 'opencode:deepseek/deepseek-flash#none');
  await pick('model', 'GPT-6.3 Astra Fast', 'opencode:openai/gpt-6.3-astra-fast#high');
  await pick('effort', '超高', 'opencode:openai/gpt-6.3-astra-fast#xhigh');
  await pick('cli', 'agy', 'agy:gemini-4-neon-xhigh');
  await quota(true);
  await pick('model', 'Claude Opus 5.5', 'agy:claude-opus-5-5-high');
  await quota(true);
  await pick('cli', 'Codex', 'codex:gpt-6.3-astra#high');
  await quota(false);
  await page.locator('#effort').click();
  assert.match(await menu.locator('button:disabled').innerText(), /Ultra\s*未授权/);
  await page.keyboard.press('Escape');
  await pick('effort', 'Persistent', 'codex:gpt-6.3-astra#persistent');
  await pick('cli', 'agy', 'agy:gemini-4-neon-high');
  await quota(true);
  assert.equal(await page.locator('[data-msg-id="bare"] .strength').innerText(), '未记录');
  assert.equal(await page.locator('[data-msg-id="past"] .strength').innerText(), '中');
  assert.deepEqual(pageErrors, []);
});

test('E2E P7: 多长期助手创建与切换、SSE 隔离、桌面镜像与详细模式、ShareBoard/SysCtx 复用 HistoryDrawer Diff 与一键回滚', async () => {
  const world = await startAiDeskWorld({ staticDir: DIST_DIR });
  world.vault.seed('assistant_agents.json', {
    version: 1,
    defaultAgentId: 'cloud-main',
    updatedAt: '2026-12-30T10:00:00Z',
    agents: [
      {
        agentId: 'cloud-main',
        title: '云端助手',
        hostKind: 'cloud',
        createdAt: '2026-12-01T00:00:00Z',
        updatedAt: '2026-12-30T10:00:00Z',
      },
      {
        agentId: 'win-desktop',
        title: 'Windows 桌面',
        hostKind: 'windows',
        deviceSlug: 'work-pc',
        createdAt: '2026-12-10T00:00:00Z',
        updatedAt: '2026-12-30T09:50:00Z',
        lastSeenAt: '2026-12-30T09:49:00Z',
      },
    ],
  });
  world.vault.seed('assistant_session_cloud-main.json', {
    messages: [
      { id: 'cm_u1', runId: 'rcm1', role: 'user', content: '主助手专属普通对话', createdAt: '2026-12-30T08:00:00Z' },
      { id: 'cm_a1', runId: 'rcm1', role: 'assistant', content: '主助手回复内容', status: 'done', createdAt: '2026-12-30T08:00:05Z' },
    ],
  });
  world.vault.seed('assistant_session_win-desktop.json', {
    messages: [
      { id: 'wd_u1', runId: 'rwd1', role: 'user', content: '桌面助手帮我整理本地报表', createdAt: '2026-12-30T09:00:00Z' },
      {
        id: 'wd_a1',
        runId: 'rwd1',
        role: 'assistant',
        content: '已整理完成并上传摘要。',
        status: 'done',
        createdAt: '2026-12-30T09:00:08Z',
        toolCalls: [{ id: 'tc_win_1', name: 'excel_summarize', status: 'ok', durationMs: 320, summary: '汇总 Q4 报表' }],
        fileSummaries: [{ fileId: 'file_win_q4', summary: 'Q4 营收增长 18%，成本下降 4%' }],
      },
      {
        id: 'wd_sec_u',
        runId: 'rwd_sec',
        role: 'user',
        content: '桌面私密对话明文_ONLY_SECRET',
        secret: true,
        redactedContent: '[保密提问：个人财务咨询]',
        createdAt: '2026-12-30T09:10:00Z',
      },
    ],
  });
  world.vault.seed('assistant_secretboard_win-desktop.json', {
    text: '桌面私密板机密_NEVER_LEAK',
    updatedAt: '2026-12-30T09:11:00Z',
  });

  const { context, page, consoleErrors, pageErrors, externalRequests } = await createMobileContext(world);

  async function runnerPost(ep, payload) {
    const res = await fetch(`${world.bffOrigin}/api/ai-desk/assistant/${ep}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${world.mcpKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    assert.equal(res.ok, true, await res.clone().text());
    return res.json();
  }

  try {
    page.setDefaultTimeout(6000);
    await page.goto(`${world.bffOrigin}/ai-desk/assistant`, { waitUntil: 'networkidle' });

    // 1. 顶栏助手切换栏可见 cloud-main 与 win-desktop，无横向溢出
    await page.getByTestId('assistant-agent-bar').waitFor();
    await page.getByTestId('agent-tab-cloud-main').waitFor();
    await page.getByTestId('agent-tab-win-desktop').waitFor();
    await page.getByText('主助手专属普通对话').waitFor();
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth),
      false,
      '390px 视口下助手切换栏不应引发横向溢出',
    );

    // 2. 切到 Windows 桌面镜像：显示镜像横幅、禁用发送、开启详细模式可见桌面 toolCalls 与 fileSummaries
    const winStream = page.waitForResponse((r) => r.url().includes('/assistant/stream') && r.url().includes('agentId=win-desktop'));
    await page.getByTestId('agent-tab-win-desktop').click();
    await winStream;
    await page.getByTestId('desktop-mirror-banner').waitFor();
    await page.getByText('桌面助手帮我整理本地报表').waitFor();
    assert.equal(await page.getByText('主助手专属普通对话').count(), 0);
    assert.equal(await page.locator('#assistant-message-input').isDisabled(), true);
    assert.equal(await page.locator('.assistant-send-btn').isDisabled(), true);

    // 开启 #29 详细模式查看桌面端上传的 toolCalls 与 fileSummaries
    await settings(page);
    await page.getByTestId('assistant-detail-mode-toggle').click();
    const detailPanel = page.locator('[data-msg-id="wd_a1"] [data-testid="assistant-detail-panel"]');
    await detailPanel.waitFor();
    await detailPanel.locator('summary').click();
    await detailPanel.getByText('excel_summarize').waitFor();
    await detailPanel.getByText('Q4 营收增长 18%，成本下降 4%').waitFor();

    // 在 win-desktop 开启私密模式看到私密原文，切回 cloud-main 时立即退出私密模式并清空私密态
    const winSecretStream = page.waitForResponse((r) => r.url().includes('/assistant/stream?includeSecret=1') && r.url().includes('agentId=win-desktop'));
    await settings(page);
    await page.getByTestId('secret-mode').click();
    await winSecretStream;
    await page.getByText('桌面私密对话明文_ONLY_SECRET').waitFor();

    const mainStreamBack = page.waitForResponse((r) => r.url().includes('/assistant/stream') && r.url().includes('agentId=cloud-main') && !r.url().includes('includeSecret=1'));
    await page.getByTestId('agent-tab-cloud-main').click();
    await mainStreamBack;
    await page.getByText('主助手专属普通对话').waitFor();
    assert.doesNotMatch(await page.content(), /桌面私密对话明文_ONLY_SECRET|桌面私密板机密_NEVER_LEAK/);

    // 3. 创建第 2 个云端长期助手（cloud-research），验证 SSE 隔离与实时对话
    await page.getByTestId('agent-create-btn').click();
    await page.getByTestId('create-agent-modal').waitFor();
    await page.locator('#new-agent-title-input').fill('科研助手');
    await page.locator('#new-agent-id-input').fill('cloud-research');
    const researchStream = page.waitForResponse((r) => r.url().includes('/assistant/stream') && r.url().includes('agentId=cloud-research'));
    await page.getByTestId('create-agent-submit-btn').click();
    await researchStream;
    await page.getByTestId('agent-tab-cloud-research').waitFor();
    assert.equal(await page.getByText('主助手专属普通对话').count(), 0);

    // 为 cloud-research 上报在线 Runner 并验证端到端发消息与 SSE 流式回复
    await runnerPost('runner/poll', {
      agentId: 'cloud-research',
      timeoutMs: 0,
      runnerInfo: {
        routes: [{ id: DEFAULT_ASSISTANT_ROUTE, cli: 'opencode', model: 'deepseek/deepseek-flash', effort: 'high', label: 'DeepSeek V4 Flash · high', provider: 'OpenCode', default: true, verified: true, available: true }],
      },
    });
    await page.locator('#assistant-message-input:enabled').fill('科研助手测试消息');
    await page.locator('.assistant-send-btn:enabled').click();
    await page.getByText('科研助手测试消息').waitFor();

    const { job } = await runnerPost('runner/poll', { agentId: 'cloud-research', timeoutMs: 0 });
    assert.equal(job.agentId, 'cloud-research');
    await runnerPost('runner/complete', {
      agentId: 'cloud-research',
      runId: job.runId,
      runGrant: job.runGrant,
      status: 'done',
      content: '科研助手已回复！',
      routeUsed: DEFAULT_ASSISTANT_ROUTE,
    });
    await page.getByText('科研助手已回复！').waitFor();

    // 4. 在 cloud-research 中编辑 ShareBoard（v1 -> v2）并通过 HistoryDrawer 查看 Diff 与一键恢复到 v1
    await settings(page);
    await page.getByRole('button', { name: '态势板 (Board)' }).click();
    await page.locator('.assistant-board-modal').waitFor();
    await page.locator('#assistant-board-input').fill('科研目标 v1\n基线实验');
    await page.locator('#assistant-board-summary-input').fill('创建初版目标');
    await page.getByRole('button', { name: '保存态势板' }).click();
    await page.locator('.assistant-board-modal').waitFor({ state: 'hidden' });

    await settings(page);
    await page.getByRole('button', { name: '态势板 (Board)' }).click();
    await page.locator('#assistant-board-input').fill('科研目标 v2\n基线实验\n补充消融实验');
    await page.locator('#assistant-board-summary-input').fill('补充消融');
    await page.getByRole('button', { name: '保存态势板' }).click();
    await page.locator('.assistant-board-modal').waitFor({ state: 'hidden' });

    let boardHistoryRequests = 0;
    const onReq = (req) => {
      if (req.url().includes('/assistant/board/history')) boardHistoryRequests += 1;
    };
    page.on('request', onReq);
    await settings(page);
    await page.getByRole('button', { name: '态势板 (Board)' }).click();
    await page.getByTestId('board-history-btn').click();
    const drawer = page.getByTestId('history-drawer');
    await drawer.waitFor();
    await drawer.getByTestId('doc-diff-view').waitFor();
    assert.match(await drawer.getByTestId('doc-diff-view').innerText(), /补充消融实验/);
    assert.equal(boardHistoryRequests, 1);

    // 切到「原文预览」后触发父组件重渲染（runner_status SSE），HistoryDrawer 不应重载列表或重置当前 Tab
    const previewTab = drawer.getByRole('tab', { name: '原文预览' });
    await previewTab.click();
    await drawer.getByText('基线实验').waitFor();
    await runnerPost('runner/poll', {
      agentId: 'cloud-research',
      timeoutMs: 0,
      runnerInfo: {
        routes: [{ id: DEFAULT_ASSISTANT_ROUTE, cli: 'opencode', model: 'deepseek/deepseek-flash', effort: 'high', label: 'DeepSeek V4 Flash · high', provider: 'OpenCode', default: true, verified: true, available: true }],
        quotas: { summary: 'rerender-check' },
      },
    });
    await page.waitForTimeout(200);
    assert.equal(await previewTab.getAttribute('aria-selected'), 'true');
    assert.equal(boardHistoryRequests, 1);
    page.off('request', onReq);

    // 点击「恢复到此版本」->「确认恢复」将 ShareBoard 恢复为 v1（写入新 v3）
    await drawer.getByRole('button', { name: '恢复到此版本' }).click();
    await drawer.getByRole('button', { name: '确认恢复' }).click();
    await drawer.waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#assistant-board-input').inputValue(), '科研目标 v1\n基线实验');
    assert.equal(world.vault.readDecrypted('assistant_shareboard_cloud-research.json').text, '科研目标 v1\n基线实验');
    assert.equal(world.vault.getMeta('assistant_shareboard_cloud-research.json').version, 3);

    // 5. 切到「私有设定 (SystemContext)」Tab：编辑 v1 -> v2 并通过 HistoryDrawer 查看 Diff 与一键回滚到 v1
    await page.getByTestId('board-tab-sysctx').click();
    await page.locator('#assistant-board-input').fill('设定 v1：仅用中文回复');
    await page.locator('#assistant-board-summary-input').fill('初版私有设定');
    await page.getByRole('button', { name: '保存私有设定' }).click();
    await page.locator('.assistant-board-modal').waitFor({ state: 'hidden' });

    await settings(page);
    await page.getByRole('button', { name: '态势板 (Board)' }).click();
    await page.getByTestId('board-tab-sysctx').click();
    await page.locator('#assistant-board-input').fill('设定 v2：改用英文并输出公式');
    await page.locator('#assistant-board-summary-input').fill('改英文设定');
    await page.getByRole('button', { name: '保存私有设定' }).click();
    await page.locator('.assistant-board-modal').waitFor({ state: 'hidden' });

    await settings(page);
    await page.getByRole('button', { name: '态势板 (Board)' }).click();
    await page.getByTestId('board-tab-sysctx').click();
    await page.getByTestId('board-history-btn').click();
    await drawer.waitFor();
    await drawer.getByTestId('doc-diff-view').waitFor();
    assert.match(await drawer.getByTestId('doc-diff-view').innerText(), /改用英文并输出公式/);
    await drawer.getByRole('button', { name: '恢复到此版本' }).click();
    await drawer.getByRole('button', { name: '确认恢复' }).click();
    await drawer.waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#assistant-board-input').inputValue(), '设定 v1：仅用中文回复');
    assert.equal(world.vault.readDecrypted('assistant_sysctx_cloud-research.json').text, '设定 v1：仅用中文回复');
    assert.equal(world.vault.getMeta('assistant_sysctx_cloud-research.json').version, 3);
    await page.getByRole('button', { name: '关闭' }).click();

    // 验证 cloud-main 对话记录毫发无损，严格隔离
    await page.getByTestId('agent-tab-cloud-main').click();
    await page.getByText('主助手专属普通对话').waitFor();
    assert.equal(await page.getByText('科研助手已回复！').count(), 0);

    assert.deepEqual(externalRequests, []);
    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
    await world.close();
  }
});
