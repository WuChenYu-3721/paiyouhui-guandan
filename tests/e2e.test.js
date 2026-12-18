'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { io: ioClient } = require('socket.io-client');
const { createGameServer, closeGameServer } = require('../server/app');
const { RoomManager, CODE_ALPHABET } = require('../server/rooms');
const { sleep, waitFor } = require('./helpers');

class TestClient {
  constructor(url, { playerId = randomUUID(), name = '测试玩家' } = {}) {
    this.url = url;
    this.playerId = playerId;
    this.name = name;
    this.state = null;
    this.version = 0;
    this.notices = [];
    this.dissolved = null;
    this.timers = null;
    this.readyPayload = null;
    this.replaced = false;
    this.socket = null;
  }

  async connect() {
    const socket = ioClient(this.url, {
      auth: { playerId: this.playerId, name: this.name },
      reconnection: false,
      forceNew: true,
      timeout: 5000,
      transports: ['websocket'],
    });
    this.socket = socket;
    this.state = null;
    this.version = 0;
    this.dissolved = null;
    this.timers = null;
    this.readyPayload = null;
    this.replaced = false;
    socket.on('room:state', (state) => {
      this.state = state;
      this.version += 1;
      if (state && state.you) this.playerId = state.you.playerId;
    });
    socket.on('room:notice', (notice) => {
      this.notices.push(notice);
    });
    socket.on('room:timer', (timer) => {
      this.timers = timer;
    });
    socket.on('room:dissolved', (payload) => {
      this.dissolved = payload;
    });
    socket.on('session:ready', (payload) => {
      this.readyPayload = payload;
      this.playerId = payload.playerId;
    });
    socket.on('session:replaced', () => {
      this.replaced = true;
    });
    await new Promise((resolve, reject) => {
      const onConnect = () => {
        socket.off('connect_error', onError);
        resolve();
      };
      const onError = (err) => {
        socket.off('connect', onConnect);
        reject(new Error(`connect_error: ${err.message}`));
      };
      socket.once('connect', onConnect);
      socket.once('connect_error', onError);
    });
    await waitFor(() => this.readyPayload, { label: 'session:ready', timeout: 5000 });
    return this;
  }

  emitAck(event, payload = {}) {
    return new Promise((resolve, reject) => {
      if (!this.socket || !this.socket.connected) {
        reject(new Error(`socket not connected for ${event}`));
        return;
      }
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`ack timeout for ${event}`));
      }, 5000);
      this.socket.emit(event, payload, (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(res);
      });
    });
  }

  async act(event, payload = {}) {
    const res = await this.emitAck(event, payload);
    if (!res || !res.ok) {
      const err = new Error(`${event} 失败: ${res ? `${res.code} ${res.message}` : 'no response'}`);
      err.code = res && res.code;
      throw err;
    }
    return res;
  }

  async fail(event, payload, code) {
    const res = await this.emitAck(event, payload);
    assert.equal(res && res.ok, false, `${event} 本应失败`);
    assert.equal(res.code, code, `${event} 错误码应为 ${code}，实际 ${JSON.stringify(res)}`);
    return res;
  }

  close() {
    if (!this.socket) return;
    this.socket.removeAllListeners();
    this.socket.disconnect();
    this.socket = null;
  }
}

function seatClient(clients, seat) {
  return clients.find((c) => c.state && c.state.you && c.state.you.seat === seat);
}

/**
 * 简单但完整的自动出牌驱动（仅用于测试）：
 * - 还贡阶段：每位待还贡者还第一张合法牌；
 * - 出牌阶段：轮到谁，若是领出则出最小单张，若是跟牌则“不出”。
 * 这个策略会自然产生头游、接风、双下/单下，并快速打完一局。
 */
