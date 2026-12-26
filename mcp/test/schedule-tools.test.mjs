import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import {
  ASSISTANT_INSTRUCTIONS,
  ASSISTANT_SCHEDULES_KEY,
  SCHEDULE_ID_RE,
} from '../index.mjs';
import { startWorld } from './fakes.mjs';

const FIXED_NOW_MS = Date.parse('2026-12-26T05:00:00.000Z');
let w;

beforeEach(async () => {
  w = await startWorld({ now: () => FIXED_NOW_MS });
});
afterEach(() => w.close());

test('tools/list 暴露 4 个计划任务工具与安全注解，静态 Token 模式自动隐藏，instructions 禁止本地定时工具', async () => {
  const res = await w.rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(res.status, 200);
  const byName = new Map(res.body.result.tools.map((t) => [t.name, t]));

  assert.ok(byName.has('visuhive_schedule_list'));
  assert.equal(byName.get('visuhive_schedule_list').annotations.readOnlyHint, true);
  assert.equal(byName.get('visuhive_schedule_list').annotations.destructiveHint, false);

  for (const name of ['visuhive_schedule_create', 'visuhive_schedule_update']) {
    assert.ok(byName.has(name), `应暴露 ${name}`);
    assert.equal(byName.get(name).annotations.readOnlyHint, false);
    assert.equal(byName.get(name).annotations.destructiveHint, false);
  }

  assert.ok(byName.has('visuhive_schedule_delete'));
  assert.equal(byName.get('visuhive_schedule_delete').annotations.readOnlyHint, false);
  assert.equal(byName.get('visuhive_schedule_delete').annotations.destructiveHint, true);

  assert.match(ASSISTANT_INSTRUCTIONS, /visuhive_schedule_create/);
  assert.match(ASSISTANT_INSTRUCTIONS, /https:\/\/visuhive\.com\/ai-desk\/schedules/);
  assert.match(ASSISTANT_INSTRUCTIONS, /严禁使用 CLI 自带的本地定时/);

  const staticRes = await w.rpc(
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { key: w.staticToken, route: 'assistant' },
  );
  const staticNames = staticRes.body.result.tools.map((t) => t.name);
  for (const name of [
    'visuhive_schedule_list',
    'visuhive_schedule_create',
    'visuhive_schedule_update',
    'visuhive_schedule_delete',
  ]) {
    assert.ok(!staticNames.includes(name), `静态 Token 模式不应暴露 ${name}`);
  }
});

