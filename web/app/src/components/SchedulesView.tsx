import { useCallback, useMemo, useState } from 'react';
import {
  DEFAULT_SCHEDULE_TZ,
  MAX_SCHEDULE_INTERVAL_MINUTES,
  MAX_SCHEDULE_PROMPT_CHARS,
  MAX_SCHEDULE_TITLE_CHARS,
  computeNextScheduleRunAt,
  getAssistantRouteLabel,
  parseCronExpression,
} from '@visuhive/assistant';
import {
  ApiError,
  NotLoggedInError,
  createAssistantSchedule,
  deleteAssistantSchedule,
  formatUpdatedAt,
  runAssistantScheduleNow,
  updateAssistantSchedule,
} from '../api.ts';
import type {
  AssistantMessage,
  AssistantRouteInfo,
  AssistantScheduleItem,
  AssistantScheduleStatus,
  AssistantScheduleTriggerType,
} from '../types.ts';

interface SchedulesViewProps {
  agentId?: string;
  schedules: AssistantScheduleItem[];
  loading: boolean;
  csrfToken: string;
  header: React.ReactNode;
  routes: AssistantRouteInfo[];
  statusMessage: string | null;
  onBackToChat: () => void;
  onRefresh: () => Promise<void>;
  onSchedulesChange: (next: AssistantScheduleItem[]) => void;
  onTurnTriggered: (userMessage: AssistantMessage, assistantMessage: AssistantMessage) => void;
  onFlashStatus: (msg: string) => void;
}

interface ScheduleFormState {
  title: string;
  triggerType: AssistantScheduleTriggerType;
  at: string;
  cron: string;
  intervalMinutes: string;
  tz: string;
  prompt: string;
  route: string;
}

const COMMON_TIMEZONES = [
  'Asia/Tokyo',
  'Asia/Shanghai',
  'UTC',
  'America/New_York',
  'America/Los_Angeles',
  'Europe/London',
];

const STATUS_META: Record<AssistantScheduleStatus, { label: string; tone: string }> = {
  active: { label: '待触发', tone: 'active' },
  paused: { label: '已暂停', tone: 'paused' },
  done: { label: '已完成', tone: 'done' },
  failed: { label: '失败', tone: 'failed' },
  cancelled: { label: '已取消', tone: 'cancelled' },
};

const FILTER_OPTIONS: Array<{ value: 'all' | AssistantScheduleStatus; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'active', label: '待触发' },
  { value: 'paused', label: '已暂停' },
  { value: 'done', label: '已完成' },
  { value: 'failed', label: '失败' },
  { value: 'cancelled', label: '已取消' },
];

function formatDateTimeInTz(iso: string | null | undefined, tz: string): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  try {
    const formatter = new Intl.DateTimeFormat('zh-CN', {
      timeZone: tz || DEFAULT_SCHEDULE_TZ,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      timeZoneName: 'short',
    });
    const parts = formatter.formatToParts(new Date(ms));
    const map = new Map(parts.map((p) => [p.type, p.value]));
    const y = map.get('year') ?? '';
    const m = map.get('month') ?? '';
    const d = map.get('day') ?? '';
    const hh = map.get('hour') ?? '';
    const mm = map.get('minute') ?? '';
    const tzName = map.get('timeZoneName') ?? tz;
    if (y && m && d && hh && mm) {
      return `${y}-${m}-${d} ${hh}:${mm} ${tzName}`.trim();
    }
    return formatter.format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  }
}

function isoToLocalInputValue(isoOrAt: string | null | undefined, tz: string): string {
  if (!isoOrAt) return '';
  const trimmed = isoOrAt.trim();
  if (/^\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}/.test(trimmed) && !/(?:[Zz]|[+-]\d{2}(?::?\d{2})?)$/.test(trimmed)) {
    return trimmed.replace(' ', 'T').slice(0, 16);
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return '';
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz || DEFAULT_SCHEDULE_TZ,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    const parts = formatter.formatToParts(new Date(ms));
    const map = new Map(parts.map((p) => [p.type, p.value]));
    const y = map.get('year');
    const m = map.get('month');
    const d = map.get('day');
    const hh = map.get('hour');
    const mm = map.get('minute');
    if (y && m && d && hh && mm) {
      return `${y}-${m}-${d}T${hh}:${mm}`;
    }
  } catch {
    // fallback below
  }
  return new Date(ms).toISOString().slice(0, 16);
}

