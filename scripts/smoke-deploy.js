#!/usr/bin/env node
'use strict';

/**
 * 云部署最小冒烟检查（不依赖浏览器，不跑 UI 测试）。
 *
 * 用法：
 *   node scripts/smoke-deploy.js https://your-service.onrender.com
 *   npm run smoke -- https://your-service.onrender.com
 *
 * 检查项：
 *   1. 公网首页返回 200
 *   2. /healthz 正常
 *   3. 两个独立 Socket.IO 客户端能通过 WebSocket（HTTPS 下自动 wss://）连接并收到 session:ready
 *   4. 一个会话能创建房间、另一个会话能用房间号加入，双方看到 2 名成员
 *   5. 房主解散房间，避免留下测试房间
 */

const { io } = require('socket.io-client');

const base = (process.argv[2] || process.env.SMOKE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const TIMEOUT_MS = Number(process.env.SMOKE_TIMEOUT_MS || 20000);

function withTimeout(promise, label, ms = TIMEOUT_MS) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）`)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function emitAck(socket, event, payload = {}) {
  return new Promise((resolve, reject) => {
    socket.emit(event, payload, (response) => {
      if (response && response.ok) resolve(response);
      else reject(new Error(`${event} 失败: ${response && (response.message || response.code) || '无响应'}`));
    });
  });
}

function waitFor(socket, event, predicate, label) {
  return new Promise((resolve, reject) => {
    const onEvent = (data) => {
      try {
        if (predicate(data)) {
          socket.off(event, onEvent);
          resolve(data);
        }
      } catch (err) {
        socket.off(event, onEvent);
        reject(err);
      }
    };
    socket.on(event, onEvent);
  }).then((value) => value);
}

function connect(label) {
  return withTimeout(new Promise((resolve, reject) => {
    const socket = io(base, {
      transports: ['websocket'],
      reconnection: false,
      forceNew: true,
      timeout: 15000,
      auth: { name: label },
    });
    let settled = false;
    socket.on('connect_error', (err) => {
      if (settled) return;
      settled = true;
      socket.close();
      reject(new Error(`${label} 连接失败: ${err.message}`));
    });
    socket.on('disconnect', (reason) => {
      if (!settled) {
        settled = true;
        reject(new Error(`${label} 连接断开: ${reason}`));
      }
    });
    socket.once('session:ready', (info) => {
      if (settled) return;
      settled = true;
      if (!info || !info.playerId) {
        socket.close();
        reject(new Error(`${label} 未收到有效的 session:ready`));
        return;
      }
      resolve({ socket, info });
    });
  }), `${label} WebSocket 连接`);
}

async function main() {
  const results = [];
  const check = (label, ok) => {
    if (!ok) throw new Error(`检查失败: ${label}`);
    results.push(label);
    console.log(`  ✓ ${label}`);
  };

  console.log(`\n云部署最小检查: ${base}\n`);

  const page = await withTimeout(fetch(`${base}/`), '首页请求');
  const html = await page.text();
  check(`首页 HTTP ${page.status}`, page.status === 200 && html.includes('牌友汇'));

  const healthRes = await withTimeout(fetch(`${base}/healthz`), '健康检查请求');
  const health = await healthRes.json();
  check(`/healthz status=${health.status}`, healthRes.status === 200 && health.status === 'ok');

  const host = await connect('部署冒烟A（房主）');
  const guest = await connect('部署冒烟B（玩家）');
  check(`WebSocket 已连接（socket ${host.socket.id} / ${guest.socket.id}）`, host.socket.connected && guest.socket.connected);

  const hostStatePromise = waitFor(host.socket, 'room:state', (state) => state && state.memberCount >= 2, '房主房间状态');
  const guestStatePromise = waitFor(guest.socket, 'room:state', (state) => state && state.memberCount >= 2, '玩家房间状态');

  const created = await emitAck(host.socket, 'room:create', { name: '部署冒烟A', turnSeconds: 60 });
  const code = created.code;
  check(`创建房间 ${code}`, typeof code === 'string' && code.length === 4);

  const joined = await emitAck(guest.socket, 'room:join', { code, name: '部署冒烟B' });
  check(`第二个会话加入房间 ${code}`, joined.code === code && joined.resumed === false);

  const hostState = await withTimeout(hostStatePromise, '等待房主看到 2 名成员');
  const guestState = await withTimeout(guestStatePromise, '等待玩家看到 2 名成员');
  check(`房主视角成员数 ${hostState.memberCount}`, hostState.code === code && hostState.memberCount === 2);
  check(`加入者视角成员数 ${guestState.memberCount}`, guestState.code === code && guestState.memberCount === 2);

  const guestDissolved = waitFor(guest.socket, 'room:dissolved', (info) => info && info.code === code, '解散通知');
  await emitAck(host.socket, 'room:leave', {});
  await withTimeout(guestDissolved, '等待房间解散通知');
  check('房主解散房间并通知加入者', true);

  host.socket.close();
  guest.socket.close();

  console.log(`\n全部通过：${results.length} 项最小检查\n`);
}

main().catch((err) => {
  console.error(`\n检查失败: ${err.message}\n`);
  process.exitCode = 1;
});