async function driveRound(bySeat, { maxActions = 700 } = {}) {
  const ref = bySeat[0];
  let actions = 0;
  let guard = 0;
  while (guard < maxActions * 2) {
    guard += 1;
    const refState = ref.state;
    if (!refState || !refState.game) {
      await waitFor(() => bySeat.every((c) => c.state && !c.state.game), { label: '对局结束状态同步' });
      return;
    }
    const g = refState.game;

    if (g.phase === 'return') {
      const pending = g.pendingReturnSeats.slice();
      for (const seat of pending) {
        const client = bySeat[seat];
        await waitFor(() => client.state && client.state.game && client.state.game.myReturn, {
          label: `座位 ${seat} 还贡授权`,
        });
        const beforeRef = ref.version;
        const beforeSelf = client.version;
        const ctx = client.state.game.myReturn;
        assert.ok(ctx.eligibleCardIds.length > 0, '待还贡者应至少有一张可还的牌');
        await client.act('game:returnTribute', { cardId: ctx.eligibleCardIds[0] });
        if (client !== ref) await waitFor(() => ref.version > beforeRef, { label: '还贡后房间状态同步' });
        await waitFor(() => client.version > beforeSelf, { label: '还贡者状态同步' });
      }
      continue;
    }

    if (g.phase === 'playing') {
      const seat = g.currentSeat;
      const client = bySeat[seat];
      await waitFor(() => client.state && client.state.game && client.state.game.phase === 'playing'
        && client.state.game.currentSeat === seat, { label: `等待座位 ${seat} 的回合状态` });
      const cg = client.state.game;
      const beforeRef = ref.version;
      const beforeSelf = client.version;
      if (cg.topPlay === null) {
        const card = cg.hand[0];
        await client.act('game:play', { cardIds: [card.id] });
      } else {
        await client.act('game:pass');
      }
      actions += 1;
      if (actions > maxActions) throw new Error('自动驱动超过最大步数');
      if (client !== ref) await waitFor(() => ref.version > beforeRef, { label: '出牌后房间状态同步' });
      await waitFor(() => client.version > beforeSelf, { label: '出牌者状态同步' });
      continue;
    }
    await sleep(10);
  }
  throw new Error('driveRound guard exceeded');
}

let ctx;
let baseUrl;

test.before(async () => {
  ctx = createGameServer({
    defaultTurnSeconds: 30,
    hostReconnectGraceMs: 2000,
    maxMembers: 8,
  });
  await new Promise((resolve) => ctx.server.listen(0, '127.0.0.1', resolve));
  const address = ctx.server.address();
  baseUrl = `http://127.0.0.1:${address.port}`;
});

test.after(async () => {
  await closeGameServer(ctx);
});

// ------------------------------------------------------------------ 基础

test('房间号：始终为 4 位字母/数字，自动生成且在大量房间中不冲突', () => {
  const fakeIo = { sockets: { sockets: new Map() } };
  const manager = new RoomManager(fakeIo, { tickMs: 100000 });
  try {
    const seen = new Set();
    for (let i = 0; i < 5000; i += 1) {
      const code = manager.generateRoomCode();
      assert.match(code, /^[A-Z0-9]{4}$/);
      for (const ch of code) assert.ok(CODE_ALPHABET.includes(ch), `非法字符 ${ch}`);
      assert.equal(seen.has(code), false, `房间号冲突 ${code}`);
      seen.add(code);
      // 把已生成房间号放进占用表，持续制造“可能冲突”的压力
      manager.rooms.set(code, {});
    }
    assert.equal(seen.size, 5000);
  } finally {
    clearInterval(manager.timer);
  }
});

test('HTTP 基础：首页可访问、健康检查与前端配置接口正常', async () => {
  const health = await fetch(`${baseUrl}/healthz`).then((r) => r.json());
  assert.equal(health.status, 'ok');
  const cfg = await fetch(`${baseUrl}/api/config`).then((r) => r.json());
  assert.equal(cfg.roomCodeLength, 4);
  assert.equal(cfg.minTurnSeconds, 5);
  assert.ok(cfg.turnSecondsOptions.includes(30));
  assert.ok(cfg.hostGraceSeconds >= 1);
  const index = await fetch(`${baseUrl}/`).then((r) => ({ status: r.status, text: r.text() }));
  assert.equal(index.status, 200);
  assert.match(await index.text, /掼蛋/);
  const missing = await fetch(`${baseUrl}/api/does-not-exist`);
  assert.equal(missing.status, 404);
});

