'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createGameServer, closeGameServer } = require('./app');

// 可选读取项目根目录 .env（Node 20.12+ 提供 process.loadEnvFile；不存在则忽略）
const envPath = path.join(__dirname, '..', '.env');
if (typeof process.loadEnvFile === 'function' && fs.existsSync(envPath)) {
  try {
    process.loadEnvFile(envPath);
  } catch (err) {
    console.warn('[env] 无法读取 .env，已忽略:', err.message);
  }
}

function intEnv(name, fallback) {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

const PORT = intEnv('PORT', 3000);
const HOST = process.env.HOST || '0.0.0.0';
const config = {
  defaultTurnSeconds: intEnv('TURN_SECONDS', 60),
  hostReconnectGraceMs: Math.round(intEnv('HOST_RECONNECT_GRACE_SECONDS', 20) * 1000),
  maxMembers: intEnv('MAX_MEMBERS', 16),
  allowedOrigins: (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
};

const ctx = createGameServer(config);
const { server, manager, io } = ctx;

server.on('error', (err) => {
  console.error('[server] failed to start:', err);
  process.exitCode = 1;
});

server.listen(PORT, HOST, () => {
  const publicHost = HOST === '0.0.0.0' || HOST === '::' ? 'localhost' : HOST;
  console.log('==============================================');
  console.log('  牌友汇 · 在线掼蛋');
  console.log(`  本地访问:   http://${publicHost}:${PORT}`);
  console.log(`  健康检查:   http://${publicHost}:${PORT}/healthz`);
  console.log(`  默认倒计时: ${ctx.config.defaultTurnSeconds} 秒`);
  console.log(`  房主掉线保护: ${Math.round(ctx.config.hostReconnectGraceMs / 1000)} 秒`);
  console.log('==============================================');
});

let closing = false;
async function shutdown(signal) {
  if (closing) return;
  closing = true;
  console.log(`\n[server] 收到 ${signal}，正在关闭...`);
  const force = setTimeout(() => {
    console.error('[server] 关闭超时，强制退出');
    process.exit(1);
  }, 5000);
  force.unref?.();
  await closeGameServer(ctx);
  clearTimeout(force);
  console.log('[server] 已安全关闭');
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

module.exports = { ctx, server, manager, io };