test('visuhive_schedule_* 全流程 CRUD：创建 once/cron/interval、列表筛选、更新重算 nextRunAt、取消与删除及 409 重试', async () => {
  // 1. 空列表
  const empty = await w.call('visuhive_schedule_list', {});
  assert.equal(empty.isError, false);
  assert.match(empty.text, /计划任务表当前为空/);
  assert.match(empty.text, /https:\/\/visuhive\.com\/ai-desk\/schedules/);

  // 2. 创建 cron 任务（默认 Asia/Tokyo）
  const c1 = await w.call('visuhive_schedule_create', {
    title: '每日晨会汇报',
    triggerType: 'cron',
    cron: '0 9 * * *',
    prompt: '请帮我汇总今日重点任务与会议安排',
  });
  assert.equal(c1.isError, false);
  assert.match(c1.text, /https:\/\/visuhive\.com\/ai-desk\/schedules/);
  const id1Match = /id=(sched_[a-z0-9_-]+)/.exec(c1.text);
  assert.ok(id1Match);
  const id1 = id1Match[1];
  assert.ok(SCHEDULE_ID_RE.test(id1));

  // 3. 创建 once 任务（无偏移本地时间按 Asia/Tokyo 解释）
  const c2 = await w.call('visuhive_schedule_create', {
    title: '下午三点喝水提醒',
    triggerType: 'once',
    at: '2026-12-27 15:00',
    tz: 'Asia/Tokyo',
    prompt: '提醒我站起来活动并喝水',
    route: 'opencode:deepseek/deepseek-flash',
  });
  assert.equal(c2.isError, false);
  const id2 = /id=(sched_[a-z0-9_-]+)/.exec(c2.text)[1];

  // 4. 创建 interval 任务
  const c3 = await w.call('visuhive_schedule_create', {
    title: '服务器健康巡检',
    triggerType: 'interval',
    intervalMinutes: 30,
    prompt: '检查服务状态',
  });
  assert.equal(c3.isError, false);
  const id3 = /id=(sched_[a-z0-9_-]+)/.exec(c3.text)[1];

  // 验证 Vault 持久化内容与 nextRunAt
  const stored = w.vault.read(ASSISTANT_SCHEDULES_KEY);
  assert.equal(stored.version, 1);
  assert.equal(stored.items.length, 3);
  const it1 = stored.items.find((i) => i.id === id1);
  const it2 = stored.items.find((i) => i.id === id2);
  const it3 = stored.items.find((i) => i.id === id3);
  assert.equal(it1.source, 'agent');
  assert.equal(it1.nextRunAt, '2026-12-27T00:00:00.000Z'); // 2026-12-27 09:00 JST
  assert.equal(it2.nextRunAt, '2026-12-27T06:00:00.000Z'); // 2026-12-27 15:00 JST
  assert.equal(it2.route, 'opencode:deepseek/deepseek-flash');
  assert.equal(it3.nextRunAt, '2026-12-26T05:30:00.000Z'); // +30m from 05:00Z

  // 5. 更新任务：暂停 id1 -> nextRunAt 置 null；然后恢复并改 cron -> 重算 nextRunAt
  const paused = await w.call('visuhive_schedule_update', {
    id: id1,
    status: 'paused',
  });
  assert.equal(paused.isError, false);
  assert.equal(w.vault.read(ASSISTANT_SCHEDULES_KEY).items.find((i) => i.id === id1).nextRunAt, null);

  // 列表按 status 过滤
  const onlyPaused = await w.call('visuhive_schedule_list', { status: 'paused' });
  assert.equal(onlyPaused.isError, false);
  assert.match(onlyPaused.text, new RegExp(id1));
  assert.doesNotMatch(onlyPaused.text, new RegExp(id2));

  // 模拟 409 并发冲突自动重试
  let injectedConflict = false;
  w.vault.beforePut = (key) => {
    if (key === ASSISTANT_SCHEDULES_KEY && !injectedConflict) {
      injectedConflict = true;
      const cur = w.vault.read(ASSISTANT_SCHEDULES_KEY);
      w.vault.seed(ASSISTANT_SCHEDULES_KEY, cur);
    }
  };
  const resumed = await w.call('visuhive_schedule_update', {
    id: id1,
    status: 'active',
    cron: '30 10 * * *',
    title: '每日 10:30 汇报',
  });
  assert.equal(resumed.isError, false);
  assert.equal(injectedConflict, true);
  const afterResume = w.vault.read(ASSISTANT_SCHEDULES_KEY).items.find((i) => i.id === id1);
  assert.equal(afterResume.title, '每日 10:30 汇报');
  assert.equal(afterResume.status, 'active');
  assert.equal(afterResume.nextRunAt, '2026-12-27T01:30:00.000Z');

  // 6. cancel=true 软取消 vs 物理删除
  const cancelled = await w.call('visuhive_schedule_delete', { id: id2, cancel: true });
  assert.equal(cancelled.isError, false);
  assert.match(cancelled.text, /已取消计划任务/);
  const afterCancel = w.vault.read(ASSISTANT_SCHEDULES_KEY).items.find((i) => i.id === id2);
  assert.equal(afterCancel.status, 'cancelled');
  assert.equal(afterCancel.nextRunAt, null);

  const deleted = await w.call('visuhive_schedule_delete', { id: id3 });
  assert.equal(deleted.isError, false);
  assert.match(deleted.text, /已删除计划任务/);
  assert.equal(w.vault.read(ASSISTANT_SCHEDULES_KEY).items.some((i) => i.id === id3), false);
});

test('visuhive_schedule_* 参数校验拦截非法 Cron / 时区 / 间隔 / ID', async () => {
  const badCron = await w.call('visuhive_schedule_create', {
    title: '错误 Cron',
    triggerType: 'cron',
    cron: '99 9 * * *',
    prompt: 'test',
  });
  assert.equal(badCron.isError, true);
  assert.match(badCron.text, /无效的 5 段 Cron/);

  const badTz = await w.call('visuhive_schedule_create', {
    title: '错误时区',
    triggerType: 'interval',
    intervalMinutes: 10,
    tz: 'Mars/Olympus',
    prompt: 'test',
  });
  assert.equal(badTz.isError, true);
  assert.match(badTz.text, /无效的 IANA 时区/);

  const badInterval = await w.call('visuhive_schedule_create', {
    title: '错误间隔',
    triggerType: 'interval',
    intervalMinutes: 0,
    prompt: 'test',
  });
  assert.equal(badInterval.isError, true);
  assert.match(badInterval.text, /intervalMinutes/);

  const badId = await w.call('visuhive_schedule_delete', { id: 'notebook.json' });
  assert.equal(badId.isError, true);
  assert.match(badId.text, /非法的计划任务 id/);
});
