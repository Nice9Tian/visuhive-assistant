/** Versioned authoritative snapshots shared by HTTP and SSE. */
export function connectDecisions({ view, call, on, onError = () => {} }) {
  let epoch = null, revision = -1, disposed = false, sequence = 0, connected = true;
  const retired = new Set();
  const available = value => view.setAvailable?.(value);
  available(false);
  function apply(payload) {
    if (disposed || !payload || typeof payload.epoch !== 'string' || !payload.epoch || !Number.isSafeInteger(payload.revision) || payload.revision < 0 || !Array.isArray(payload.requests)) return false;
    if (retired.has(payload.epoch)) return false;
    if (payload.epoch === epoch && payload.revision < revision) return false;
    if (payload.epoch !== epoch) {
      if (epoch) retired.add(epoch);
      epoch = payload.epoch; revision = -1;
    }
    if (payload.revision > revision) {
      revision = payload.revision;
      view.setRequests(payload.requests);
    }
    if (connected) available(true);
    return true;
  }
  async function refresh() {
    const ticket = ++sequence, startedEpoch = epoch;
    try {
      const payload = await call('decision_snapshot');
      if (disposed || ticket !== sequence) return false;
      // A request issued before a live epoch transition cannot roll it back.
      if (startedEpoch !== epoch && epoch !== null && payload?.epoch !== epoch) return false;
      return apply(payload);
    } catch (error) {
      if (!disposed && ticket === sequence) onError(error);
      return false;
    }
  }
  const stops = [
    on('decision_requests', apply),
    on('api_connection', state => {
      connected = state?.connected === true;
      available(false);
      if (connected) void refresh();
      else sequence++; // In-flight HTTP from the lost connection is no longer authoritative.
    }),
  ];
  const ready = refresh();
  return {
    ready, refresh,
    async respond({ requestId, optionId }) {
      if (disposed || !connected) throw new Error('连接已断开，请稍后重试');
      const result = await call('decision_respond', { request_id: requestId, option_id: optionId });
      // The response can precede, follow, or replace the SSE event. Always reconcile.
      await refresh();
      return result;
    },
    dispose() { disposed = true; sequence++; for (const stop of stops) stop?.(); },
  };
}