function buildDefaultOnceInput(tz: string): string {
  return isoToLocalInputValue(new Date(Date.now() + 30 * 60_000).toISOString(), tz);
}

function formatTriggerSummary(item: AssistantScheduleItem): { rule: string; next: string } {
  const tz = item.tz || DEFAULT_SCHEDULE_TZ;
  if (item.triggerType === 'once') {
    const resolvedIso =
      item.nextRunAt
      || (item.at ? computeNextScheduleRunAt({ triggerType: 'once', at: item.at, tz }) : null);
    const displayTime = resolvedIso ? formatDateTimeInTz(resolvedIso, tz) : (item.at || '—');
    return {
      rule: `一次性 · ${displayTime}`,
      next: item.status === 'active' && item.nextRunAt
        ? `下次 ${formatDateTimeInTz(item.nextRunAt, tz)}`
        : (item.status === 'done' ? '已执行完毕' : '未计划'),
    };
  }
  if (item.triggerType === 'cron') {
    return {
      rule: `Cron (${item.cron || '-'})`,
      next: item.status === 'active' && item.nextRunAt
        ? `下次 ${formatDateTimeInTz(item.nextRunAt, tz)}`
        : '已暂停/停止',
    };
  }
  return {
    rule: `每 ${item.intervalMinutes ?? '-'} 分钟`,
    next: item.status === 'active' && item.nextRunAt
      ? `下次 ${formatDateTimeInTz(item.nextRunAt, tz)}`
      : '已暂停/停止',
  };
}

function formatSourceLabel(source: string): string {
  const clean = String(source || '').trim().toLowerCase();
  if (clean === 'user') return '用户';
  if (clean === 'agent') return 'Agent';
  if (clean === 'migrated:opencode') return 'OpenCode 迁移';
  if (clean === 'migrated:agy') return 'AGY 迁移';
  if (clean.startsWith('migrated:')) return `${source.slice('migrated:'.length)} 迁移`;
  return source || '用户';
}

function sortSchedulesForDisplay(items: readonly AssistantScheduleItem[]): AssistantScheduleItem[] {
  const statusWeight: Record<AssistantScheduleStatus, number> = {
    active: 0,
    paused: 1,
    failed: 2,
    done: 3,
    cancelled: 4,
  };
  return [...items].sort((a, b) => {
    const sw = (statusWeight[a.status] ?? 9) - (statusWeight[b.status] ?? 9);
    if (sw !== 0) return sw;
    if (a.status === 'active' && b.status === 'active') {
      const na = a.nextRunAt ? Date.parse(a.nextRunAt) : Number.MAX_SAFE_INTEGER;
      const nb = b.nextRunAt ? Date.parse(b.nextRunAt) : Number.MAX_SAFE_INTEGER;
      if (na !== nb) return na - nb;
    }
    const ua = Date.parse(a.updatedAt || a.createdAt || '') || 0;
    const ub = Date.parse(b.updatedAt || b.createdAt || '') || 0;
    return ub - ua;
  });
}

function createEmptyForm(): ScheduleFormState {
  return {
    title: '',
    triggerType: 'once',
    at: buildDefaultOnceInput(DEFAULT_SCHEDULE_TZ),
    cron: '0 9 * * *',
    intervalMinutes: '30',
    tz: DEFAULT_SCHEDULE_TZ,
    prompt: '',
    route: '',
  };
}

function itemToForm(item: AssistantScheduleItem): ScheduleFormState {
  const tz = item.tz || DEFAULT_SCHEDULE_TZ;
  return {
    title: item.title,
    triggerType: item.triggerType,
    at: item.triggerType === 'once'
      ? (isoToLocalInputValue(item.nextRunAt || item.at, tz) || buildDefaultOnceInput(tz))
      : buildDefaultOnceInput(tz),
    cron: item.cron || '0 9 * * *',
    intervalMinutes: item.intervalMinutes ? String(item.intervalMinutes) : '30',
    tz,
    prompt: item.prompt,
    route: item.route || '',
  };
}