function waitAll(clients, predicate, label = 'all clients state', timeout = 6000) {
  return waitFor(() => clients.every((c) => c.state && predicate(c.state, c)), { label, timeout });
}

// ------------------------------------------------------------------ 完整主流程

test('完整联机流程：建房·房间号加入·选座·满座旁观·开局·倒计时超时·自动结算·再来一局/退出·进贡·房主结束本局·解散', async () => {
  const clients = [];
  let host;
  let guest;
  try {
    host = await new TestClient(baseUrl, { name: '房主甲' }).connect();
    clients.push(host);
    guest = await new TestClient(baseUrl, { name: '路人戊' }).connect();
    clients.push(guest);
    const b = await new TestClient(baseUrl, { name: '玩家乙' }).connect();
    const c = await new TestClient(baseUrl, { name: '玩家丙' }).connect();
    const d = await new TestClient(baseUrl, { name: '玩家丁' }).connect();
    clients.push(b, c, d);
    const e = guest;
    const four = [b, c, d, host]; // 找座位时用

    // ---------- 创建房间 ----------
    await host.act('room:create', { name: '房主甲', turnSeconds: 5 });
    const code = host.state.code;
    assert.match(code, /^[A-Z0-9]{4}$/);
    assert.equal(host.state.status, 'waiting');
    assert.equal(host.state.you.isHost, true);
    assert.equal(host.state.you.seat, null);
    assert.deepEqual(host.state.seats, [null, null, null, null]);
    assert.equal(host.state.config.turnSeconds, 5);
    assert.equal(host.state.levels.levelRank, 2);
    assert.equal(host.state.host.playerId, host.playerId);

    // ---------- 输入房间号加入 ----------
    await e.fail('room:join', { code: '0000', name: '路人戊' }, 'ROOM_NOT_FOUND');
    await b.act('room:join', { code: code.toLowerCase(), name: '玩家乙' });
    assert.equal(b.state.code, code);
    assert.equal(b.state.you.isHost, false);
    await c.act('room:join', { code, name: '玩家丙' });
    await d.act('room:join', { code, name: '玩家丁' });
    await e.act('room:join', { code, name: '路人戊' });
    await waitAll(clients, (s) => s.memberCount === 5, '五人到齐');
    await waitAll(clients, (s) => s.spectators.length === 5, '全部为旁观/未落座');
    assert.equal(host.state.seats.filter(Boolean).length, 0);
    assert.ok(host.state.spectators.some((s) => s.name === '房主甲' && s.isHost && s.isYou));
    await waitFor(() => b.notices.some((n) => n.message.includes('进入了房间')), { label: '入场提示' });

    // ---------- 未满座不能开始 ----------
    await host.fail('room:start', {}, 'SEATS_NOT_FULL');
    await b.fail('room:start', {}, 'FORBIDDEN');
    await b.fail('room:endGame', {}, 'FORBIDDEN');
    await b.fail('room:setConfig', { turnSeconds: 10 }, 'FORBIDDEN');

    // ---------- 自行选座、占座冲突、座位满后只能旁观 ----------
    await b.act('room:sit', { seat: 0 });
    await c.fail('room:sit', { seat: 0 }, 'SEAT_TAKEN');
    await c.act('room:sit', { seat: 1 });
    await d.act('room:sit', { seat: 2 });
    await host.act('room:sit', { seat: 3 });
    await waitAll(clients, (s) => s.seats.every(Boolean), '四座坐满');
    assert.deepEqual(host.state.seats.map((s) => s.name), ['玩家乙', '玩家丙', '玩家丁', '房主甲']);
    assert.deepEqual(host.state.seats.map((s) => s.seat), [0, 1, 2, 3]);
    // 1&3 一队（红队），2&4 一队（蓝队）
    assert.deepEqual(host.state.seats.map((s) => s.team), [0, 1, 0, 1]);
    assert.deepEqual(host.state.seats.map((s) => s.teamLabel), ['红队', '蓝队', '红队', '蓝队']);
    assert.equal(host.state.seats[3].isYou, true);
    assert.equal(host.state.seats[3].isHost, true);
    assert.equal(c.state.seats[1].isYou, true);
    await e.fail('room:sit', { seat: 0 }, 'SEAT_TAKEN');
    await e.fail('room:sit', { seat: 1 }, 'SEAT_TAKEN');
    await e.fail('room:sit', { seat: 2 }, 'SEAT_TAKEN');
    await e.fail('room:sit', { seat: 3 }, 'SEAT_TAKEN');
    assert.equal(e.state.you.seat, null);
    assert.equal(e.state.spectators.length, 1);
    assert.equal(e.state.spectators[0].name, '路人戊');

    // 已落座玩家在等待阶段可以换到空位：乙从 1 号位换到空着的 0 号位不影响别人；此处不再改动最终排位
    // ---------- 倒计时配置仅房主可改 ----------
    await host.act('room:setConfig', { turnSeconds: 15 });
    await waitAll(clients, (s) => s.config.turnSeconds === 15, '倒计时改为 15 秒');
    await host.act('room:setConfig', { turnSeconds: 5 });
    await waitAll(clients, (s) => s.config.turnSeconds === 5, '倒计时改为 5 秒');
    await host.fail('room:setConfig', { turnSeconds: 1 }, 'BAD_CONFIG');

    // ---------- 满座开局 ----------
    await host.act('room:start');
    await waitAll(clients, (s) => s.status === 'playing' && s.game && s.game.phase === 'playing', '对局开始');
    assert.equal(host.state.game.gameNumber, 1);
    assert.equal(host.state.game.levelRank, 2);
    assert.equal(host.state.game.turnSeconds, 5);
    for (const p of four) {
      assert.equal(p.state.game.hand.length, 27);
      assert.ok(p.state.game.turnDeadline > 0);
      assert.equal(p.state.game.handCounts.reduce((a, n) => a + n, 0), 108);
    }
    assert.equal(e.state.game.hand, null);
    assert.equal(e.state.game.handCounts.reduce((a, n) => a + n, 0), 108);
    assert.equal(e.state.you.seat, null);

    // 隐藏手牌：任何玩家的状态里都不应出现别人的手牌 id
    for (const viewer of four) {
      for (const other of four) {
        if (viewer === other) continue;
        const json = JSON.stringify({ game: viewer.state.game, seats: viewer.state.seats, lastResult: viewer.state.lastResult });
        for (const card of other.state.game.hand) {
          assert.equal(json.includes(card.id), false, `${viewer.name} 不应看到 ${other.name} 的手牌 ${card.id}`);
        }
      }
    }
    const spectatorJson = JSON.stringify(e.state.game);
    for (const p of four) {
      for (const card of p.state.game.hand) {
        assert.equal(spectatorJson.includes(card.id), false, `旁观者不应看到手牌 ${card.id}`);
      }
    }

    // 对局中权限与操作限制
    await b.fail('room:start', {}, 'FORBIDDEN');
    await b.fail('room:endGame', {}, 'FORBIDDEN');
    await b.fail('room:setConfig', { turnSeconds: 10 }, 'FORBIDDEN');
    await host.fail('room:setConfig', { turnSeconds: 10 }, 'GAME_IN_PROGRESS');
    await b.fail('room:leave', {}, 'GAME_IN_PROGRESS');
    await b.fail('room:leaveSeat', {}, 'GAME_IN_PROGRESS');
    await e.fail('room:sit', { seat: 0 }, 'GAME_IN_PROGRESS');
    await e.fail('room:leave', {}, 'GAME_IN_PROGRESS');
    await host.fail('room:kickSeat', { seat: 0 }, 'GAME_IN_PROGRESS');

    // ---------- 出牌倒计时：轮到首出者，5 秒不操作自动打最小单张 ----------
    const bySeat = [b, c, d, host];
    const firstSeat = host.state.game.currentSeat;
    const firstClient = bySeat[firstSeat];
    assert.ok(firstClient);
    const deadline = host.state.game.turnDeadline;
    assert.ok(deadline > Date.now(), '应显示未来的出牌截止时间');
    await waitFor(() => firstClient.timers && firstClient.timers.turnSeat === firstSeat, { label: '收到倒计时同步', timeout: 2000 });
    const beforeCounts = host.state.game.handCounts.slice();
    const expectedAutoCard = firstClient.state.game.hand[0]; // 服务端已按单张大小排序
    await waitFor(() => {
      const g = host.state.game;
      return g && g.currentSeat !== firstSeat;
    }, { label: '首出者超时后自动出牌', timeout: 8000 });
    const afterTimeout = host.state.game;
    assert.equal(afterTimeout.topPlay.seat, firstSeat);
    assert.equal(afterTimeout.topPlay.auto, true);
    assert.equal(afterTimeout.topPlay.cards.length, 1);
    assert.equal(afterTimeout.topPlay.pattern.type, 'single');
    assert.equal(afterTimeout.handCounts[firstSeat], beforeCounts[firstSeat] - 1);
    // 首出者自动打的是自己手里最小的单张
    assert.equal(afterTimeout.topPlay.cards[0].id, expectedAutoCard.id);
    assert.ok(host.state.game.log.some((l) => l.text.includes('超时自动') && l.kind === 'play'));
    assert.ok(afterTimeout.turnDeadline > Date.now());

    // ---------- 自动驱动打完整局 ----------
    await driveRound(bySeat);
    await waitAll(clients, (s) => s.status === 'waiting' && s.game === null && s.lastResult, '第一局结算广播');
    const result1 = host.state.lastResult;
    assert.equal(host.state.levels.levelRank, result1.nextLevelRank);
    assert.deepEqual(host.state.levels.teamLevels, result1.nextTeamLevels);
    assert.equal(result1.gameNumber, 1);
    assert.equal(result1.ranking.length, 4);
    assert.deepEqual(result1.ranking.map((r) => r.rankLabel), ['头游', '二游', '三游', '末游']);
    assert.equal(new Set(result1.ranking.map((r) => r.seat)).size, 4);
    assert.equal(result1.ranking[0].team, result1.winnerTeam);
    assert.equal(result1.doubleDown, true, '本策略下头游与对家应包揽前二（双下）');
    assert.equal(result1.upgrade, 3);
    assert.equal(result1.ranking[1].seat, (result1.ranking[0].seat + 2) % 4);
    // 结算后四个座位仍有人、都未准备
    await waitAll(clients, (s) => s.seats.every(Boolean) && s.seats.every((x) => x.ready === false), '结算后等待确认');
    for (const cl of clients) assert.equal(cl.state.lastResult.id, result1.id);
    // 个人胜负与弹窗数据：同队同胜负，恰好两胜两负
    const outcomes = four.map((cl) => ({ name: cl.name, seat: cl.state.you.seat, won: (cl.state.you.seat % 2) === result1.winnerTeam }));
    assert.equal(outcomes.filter((o) => o.won).length, 2);
    assert.equal(outcomes.filter((o) => !o.won).length, 2);
    assert.equal(outcomes.find((o) => o.name === '玩家乙').won, outcomes.find((o) => o.name === '玩家丁').won); // 1&3 同队
    assert.equal(outcomes.find((o) => o.name === '玩家丙').won, outcomes.find((o) => o.name === '房主甲').won); // 2&4 同队
    // 有结算挂起时，房主不能直接开始下一局
    await host.fail('room:start', {}, 'NOT_READY');

    // ---------- 再来一局 / 退出座位 ----------
    await b.act('room:rematch');
    await waitFor(() => b.state.seats[0].ready === true, { label: '乙选择再来一局' });
    assert.ok(b.state.you.seat === 0);
    await c.act('room:leaveSeat');
    await waitFor(() => c.state.you.seat === null && c.state.seats[1] === null, { label: '丙退出座位但留在房间' });
    assert.equal(c.state.code, code);
    assert.ok(c.state.spectators.some((s) => s.name === '玩家丙' && s.isYou));
    assert.equal(c.state.memberCount, 5);
    await c.fail('room:rematch', {}, 'NOT_SEATED');
    await host.fail('room:start', {}, 'SEATS_NOT_FULL'); // 丙退出后空出一个座位

    // 空出的 2 号位由旁观者戊补上（新入座即视为准备好）
    await e.act('room:sit', { seat: 1 });
    await waitFor(() => e.state.you.seat === 1 && e.state.seats[1].ready === true, { label: '戊补位' });
    await d.act('room:rematch');
    await host.fail('room:start', {}, 'NOT_READY'); // 房主自己还没选“再来一局”
    await host.act('room:rematch');
    await waitAll([b, d, e, host], (s) => s.seats.every(Boolean) && s.seats.every((x) => x.ready), '新阵容全员准备');

    // ---------- 第二局：带升级与进贡/抗贡 ----------
    const expectedLevel = host.state.levels.levelRank;
    await host.act('room:start');
    await waitAll([b, d, e, host, c], (s) => s.status === 'playing' && s.game, '第二局开始');
    const game2 = host.state.game;
    assert.equal(game2.gameNumber, 2);
    assert.equal(game2.levelRank, expectedLevel);
    const bySeat2 = [b, e, d, host]; // 乙 0、戊 1、丁 2、房主 3
    for (const cl of bySeat2) assert.ok(Array.isArray(cl.state.game.hand));
    assert.equal(bySeat2.reduce((sum, cl) => sum + cl.state.game.hand.length, 0), 108);
    // 进贡后：进贡者 26 张、收贡者 28 张；还贡完成后或抗贡时四家各 27 张
    if (game2.phase === 'return') {
      assert.deepEqual(bySeat2.map((cl) => cl.state.game.hand.length).sort((x, y) => x - y), [26, 26, 28, 28]);
    } else {
      assert.deepEqual(bySeat2.map((cl) => cl.state.game.hand.length), [27, 27, 27, 27]);
    }
    assert.equal(c.state.game.hand, null); // 丙在旁观
    if (game2.phase === 'return') {
      assert.equal(game2.tribute.mode, 'double');
      assert.equal(game2.tribute.anti, false);
      assert.equal(game2.tribute.entries.length, 2);
      assert.equal(game2.pendingReturnSeats.length, 2);
      assert.equal(game2.obligations.length, 2);
      // 待还贡者有私有还贡授权；未待还贡者没有
      for (const seat of game2.pendingReturnSeats) {
        const giver = bySeat2[seat];
        await waitFor(() => giver.state.game.myReturn, { label: `座位 ${seat} 的还贡提示` });
        assert.ok(giver.state.game.myReturn.eligibleCardIds.length > 0);
        assert.equal(giver.state.game.myReturn.toSeat, game2.tribute.entries.find((en) => en.toSeat === seat).fromSeat);
      }
      const nonPending = [0, 1, 2, 3].find((seat) => !game2.pendingReturnSeats.includes(seat));
      await bySeat2[nonPending].fail('game:returnTribute', { cardId: bySeat2[nonPending].state.game.hand[0].id }, 'NOT_RETURNING');
      // 公开状态不泄露还贡牌
      const pendingSeat = game2.pendingReturnSeats[0];
      const pendingClient = bySeat2[pendingSeat];
      const publicTributeCardIds = new Set(game2.tribute.entries.map((en) => en.card.id));
      const eligibleIds = pendingClient.state.game.myReturn.eligibleCardIds.filter((id) => !publicTributeCardIds.has(id));
      assert.ok(eligibleIds.length > 0, '至少应有一张非贡牌的可还牌');
      const other = bySeat2[(pendingSeat + 1) % 4];
      const otherJson = JSON.stringify({ game: other.state.game, seats: other.state.seats });
      for (const id of eligibleIds) {
        assert.equal(otherJson.includes(id), false, `其他玩家状态不应出现待还贡牌 ${id}`);
      }
      // 通过 Socket.IO 实际完成一次还贡，待还贡人数应减少
      const beforePending = game2.pendingReturnSeats.length;
      const returnCardId = pendingClient.state.game.myReturn.eligibleCardIds[0];
      await pendingClient.act('game:returnTribute', { cardId: returnCardId });
      await waitFor(() => {
        const g = host.state.game;
        return g && (g.phase === 'playing' || (g.phase === 'return' && g.pendingReturnSeats.length === beforePending - 1));
      }, { label: '还贡后状态同步' });
      assert.equal(pendingClient.state.game.myReturn, null);
    } else {
      assert.equal(game2.phase, 'playing');
      assert.equal(game2.tribute.anti, true, '第二局若不在还贡阶段，必然是因为抗贡');
      assert.equal(game2.tribute.entries.length, 0);
      assert.equal(game2.tribute.leadSeat, result1.firstSeat);
      assert.equal(game2.currentSeat, result1.firstSeat);
    }

    // 非房主不能结束本局；房主可以随时结束当前游戏（不产生结算，回到房间等待）
    await b.fail('room:endGame', {}, 'FORBIDDEN');
    await host.act('room:endGame');
    await waitAll(clients, (s) => s.status === 'waiting' && s.game === null && s.lastResult === null, '房主结束第二局');
    await waitFor(() => host.notices.some((n) => n.message.includes('结束了第 2 局')), { label: '结束本局通知' });
    await waitAll([b, e, d, host], (s) => s.seats.every(Boolean) && s.seats.every((x) => x.ready) && !s.lastResult, '结束后座位保持且无需重新准备');

    // 房主结束后可直接再次开始：第 3 局无进贡（上一局已中止）
    await host.act('room:start');
    await waitAll([b, e, d, host, c], (s) => s.status === 'playing' && s.game, '第三局开始');
    assert.equal(host.state.game.gameNumber, 3);
    assert.equal(host.state.game.tribute.mode, 'none');
    assert.equal(host.state.game.phase, 'playing');
    assert.ok(host.state.game.currentSeat >= 0 && host.state.game.currentSeat <= 3);

    // ---------- 房主退出：立即解散房间并通知所有用户 ----------
    const idsBefore = [host, b, c, d, e].map((cl) => cl.playerId);
    await host.act('room:leave');
    await waitFor(() => clients.every((cl) => cl.dissolved !== null), { label: '所有在线用户收到解散通知' });
    for (const cl of clients) {
      assert.equal(cl.dissolved.code, code);
      assert.equal(cl.dissolved.reason, 'host_left');
      assert.match(cl.dissolved.message, /解散/);
    }
    assert.equal(ctx.manager.rooms.has(code), false);
    for (const id of idsBefore) {
      assert.equal(ctx.manager.playerRooms.has(id), false, `玩家 ${id} 的房间映射应被清理`);
    }
    await host.fail('room:sync', {}, 'NOT_IN_ROOM');
    await b.fail('room:sync', {}, 'NOT_IN_ROOM');
  } finally {
    for (const cl of clients) cl.close();
  }
});

