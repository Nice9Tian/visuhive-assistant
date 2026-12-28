#!/usr/bin/env node
// One Chrome DevTools MCP stdio child per CLI. Selection is local to that
// child; ownership is checked across children by the assistant BFF.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { loadCredentials, runStdioLoop } from './local-bridge.mjs';

function createdPage(result) {
  const data = result?.structuredContent;
  if (data?.pageId != null) return data.pageId;
  const text = result?.content?.map(c => c.text).join('\n') || '';
  return text.match(/^([0-9]+): [^\n]*\[selected\]\s*$/m)?.[1];
}

// runStdioLoop serializes calls, including the check/select/use sequence.
export function chromeLeaseBridge(send, lease) {
  let selected;
  return { async handleMessage(request) {
    const { method, id, params } = request;
    if (method !== 'tools/call') return send(request);
    if (id == null) return null;
    const name = params?.name;
    const args = { ...params?.arguments };
    const call = (name, args) => send({ ...request, params: { ...params, name, arguments: args } });
    try {
      if (name === 'new_page') {
        await lease('open');
        selected = undefined;
        const reply = await call(name, { ...args, background: true });
        if (reply?.error || reply?.result?.isError) return reply;
        const page = createdPage(reply.result);
        if (page == null) throw new Error('无法确定新标签页，已阻止后续操作。');
        await lease('acquire', page);
        selected = Number(page);
        return reply;
      }
      if (name === 'list_pages') return call(name, {});
      const page = args.pageId ?? selected;
      if (!Number.isSafeInteger(page) || page < 0) throw new Error('请先用 new_page 创建独立标签页。');
      await lease('check', page);
      // Never trust a browser's implicit selection after closing or losing a tab.
      if (name !== 'close_page') {
        const reply = await call('select_page', { pageId: page, bringToFront: false });
        if (reply?.error || reply?.result?.isError) return reply;
        selected = page;
        if (name === 'select_page') return reply;
      }
      const reply = await call(name, name === 'close_page' ? { pageId: page } : args);
      if (name === 'close_page' && !reply?.error && !reply?.result?.isError) {
        if (selected === page) selected = undefined;
        await lease('release', page);
      }
      return reply;
    } catch {
      return { jsonrpc: '2.0', id, result: { isError: true,
        content: [{ type: 'text', text: '标签页租约不可用，仅可操作本任务通过 new_page 创建的标签页。' }] } };
    }
  } };
}

async function main() {
  const [exe, ...args] = process.argv.slice(2);
  const { VH_ASSISTANT_AGENT_ID: agentId, VH_ASSISTANT_RUN_ID: runId, VH_ASSISTANT_RUN_GRANT: runGrant,
    VH_ASSISTANT_ROLE: role, ...env } = process.env;
  if (!exe || !runId || !runGrant || !['interact', 'worker'].includes(role)) throw new Error('需要有效的任务与 Chrome MCP 命令');
  const { mcpKey, aideskOrigin } = loadCredentials();
  const lease = async (action, pageId) => {
    const response = await fetch(`${aideskOrigin}/api/ai-desk/assistant/runner/tab`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { authorization: `Bearer ${mcpKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ agentId, runId, runGrant, action, pageId }),
    });
    if (!response.ok || !(await response.json()).ok) throw new Error('未授权');
  };
  const child = spawn(exe, args, { stdio: ['pipe', 'pipe', 'inherit'], env });
  const lines = createInterface({ input: child.stdout });
  const replies = lines[Symbol.asyncIterator]();
  async function send(request) {
    child.stdin.write(JSON.stringify(request) + '\n');
    if (request.id == null) return null;
    while (true) {
      const { done, value } = await replies.next();
      if (done) throw new Error('Chrome MCP disconnected');
      const message = JSON.parse(value);
      if (message.id === request.id) return message;
      if (message.id == null) process.stdout.write(value + '\n');
    }
  }
  try { await runStdioLoop(chromeLeaseBridge(send, lease)); }
  finally { child.kill(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
