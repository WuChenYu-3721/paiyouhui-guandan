'use strict';

const http = require('node:http');
const path = require('node:path');
const express = require('express');
const compression = require('compression');
const { Server } = require('socket.io');
const { RoomManager } = require('./rooms');
const { registerSocketHandlers } = require('./socket-handlers');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const BUILD_ID = process.env.BUILD_ID || String(Date.now());

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "connect-src 'self' ws: wss:",
  "img-src 'self' data: blob:",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self'",
  "font-src 'self'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'",
].join('; ');

function normalizeConfig(options = {}) {
  const defaultTurnSeconds = Number.isFinite(Number(options.defaultTurnSeconds))
    ? Math.min(300, Math.max(5, Math.round(Number(options.defaultTurnSeconds))))
    : 60;
  const hostReconnectGraceMs = Number.isFinite(Number(options.hostReconnectGraceMs))
    ? Math.max(0, Number(options.hostReconnectGraceMs))
    : 20000;
  const maxMembers = Number.isFinite(Number(options.maxMembers))
    ? Math.min(64, Math.max(5, Math.round(Number(options.maxMembers))))
    : 16;
  return {
    defaultTurnSeconds,
    hostReconnectGraceMs,
    maxMembers,
    tickMs: 250,
    timerBroadcastMs: 500,
    allowedOrigins: Array.isArray(options.allowedOrigins) ? options.allowedOrigins.filter(Boolean) : [],
  };
}

/**
 * 创建完整的 HTTP + Socket.IO 服务实例（不自动 listen，方便测试和 server/index.js 启动）。
 */
function createGameServer(options = {}) {
  const config = normalizeConfig(options);
  const app = express();
  app.disable('x-powered-by');
  // 静态资源与接口启用 gzip，弱网/隧道访问时首屏更快
  app.use(compression());

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    next();
  });

  const server = http.createServer(app);
  const ioOptions = {
    pingInterval: 8000,
    pingTimeout: 8000,
    maxHttpBufferSize: 1e5,
    serveClient: true,
  };
  if (config.allowedOrigins.length > 0) {
    ioOptions.cors = { origin: config.allowedOrigins, methods: ['GET', 'POST'] };
  }
  const io = new Server(server, ioOptions);
  const manager = new RoomManager(io, config);

  // ---------------------------------------------------------- 基础接口
  app.get('/healthz', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      status: 'ok',
      service: 'paiyouhui-guandan',
      build: BUILD_ID,
      uptimeSeconds: Math.round(process.uptime()),
      rooms: manager.rooms.size,
      players: manager.playerRooms.size,
      now: Date.now(),
    });
  });

  app.get('/api/config', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const defaults = [15, 30, 45, 60, 90, 120];
    if (!defaults.includes(config.defaultTurnSeconds)) defaults.push(config.defaultTurnSeconds);
    res.json({
      defaultTurnSeconds: config.defaultTurnSeconds,
      turnSecondsOptions: Array.from(new Set(defaults)).sort((a, b) => a - b),
      minTurnSeconds: 5,
      maxTurnSeconds: 300,
      hostGraceSeconds: Math.max(1, Math.ceil(config.hostReconnectGraceMs / 1000)),
      maxNameLength: 12,
      roomCodeLength: 4,
      maxMembers: config.maxMembers,
      build: BUILD_ID,
    });
  });

  app.get('/api/stats', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      onlinePlayers: manager.playerRooms.size,
      activeRooms: manager.rooms.size,
      uptimeSeconds: Math.round(process.uptime()),
    });
  });

  app.use('/api', (req, res) => {
    res.status(404).json({ error: 'not_found', message: '接口不存在' });
  });

  // ---------------------------------------------------------- 静态资源
  app.use(express.static(PUBLIC_DIR, {
    index: 'index.html',
    etag: true,
    lastModified: true,
    setHeaders(res, filePath) {
      if (filePath.endsWith('index.html')) {
        res.setHeader('Cache-Control', 'no-store');
      } else {
        res.setHeader('Cache-Control', 'no-cache');
      }
    },
  }));

  // 无扩展名的前端路径回退到首页（邀请链接使用 /?room=CODE，不依赖此回退）
  app.use((req, res, next) => {
    if (req.method === 'GET' && !path.extname(req.path) && req.accepts('html')) {
      res.setHeader('Cache-Control', 'no-store');
      res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
      return;
    }
    next();
  });

  app.use((req, res) => {
    res.status(404).type('text/plain; charset=utf-8').send('404 · 页面不存在');
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    console.error('[express] unexpected error:', err);
    if (res.headersSent) {
      next(err);
      return;
    }
    res.status(500).json({ error: 'internal_error', message: '服务器开小差了，请稍后重试' });
  });

  // ---------------------------------------------------------- Socket.IO
  registerSocketHandlers(io, manager);

  return { app, server, io, manager, config, buildId: BUILD_ID };
}

async function closeGameServer(ctx) {
  if (!ctx) return;
  try {
    if (ctx.manager) {
      clearInterval(ctx.manager.timer);
      ctx.manager.shutdown();
    }
  } catch (err) {
    console.error('[close] manager shutdown error:', err);
  }
  await new Promise((resolve) => {
    try {
      ctx.io.close(() => resolve());
    } catch (err) {
      resolve();
    }
  });
  if (ctx.server && ctx.server.listening) {
    await new Promise((resolve) => ctx.server.close(() => resolve()));
  }
}

module.exports = {
  createGameServer,
  closeGameServer,
  normalizeConfig,
  CONTENT_SECURITY_POLICY,
  PUBLIC_DIR,
};
