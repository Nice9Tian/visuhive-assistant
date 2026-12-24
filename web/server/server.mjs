#!/usr/bin/env node
// AI Desk BFF 启动入口别名（与 web/server/index.mjs 完全等价）。
import { pathToFileURL } from 'node:url';
import { createAiDeskServer, printHelp, startServerFromEnv } from './index.mjs';

export { createAiDeskServer, printHelp, startServerFromEnv };

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    printHelp();
    process.exit(0);
  }
  startServerFromEnv().catch((err) => {
    process.stderr.write(`[aidesk-bff] startup failed: ${err?.message || err}\n`);
    process.exit(1);
  });
}
