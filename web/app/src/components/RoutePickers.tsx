import { LEGACY_ASSISTANT_ROUTES, isRetiredAssistantRoute } from '@visuhive/assistant';
import type { AssistantMessage, AssistantRouteInfo } from '../types.ts';
import { Action, Icon, Menu } from './Desk.tsx';

const names: Record<string, string> = { codex: 'Codex', claude: 'Claude Code', agy: 'agy', opencode: 'OpenCode' };
const levels: Record<string, string> = { none: '关闭', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高', ultra: 'Ultra', persistent: 'Persistent' };

// Existing agy routes encode the level in the model itself. A bare route
// never implies extra choices; custom runners can advertise explicit levels.
function describe(r: AssistantRouteInfo) {
  const suffix = r.cli === 'agy' ? /-(low|medium|high|xhigh|max)$/i.exec(r.model)?.[1] : undefined;
  const effort = (r.effort || suffix || '').toLowerCase();
  const label = r.label.replace(/\s*\((?:agy CLI|OpenCode|Claude Code|Codex|OpenAI Codex CLI)\)$/i, '');
  // The full label (including CLI and effort) is used by schedules and status.
  // Only strip a recorded level, never an arbitrary part of a model's name.
  const tag = ` · ${effort}`;
  const model = effort && label.toLowerCase().endsWith(tag) ? label.slice(0, -tag.length)
    : suffix ? label.replace(/\s+(low|medium|high|xhigh|max)$/i, '') : label;
  const base = suffix ? r.model.slice(0, -(suffix.length + 1)) : r.model;
  return { ...r, group: base || r.id, cliName: Object.hasOwn(names, r.cli) ? names[r.cli] : r.cli, name: model || base || r.id,
    effort, level: Object.hasOwn(levels, effort) ? levels[effort] : effort || '默认' };
}

export function selectable(routes: AssistantRouteInfo[]) {
  return routes.filter(r => !isRetiredAssistantRoute(r) && r.available !== false);
}

export function RoutePickers({ choices, selected, disabled, onChange }: {
  choices: AssistantRouteInfo[]; selected?: AssistantRouteInfo; disabled: boolean;
  onChange: (id: string) => void;
}) {
  const all = choices.filter(r => !isRetiredAssistantRoute(r)).map(describe);
  const current = selected && describe(selected);
  const models = all.filter(r => r.cli === current?.cli);
  const efforts = models.filter(r => r.group === current?.group);
  const pick = (pool: typeof all) => {
    const enabled = pool.filter(r => r.available !== false);
    return enabled.find(r => r.id === current?.id) ?? enabled.find(r => r.effort === current?.effort)
      ?? enabled.find(r => r.default) ?? (current?.effort ? enabled.find(r => r.effort === 'high') : undefined)
      ?? enabled[0] ?? pool[0]!;
  };
  const groups = (pool: typeof all, field: 'cli' | 'group') => [...new Set(pool.map(r => r[field]))]
    .map(key => pick(pool.filter(r => r[field] === key)));
  const menus = [
    { id: 'cli', label: '运行器 CLI', icon: 'terminal', key: 'cliName', options: groups(all, 'cli') },
    { id: 'model', label: '选择模型', icon: 'modelIcon', key: 'name', options: groups(models, 'group') },
    { id: 'effort', label: '思考强度', icon: 'intensity', key: 'level', options: efforts },
  ] as const;
  return <div className="wrap controls" data-route={selected?.id}>
    {menus.map(({ id, label, key, icon, options }) => {
      const value = current?.[key] || '不可用';
      return <Menu key={id} id={id} label={`${label}：${value}`} icon={icon} className="picker"
        disabled={disabled || !options.length || (id === 'effort' && options.length === 1)}
        trigger={<>{id === 'effort' && <span className="dim">思考强度</span>}<span>{value}</span><Icon name="down"/></>}>
        <div className="menuTitle">{label}</div>
        {options.map(target => <Action key={target.id} icon={icon} selected={target.id === selected?.id}
          disabled={disabled || target.available === false}
          hint={target.available === false ? target.unavailableReason || '暂不可用' : id === 'cli' ? undefined : target.id}
          onClick={() => { if (target.id !== selected?.id) onChange(target.id); }}>{target[key]}</Action>)}
      </Menu>;
    })}
  </div>;
}

export function Source({ message }: { message: AssistantMessage }) {
  // Never relabel stored replies with this session's current runner catalog.
  const { route, routeLabel, routeUnknown, routeLabelOnly } = message;
  const known = message.routeSource ?? LEGACY_ASSISTANT_ROUTES.find(r => r.id === route);
  const prefix = route.split(':')[0] || '';
  const cli = known?.cli ?? (route.includes(':') && Object.hasOwn(names, prefix) ? prefix : '');
  const effort = message.routeSource?.effort ?? (cli && !known ? /#(none|low|medium|high|xhigh|max|ultra|persistent)$/.exec(route)?.[1] : undefined);
  const source = describe({ id: route, label: routeLabel || known?.model || route, provider: '', model: known?.model ?? route, cli, effort });
  const model = routeUnknown ? '来源未记录' : routeLabelOnly ? routeLabel : source.name;
  const runner = !routeUnknown && !routeLabelOnly && cli ? source.cliName : 'CLI 未记录';
  const level = !routeUnknown && !routeLabelOnly && source.level !== '默认' ? source.level : '未记录';
  return <span className="runtime assistant-model-tag" title={routeUnknown || routeLabelOnly ? model : `${route} · ${routeLabel || ''}`}>
    <span className="runner"><Icon name="terminal"/>{runner}</span>·<span className="runtime-model">{model}</span>·
    <span className="strength"><Icon name="intensity"/>{level}</span>
  </span>;
}
