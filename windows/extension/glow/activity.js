// A call is keyed by its host ID, never by a tool name or inferred access.
export class ActivityStore {
  constructor(now = () => performance.now()) {
    this.now = now;
    this.active = new Map();
    this.finished = new Map();
    this.recent = new Map();
    this.uncertain = false;
  }
  valid(event) {
    return event && typeof event.operationId === 'string' && event.operationId.length > 0
      && ['read', 'write', 'use'].includes(event.access) && Array.isArray(event.targetPageIds)
      && event.targetPageIds.every(id => typeof id === 'string');
  }
  event(event) {
    if (!this.valid(event)) return;
    const now = this.now();
    if (event.phase === 'start') {
      if (this.active.has(event.operationId) || this.finished.has(event.operationId)) return;
      this.active.set(event.operationId, { ...event, since: now });
    } else if (event.phase === 'end') {
      if (this.finished.has(event.operationId) && !this.active.has(event.operationId)) return;
      const operation = this.active.get(event.operationId);
      this.active.delete(event.operationId);
      this.finished.set(event.operationId, now);
      // Short completed calls get a finite acknowledgement; failures never look busy.
      if (operation && event.success !== false && now - operation.since < 650) {
        this.recent.set(event.operationId, { ...operation, until: operation.since + 650 });
      } else this.recent.delete(event.operationId);
    }
    this.prune();
  }
  reconcile(operations, replay = []) {
    const next = new Map();
    for (const event of operations) {
      if (!this.valid(event)) continue;
      next.set(event.operationId, { ...event, since: this.active.get(event.operationId)?.since ?? this.now() });
      this.finished.delete(event.operationId);
    }
    this.active = next;
    this.uncertain = false;
    for (const event of replay) this.event(event);
    this.prune();
  }
  disconnected() {
    this.uncertain = true;
    this.recent.clear();
  }
  prune() {
    const now = this.now();
    for (const [id, op] of this.recent) if (op.until <= now) this.recent.delete(id);
    for (const [id, at] of this.finished) if (now - at > 60000) this.finished.delete(id);
  }
  pages(settings) {
    this.prune();
    const pages = new Map();
    if (!settings.enabled) return pages;
    for (const op of [...this.active.values(), ...this.recent.values()]) {
      if (settings.excludedTools.includes(op.name)) continue;
      for (const id of op.targetPageIds) {
        if (settings.excludedPages.includes(id)) continue;
        if (!pages.has(id)) pages.set(id, { read: false, write: false, use: false, completed: true, uncertain: this.uncertain, agents: new Set(), tools: new Set() });
        const page = pages.get(id);
        if (this.active.has(op.operationId)) page.completed = false;
        page[op.access] = true;
        page.agents.add(op.agentId || 'external-mcp');
        page.tools.add(op.name || '未命名操作');
      }
    }
    return pages;
  }
}
