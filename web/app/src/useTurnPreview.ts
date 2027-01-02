import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { ApiError, readTurnPreview } from './api.ts';
import type { AssistantMessage, PostAssistantMessageResponse } from './types.ts';

interface Receipt {
  deadline: number;
  monotonicEnd: number;
  controller: AbortController;
  token?: string;
  runId?: string;
  timer?: number;
  tick?: number;
}

interface VisiblePair {
  runId: string;
  userId: string;
  replyId: string;
  question: string;
  fileNames: string[];
  reply?: Awaited<ReturnType<typeof readTurnPreview>>;
}

const ttl = 300_000;
function remaining(ticket: Receipt) {
  return Math.min(ticket.deadline - Date.now(), ticket.monotonicEnd - performance.now());
}

// Ordinary SSE, pagination, and the main message cache always contain placeholders.
// Project these two IDs only at render time; no merging preview data into snapshots.
export function useTurnPreview(csrfToken: string, chat: boolean, agentId?: string) {
  const current = useRef<Receipt | null>(null);
  const [seconds, setSeconds] = useState(0);
  const [pair, setPair] = useState<VisiblePair | null>(null);
  const revoke = useCallback((token: string, scopedAgentId?: string) => {
    void readTurnPreview(csrfToken, token, { agentId: scopedAgentId ?? agentId, hide: true }).catch(() => { /* hard TTL on BFF */ });
  }, [csrfToken, agentId]);
  const hide = useCallback(() => {
    const ticket = current.current;
    current.current = null;
    if (ticket) {
      ticket.controller.abort();
      window.clearTimeout(ticket.timer);
      window.clearInterval(ticket.tick);
      if (ticket.token) revoke(ticket.token);
    }
    setSeconds(0);
    setPair(null);
  }, [revoke]);

  useLayoutEffect(() => {
    const check = () => {
      if (document.hidden || document.visibilityState === 'hidden' || (current.current && remaining(current.current) <= 0)) hide();
    };
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', check);
      document.removeEventListener('visibilitychange', check);
      hide();
    };
  }, [hide, chat, agentId]);

  const begin = useCallback(() => {
    hide();
    const ticket: Receipt = { deadline: Date.now() + ttl, monotonicEnd: performance.now() + ttl, controller: new AbortController() };
    current.current = ticket;
    setSeconds(ttl / 1000);
    ticket.tick = window.setInterval(() => {
      if (ticket !== current.current) return;
      const left = remaining(ticket);
      if (left <= 0) hide();
      else setSeconds(Math.ceil(left / 1000));
    }, 250);
    return ticket;
  }, [hide]);

  const accept = useCallback((ticket: Receipt, result: PostAssistantMessageResponse, question: string, fileNames: string[]) => {
    if (current.current !== ticket) {
      if (result.preview) revoke(result.preview.token);
      return;
    }
    const { preview, runId, userMessage, assistantMessage } = result;
    if (!preview || !userMessage.secret || !assistantMessage.secret || document.hidden) { hide(); return; }
    ticket.token = preview.token;
    ticket.runId = runId;
    ticket.deadline = Math.min(ticket.deadline, Date.now() + preview.remainingMs);
    if (remaining(ticket) <= 0) { hide(); return; }
    setPair({ question, fileNames, runId, userId: userMessage.id, replyId: assistantMessage.id });
    const read = async () => {
      if (ticket !== current.current || !ticket.token) return;
      if (remaining(ticket) <= 0) { hide(); return; }
      try {
        const reply = await readTurnPreview(csrfToken, ticket.token, { agentId, signal: ticket.controller.signal });
        if (ticket !== current.current) return;
        ticket.deadline = Math.min(ticket.deadline, Date.now() + reply.remainingMs);
        if (remaining(ticket) <= 0 || reply.id !== assistantMessage.id || reply.runId !== runId) { hide(); return; }
        setPair(prev => prev?.runId === runId ? { ...prev, reply } : prev);
        if (reply.status === 'pending' || reply.status === 'running') {
          ticket.timer = window.setTimeout(read, reply.status === 'pending' ? 2000 : 750);
        }
      } catch (error) {
        if (ticket !== current.current) return;
        if (error instanceof ApiError && error.status === 0) ticket.timer = window.setTimeout(read, 2500);
        else hide();
      }
    };
    void read();
  }, [agentId, csrfToken, hide, revoke]);

  const tokenFor = (m: AssistantMessage) => {
    const ticket = current.current;
    if (ticket && ticket.runId === m.runId && remaining(ticket) > 0) return ticket.token;
  };
  return { begin, accept, hide, tokenFor, seconds, pair: seconds && chat ? pair : null };
}