// ------------------------------------------------------------------ 刷新/掉线重连与解散

test('刷新/掉线重连：普通玩家重连恢复座位；房主宽限期内重连保留房间；房主掉线超时自动解散并通知', async () => {
  const active = [];
  let host;
  let guest;
  try {
    host = await new TestClient(baseUrl, { name: '房主' }).connect();
    guest = await new TestClient(baseUrl, { name: '访客' }).connect();
    active.push(host, guest);
    const hostId = host.playerId;
    await host.act('room:create', { name: '房主', turnSeconds: 30 });
    const code = host.state.code;
    await guest.act('room:join', { code, name: '访客' });
    await guest.act('room:sit', { seat: 0 });
    await waitFor(() => host.state.seats[0] && host.state.seats[0].name === '访客', { label: '访客入座同步' });

    // ---------- 普通玩家掉线后重连：恢复座位，座位不被释放 ----------
    const guestId = guest.playerId;
    guest.close();
    await waitFor(() => host.state.seats[0] && host.state.seats[0].connected === false, { label: '房主看到访客掉线' });
    assert.equal(host.state.seats[0].name, '访客');
    await waitFor(() => host.notices.some((n) => n.message.includes('访客') && n.message.includes('掉线')), { label: '访客掉线提示' });
    const guest2 = await new TestClient(baseUrl, { playerId: guestId, name: '访客' }).connect();
    active.push(guest2);
    await waitFor(() => guest2.state && guest2.state.code === code && guest2.state.you.seat === 0, { label: '访客重连恢复座位' });
    assert.equal(guest2.playerId, guestId);
    await waitFor(() => host.state.seats[0] && host.state.seats[0].connected === true, { label: '房主看到访客重连' });
    await waitFor(() => host.notices.some((n) => n.message.includes('访客') && n.message.includes('重新连接')), { label: '访客重连提示' });

    // ---------- 房主掉线：保护期内重连，房间继续 ----------
    host.close();
    await waitFor(() => guest2.state && guest2.state.host.connected === false && guest2.state.hostGraceDeadline, { label: '房主掉线进入保护期' });
    assert.ok(guest2.notices.some((n) => n.message.includes('房主掉线') && n.message.includes('重连') && n.message.includes('解散')));
    await waitFor(() => guest2.timers && guest2.timers.hostGraceDeadline, { label: '房主掉线倒计时同步', timeout: 2000 });
    assert.equal(ctx.manager.rooms.has(code), true);
    const host2 = await new TestClient(baseUrl, { playerId: hostId, name: '房主' }).connect();
    active.push(host2);
    await waitFor(() => host2.state && host2.state.code === code && host2.state.you.isHost === true, { label: '房主重连恢复身份' });
    await waitFor(() => guest2.state.host.connected === true && guest2.state.hostGraceDeadline === null, { label: '房主重连取消解散倒计时' });
    assert.ok(guest2.notices.some((n) => n.message.includes('房主已重新连接')));
    assert.equal(guest2.state.seats[0].isYou, true);
    assert.equal(host2.state.seats[0].name, '访客');

    // ---------- 房主掉线不再回来：保护期结束自动解散 ----------
    host2.close();
    await waitFor(() => guest2.state.host.connected === false && guest2.state.hostGraceDeadline, { label: '房主再次掉线' });
    await waitFor(() => guest2.dissolved && guest2.dissolved.reason === 'host_timeout', { label: '房主掉线超时解散', timeout: 5000 });
    assert.equal(guest2.dissolved.code, code);
    assert.match(guest2.dissolved.message, /解散/);
    assert.equal(ctx.manager.rooms.has(code), false);
    assert.equal(ctx.manager.playerRooms.has(guest2.playerId), false);
    await guest2.fail('room:sync', {}, 'NOT_IN_ROOM');
    guest2.close();

    // 原房主相同 playerId 重新连接后可以重新建房（旧房间映射已清理）
    const host3 = await new TestClient(baseUrl, { playerId: hostId, name: '房主' }).connect();
    active.push(host3);
    await host3.act('room:create', { name: '房主', turnSeconds: 30 });
    assert.match(host3.state.code, /^[A-Z0-9]{4}$/);
    assert.equal(host3.state.you.isHost, true);
    host3.close();
  } finally {
    for (const cl of active) cl.close();
  }
});
