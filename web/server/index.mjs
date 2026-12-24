#!/usr/bin/env node
// AI Desk BFF 启动入口（原生 Node 24，零第三方运行时依赖）。
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_ALLOWED_ORIGINS,
  createAiDeskServer,
  parseAllowedOrigins,
  readInternalSecretFile,
} from './bff.mjs';

export { createAiDeskServer, parseAllowedOrigins, readInternalSecretFile };

export function printHelp() {
  process.stdout.write(`VisuHive AI Desk BFF (Node 24, zero runtime dependencies)

Usage:
  node web/server/index.mjs [--help]

Environment variables:
  AIDESK_LISTEN_HOST            Listen host (default: 127.0.0.1)
  AIDESK_LISTEN_PORT            Listen port (default: 8865)
  VISUHIVE_ACCOUNT_URL          VisuHive account service origin (default: http://127.0.0.1:8790)
  VISUHIVE_VAULT_URL            VisuHive vault service origin (default: http://127.0.0.1:8850)
  ACCOUNT_INTERNAL_SECRET_FILE  Path to internal shared secret file (>= 32 chars)
  AIDESK_ALLOWED_ORIGINS        Comma-separated allowed Origin allowlist (default: ${DEFAULT_ALLOWED_ORIGINS.join(',')})
  AIDESK_PUBLIC_ORIGIN          Public origin for deep links (default: https://visuhive.com)
  AIDESK_CSRF_SECRET            Optional explicit CSRF HMAC secret (defaults to derived from internal secret)
  AIDESK_STATIC_DIR             Optional static dist directory to host /ai-desk/ in local dev/E2E
`);
}

export async function startServerFromEnv(env = process.env) {
  const host = (env.AIDESK_LISTEN_HOST || '127.0.0.1').trim() || '127.0.0.1';
  const rawPort = env.AIDESK_LISTEN_PORT ?? '8865';
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`非法的 AIDESK_LISTEN_PORT: ${rawPort}`);
  }

  const accountUrl = (env.VISUHIVE_ACCOUNT_URL || 'http://127.0.0.1:8790').trim();
  const vaultUrl = (env.VISUHIVE_VAULT_URL || 'http://127.0.0.1:8850').trim();
  const internalSecretFile = (env.ACCOUNT_INTERNAL_SECRET_FILE || '').trim();
  const allowedOrigins = env.AIDESK_ALLOWED_ORIGINS || DEFAULT_ALLOWED_ORIGINS.join(',');
  const publicOrigin = (env.AIDESK_PUBLIC_ORIGIN || '').trim() || undefined;
  const csrfSecret = env.AIDESK_CSRF_SECRET || undefined;
  const staticDir = (env.AIDESK_STATIC_DIR || '').trim() || undefined;

  const internalSecret = readInternalSecretFile(internalSecretFile);

  const instance = createAiDeskServer({
    accountUrl,
    vaultUrl,
    internalSecret,
    csrfSecret,
    allowedOrigins,
    publicOrigin,
    staticDir,
    log: (msg) => process.stderr.write(`${msg}\n`),
  });

  const addr = await instance.listen(port, host);
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  process.stdout.write(
    `[aidesk-bff] listening on http://${host}:${actualPort} (account=${accountUrl}, vault=${vaultUrl}${staticDir ? `, static=${staticDir}` : ''})\n`,
  );

  const shutdown = async () => {
    await instance.close();
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  return instance;
}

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