export function SchedulesView({
  agentId,
  schedules,
  loading,
  csrfToken,
  header, routes,
  statusMessage,
  onBackToChat,
  onRefresh,
  onSchedulesChange,
  onTurnTriggered,
  onFlashStatus,
}: SchedulesViewProps) {
  const [statusFilter, setStatusFilter] = useState<'all' | AssistantScheduleStatus>('all');
  const [refreshing, setRefreshing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [editingItem, setEditingItem] = useState<AssistantScheduleItem | null>(null);
  const [form, setForm] = useState<ScheduleFormState>(createEmptyForm);
  const [formSaving, setFormSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [deletingItem, setDeletingItem] = useState<AssistantScheduleItem | null>(null);
  const [deleting, setDeleting] = useState(false);

  const sortedSchedules = useMemo(() => sortSchedulesForDisplay(schedules), [schedules]);
  const activeCount = useMemo(
    () => schedules.filter((s) => s.status === 'active').length,
    [schedules],
  );
  const filteredSchedules = useMemo(() => {
    if (statusFilter === 'all') return sortedSchedules;
    return sortedSchedules.filter((s) => s.status === statusFilter);
  }, [sortedSchedules, statusFilter]);

  const handleRefreshClick = useCallback(async () => {
    if (refreshing) return;
    setRefreshing(true);
    setActionError(null);
    try {
      await onRefresh();
      onFlashStatus('已刷新计划任务');
    } catch (err) {
      if (err instanceof NotLoggedInError) return;
      setActionError(err instanceof ApiError ? err.message : '刷新失败，请重试。');
    } finally {
      setRefreshing(false);
    }
  }, [onFlashStatus, onRefresh, refreshing]);

  const openCreateModal = useCallback(() => {
    setEditingItem(null);
    setForm(createEmptyForm());
    setFormError(null);
    setFormOpen(true);
  }, []);

  const openEditModal = useCallback((item: AssistantScheduleItem) => {
    setEditingItem(item);
    setForm(itemToForm(item));
    setFormError(null);
    setFormOpen(true);
  }, []);

  const handleSubmitForm = useCallback(async () => {
    if (formSaving) return;
    const title = form.title.trim();
    const prompt = form.prompt.trim();
    const tz = form.tz.trim() || DEFAULT_SCHEDULE_TZ;
    if (!title) {
      setFormError('请填写任务标题。');
      return;
    }
    if (!prompt) {
      setFormError('请填写到点执行指令（Prompt）。');
      return;
    }

    let at: string | null = null;
    let cron: string | null = null;
    let intervalMinutes: number | null = null;

    if (form.triggerType === 'once') {
      if (!form.at.trim()) {
        setFormError('请选择一次性触发时间。');
        return;
      }
      at = form.at.trim();
    } else if (form.triggerType === 'cron') {
      const cleanCron = form.cron.trim().replace(/\s+/g, ' ');
      if (!parseCronExpression(cleanCron)) {
        setFormError('Cron 表达式格式有误，请使用标准 5 段格式（分 时 日 月 周），例如 0 9 * * *。');
        return;
      }
      cron = cleanCron;
    } else {
      const n = Number(form.intervalMinutes);
      if (!Number.isInteger(n) || n < 1 || n > MAX_SCHEDULE_INTERVAL_MINUTES) {
        setFormError(`间隔分钟数必须为 1 ~ ${MAX_SCHEDULE_INTERVAL_MINUTES} 的整数。`);
        return;
      }
      intervalMinutes = n;
    }

    setFormSaving(true);
    setFormError(null);
    try {
      if (editingItem) {
        const res = await updateAssistantSchedule(editingItem.id, {
          agentId,
          title,
          triggerType: form.triggerType,
          at,
          cron,
          intervalMinutes,
          tz,
          prompt,
          route: form.route.trim() || null,
          csrfToken,
        });
        onSchedulesChange(res.schedules);
        setFormOpen(false);
        onFlashStatus('已更新计划任务');
      } else {
        const res = await createAssistantSchedule({
          agentId,
          title,
          triggerType: form.triggerType,
          at,
          cron,
          intervalMinutes,
          tz,
          prompt,
          route: form.route.trim() || null,
          csrfToken,
        });
        onSchedulesChange(res.schedules);
        setFormOpen(false);
        onFlashStatus('已新建计划任务');
      }
    } catch (err) {
      if (err instanceof NotLoggedInError) return;
      setFormError(err instanceof ApiError ? err.message : '保存计划任务失败，请重试。');
    } finally {
      setFormSaving(false);
    }
  }, [agentId, csrfToken, editingItem, form, formSaving, onFlashStatus, onSchedulesChange]);

  const handleTogglePause = useCallback(
    async (item: AssistantScheduleItem) => {
      if (busyId) return;
      const nextStatus: AssistantScheduleStatus = item.status === 'active' ? 'paused' : 'active';
      setBusyId(item.id);
      setActionError(null);
      try {
        const res = await updateAssistantSchedule(item.id, {
          agentId,
          status: nextStatus,
          csrfToken,
        });
        onSchedulesChange(res.schedules);
        onFlashStatus(nextStatus === 'paused' ? `已暂停「${item.title}」` : `已恢复「${item.title}」`);
      } catch (err) {
        if (err instanceof NotLoggedInError) return;
        setActionError(err instanceof ApiError ? err.message : '更新状态失败，请重试。');
      } finally {
        setBusyId(null);
      }
    },
    [agentId, busyId, csrfToken, onFlashStatus, onSchedulesChange],
  );

  const handleRunNow = useCallback(
    async (item: AssistantScheduleItem) => {
      if (busyId) return;
      setBusyId(item.id);
      setActionError(null);
      try {
        const res = await runAssistantScheduleNow(item.id, { agentId, csrfToken });
        onTurnTriggered(res.userMessage, res.assistantMessage);
        onSchedulesChange(
          schedules.map((s) => (s.id === res.schedule.id ? res.schedule : s)),
        );
        onFlashStatus(`已立即触发「${item.title}」，可返回对话查看执行`);
      } catch (err) {
        if (err instanceof NotLoggedInError) return;
        setActionError(err instanceof ApiError ? err.message : '立即执行失败，请重试。');
      } finally {
        setBusyId(null);
      }
    },
    [agentId, busyId, csrfToken, onFlashStatus, onSchedulesChange, onTurnTriggered, schedules],
  );

  const handleConfirmDelete = useCallback(async () => {
    if (!deletingItem || deleting) return;
    setDeleting(true);
    setActionError(null);
    try {
      const res = await deleteAssistantSchedule(deletingItem.id, { agentId, csrfToken });
      onSchedulesChange(res.schedules);
      onFlashStatus(`已删除「${deletingItem.title}」`);
      setDeletingItem(null);
    } catch (err) {
      if (err instanceof NotLoggedInError) return;
      setActionError(err instanceof ApiError ? err.message : '删除失败，请重试。');
      setDeletingItem(null);
    } finally {
      setDeleting(false);
    }
  }, [agentId, csrfToken, deleting, deletingItem, onFlashStatus, onSchedulesChange]);

  return (
    <div className="page-shell assistant-shell schedules-shell" data-testid="schedules-view">
      {header}
      <div className="schedules-topbar">
        <div className="schedules-topbar__row">
          <div className="schedules-topbar__left">
            <button
              type="button"
              className="btn btn--ghost btn--xs"
              data-testid="schedules-back-btn"
              onClick={onBackToChat}
            >
              ← 返回对话
            </button>
            <h1 className="schedules-topbar__title">计划任务</h1>
            <span className="version-pill" data-testid="schedules-active-count">
              待触发 {activeCount}
            </span>
            {statusMessage && <span className="status-pill">{statusMessage}</span>}
          </div>

          <div className="schedules-topbar__actions">
            <button
              type="button"
              className="btn btn--ghost btn--xs"
              disabled={refreshing}
              onClick={() => void handleRefreshClick()}
            >
              {refreshing ? '刷新中…' : '刷新'}
            </button>
            <button
              type="button"
              className="btn btn--primary btn--xs"
              data-testid="schedules-create-btn"
              onClick={openCreateModal}
            >
              + 新建计划任务
            </button>
          </div>
        </div>

        {schedules.length > 0 && (
          <div className="schedules-filter-bar" role="tablist" aria-label="按状态筛选计划任务">
            {FILTER_OPTIONS.map((opt) => {
              const count = opt.value === 'all'
                ? schedules.length
                : schedules.filter((s) => s.status === opt.value).length;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="tab"
                  aria-selected={statusFilter === opt.value}
                  className={`schedules-filter-chip${statusFilter === opt.value ? ' is-active' : ''}`}
                  onClick={() => setStatusFilter(opt.value)}
                >
                  <span>{opt.label}</span>
                  <span className="schedules-filter-chip__count">{count}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div className="schedules-body">
        <div className="schedules-body__inner">
          {actionError && (
            <div className="alert-banner alert-banner--error" role="alert">
              <span>{actionError}</span>
              <button
                type="button"
                className="btn btn--ghost btn--xs"
                onClick={() => setActionError(null)}
              >
                关闭
              </button>
            </div>
          )}

          {loading ? (
            <div className="skeleton-list" aria-label="正在加载计划任务">
              <div className="skeleton-card" />
              <div className="skeleton-card skeleton-card--tall" />
            </div>
          ) : schedules.length === 0 ? (
            <div className="empty-card empty-card--center schedules-empty">
              <p className="empty-card__title">暂无计划任务</p>
              <p className="empty-card__desc">
                支持一次性提醒、5 段 Cron 周期任务与固定间隔巡检。到点将自动唤醒 Assistant 并将结果回推到对话流中。
              </p>
              <button
                type="button"
                className="btn btn--primary btn--compact"
                onClick={openCreateModal}
              >
                + 新建第一条计划任务
              </button>
            </div>
          ) : filteredSchedules.length === 0 ? (
            <div className="empty-card empty-card--center schedules-empty">
              <p className="empty-card__title">当前筛选下没有计划任务</p>
              <button
                type="button"
                className="btn btn--secondary btn--compact"
                onClick={() => setStatusFilter('all')}
              >
                查看全部 ({schedules.length})
              </button>
            </div>
          ) : (
            <div className="schedules-table-wrap">
              <table className="schedules-table" aria-label="计划任务列表">
                <thead>
                  <tr>
                    <th>状态</th>
                    <th>任务</th>
                    <th>触发规则 &amp; 下次触发</th>
                    <th>来源</th>
                    <th>执行记录</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredSchedules.map((item) => {
                    const statusInfo = STATUS_META[item.status] ?? { label: item.status, tone: 'paused' };
                    const triggerInfo = formatTriggerSummary(item);
                    const isBusy = busyId === item.id;
                    const canTogglePause = item.status === 'active' || item.status === 'paused';
                    return (
                      <tr key={item.id} className="schedules-row" data-schedule-id={item.id}>
                        <td className="schedules-cell schedules-cell--status" data-label="状态">
                          <span className={`schedule-status-badge schedule-status-badge--${statusInfo.tone}`}>
                            {statusInfo.label}
                          </span>
                        </td>

                        <td className="schedules-cell schedules-cell--task" data-label="任务">
                          <div className="schedules-task-title">{item.title}</div>
                          <div className="schedules-task-prompt" title={item.prompt}>
                            {item.prompt}
                          </div>
                          {item.route && (
                            <div className="schedules-task-route">
                              模型：{getAssistantRouteLabel(item.route, routes)}
                            </div>
                          )}
                        </td>

                        <td className="schedules-cell schedules-cell--trigger" data-label="触发规则">
                          <div className="schedules-trigger-rule">{triggerInfo.rule}</div>
                          <div className="schedules-trigger-next">{triggerInfo.next}</div>
                        </td>

                        <td className="schedules-cell schedules-cell--source" data-label="来源">
                          <span className="schedule-source-pill">{formatSourceLabel(item.source)}</span>
                        </td>

                        <td className="schedules-cell schedules-cell--history" data-label="执行记录">
                          <div className="schedules-history-meta">
                            <span>{item.runCount} 次</span>
                            {item.lastRunAt && (
                              <span>· {formatUpdatedAt(item.lastRunAt)}</span>
                            )}
                            {item.lastStatus && (
                              <span
                                className={`schedule-last-tag schedule-last-tag--${item.lastStatus}`}
                              >
                                {item.lastStatus === 'done' ? '成功' : '失败'}
                              </span>
                            )}
                          </div>
                          {item.lastResult && (
                            <div className="schedules-history-result" title={item.lastResult}>
                              {item.lastResult}
                            </div>
                          )}
                        </td>

                        <td className="schedules-cell schedules-cell--actions" data-label="操作">
                          <div className="schedules-row-actions">
                            <button
                              type="button"
                              className="btn btn--secondary btn--xs"
                              disabled={isBusy}
                              onClick={() => void handleRunNow(item)}
                            >
                              立即执行
                            </button>
                            {canTogglePause && (
                              <button
                                type="button"
                                className="btn btn--ghost btn--xs"
                                disabled={isBusy}
                                onClick={() => void handleTogglePause(item)}
                              >
                                {item.status === 'active' ? '暂停' : '恢复'}
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn btn--ghost btn--xs"
                              disabled={isBusy}
                              onClick={() => openEditModal(item)}
                            >
                              编辑
                            </button>
                            <button
                              type="button"
                              className="btn btn--ghost btn--xs schedules-delete-btn"
                              disabled={isBusy}
                              onClick={() => setDeletingItem(item)}
                            >
                              删除
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      {formOpen && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="schedule-form-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !formSaving) setFormOpen(false);
          }}
        >
          <div className="modal-card schedules-form-modal">
            <h2 id="schedule-form-title" className="modal-card__title">
              {editingItem ? '编辑计划任务' : '新建计划任务'}
            </h2>

            <div className="modal-field">
              <label className="modal-field__label" htmlFor="schedule-title-input">
                标题
              </label>
              <input
                id="schedule-title-input"
                type="text"
                className="modal-input"
                maxLength={MAX_SCHEDULE_TITLE_CHARS}
                placeholder="例如：每日晨会汇报、喝水提醒"
                value={form.title}
                onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))}
              />
            </div>

            <div className="schedules-form-grid">
              <div className="modal-field">
                <label className="modal-field__label" htmlFor="schedule-trigger-type">
                  触发类型
                </label>
                <select
                  id="schedule-trigger-type"
                  className="modal-input"
                  value={form.triggerType}
                  onChange={(e) =>
                    setForm((f) => ({
                      ...f,
                      triggerType: e.target.value as AssistantScheduleTriggerType,
                    }))
                  }
                >
                  <option value="once">一次性 (once)</option>
                  <option value="cron">Cron 表达式 (cron)</option>
                  <option value="interval">间隔分钟 (interval)</option>
                </select>
              </div>

              <div className="modal-field">
                <label className="modal-field__label" htmlFor="schedule-tz-input">
                  时区 (IANA)
                </label>
                <input
                  id="schedule-tz-input"
                  type="text"
                  list="schedule-tz-presets"
                  className="modal-input"
                  placeholder="Asia/Tokyo"
                  value={form.tz}
                  onChange={(e) => setForm((f) => ({ ...f, tz: e.target.value }))}
                />
                <datalist id="schedule-tz-presets">
                  {COMMON_TIMEZONES.map((z) => (
                    <option key={z} value={z} />
                  ))}
                </datalist>
              </div>
            </div>

            {form.triggerType === 'once' && (
              <div className="modal-field">
                <label className="modal-field__label" htmlFor="schedule-at-input">
                  触发时间（按上方时区解释）
                </label>
                <input
                  id="schedule-at-input"
                  type="datetime-local"
                  className="modal-input"
                  value={form.at}
                  onChange={(e) => setForm((f) => ({ ...f, at: e.target.value }))}
                />
              </div>
            )}

            {form.triggerType === 'cron' && (
              <div className="modal-field">
                <label className="modal-field__label" htmlFor="schedule-cron-input">
                  5 段 Cron 表达式（分 时 日 月 周）
                </label>
                <input
                  id="schedule-cron-input"
                  type="text"
                  className="modal-input schedules-mono-input"
                  placeholder="0 9 * * *"
                  value={form.cron}
                  onChange={(e) => setForm((f) => ({ ...f, cron: e.target.value }))}
                />
                <div className="schedules-presets">
                  {[
                    { label: '每天 09:00', expr: '0 9 * * *' },
                    { label: '工作日 09:00', expr: '0 9 * * 1-5' },
                    { label: '每周五 18:00', expr: '0 18 * * 5' },
                    { label: '每小时整点', expr: '0 * * * *' },
                  ].map((p) => (
                    <button
                      key={p.expr}
                      type="button"
                      className="schedules-preset-btn"
                      onClick={() => setForm((f) => ({ ...f, cron: p.expr }))}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {form.triggerType === 'interval' && (
              <div className="modal-field">
                <label className="modal-field__label" htmlFor="schedule-interval-input">
                  间隔分钟数（1 ~ {MAX_SCHEDULE_INTERVAL_MINUTES}）
                </label>
                <input
                  id="schedule-interval-input"
                  type="number"
                  min={1}
                  max={MAX_SCHEDULE_INTERVAL_MINUTES}
                  step={1}
                  className="modal-input"
                  value={form.intervalMinutes}
                  onChange={(e) => setForm((f) => ({ ...f, intervalMinutes: e.target.value }))}
                />
                <div className="schedules-presets">
                  {[15, 30, 60, 180].map((m) => (
                    <button
                      key={m}
                      type="button"
                      className="schedules-preset-btn"
                      onClick={() => setForm((f) => ({ ...f, intervalMinutes: String(m) }))}
                    >
                      每 {m} 分钟
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="modal-field">
              <label className="modal-field__label" htmlFor="schedule-prompt-input">
                到点执行指令（Prompt）
              </label>
              <textarea
                id="schedule-prompt-input"
                className="modal-textarea"
                rows={4}
                maxLength={MAX_SCHEDULE_PROMPT_CHARS}
                placeholder="例如：帮我查看今天计划表里的待办项并列出前三优先级"
                value={form.prompt}
                onChange={(e) => setForm((f) => ({ ...f, prompt: e.target.value }))}
              />
            </div>

            <div className="modal-field">
              <label className="modal-field__label" htmlFor="schedule-route-select">
                模型路由（可选）
              </label>
              <select
                id="schedule-route-select"
                className="modal-input"
                value={form.route}
                onChange={(e) => setForm((f) => ({ ...f, route: e.target.value }))}
              >
                <option value="">跟随当前会话路由</option>
                {form.route && !routes.some(r => r.id === form.route) && (
                  <option value={form.route} disabled>{form.route}（原设置，当前不可选）</option>
                )}
                {routes.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.label}
                  </option>
                ))}
              </select>
            </div>

            {formError && (
              <p className="modal-error" role="alert">
                {formError}
              </p>
            )}

            <div className="modal-card__actions">
              <button
                type="button"
                className="btn btn--secondary"
                disabled={formSaving}
                onClick={() => setFormOpen(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn--primary"
                data-testid="schedule-form-submit"
                disabled={formSaving}
                onClick={() => void handleSubmitForm()}
              >
                {formSaving ? '保存中…' : (editingItem ? '保存修改' : '创建计划任务')}
              </button>
            </div>
          </div>
        </div>
      )}

      {deletingItem && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-schedule-dialog-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !deleting) setDeletingItem(null);
          }}
        >
          <div className="modal-card">
            <h2 id="delete-schedule-dialog-title" className="modal-card__title">
              删除计划任务？
            </h2>
            <p className="modal-card__desc">
              确认删除「{deletingItem.title}」？删除后将不再按计划自动触发。
            </p>
            <div className="modal-card__actions">
              <button
                type="button"
                className="btn btn--secondary"
                disabled={deleting}
                onClick={() => setDeletingItem(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn--danger"
                data-testid="schedule-delete-confirm"
                disabled={deleting}
                onClick={() => void handleConfirmDelete()}
              >
                {deleting ? '删除中…' : '确认删除'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
