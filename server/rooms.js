'use strict';

/**
 * 房间与房间管理器（内存存储）。
 * - 房间号 4 位大写字母/数字，创建时自动生成并检查唯一性；
 * - 第一个进入的人为房主，座位 0..3（界面 1..4），seat 0/2 红队、1/3 蓝队；
 * - 对局中只有房主可以结束本局；房主退出立即解散；房主掉线有短暂重连保护期；
 * - 所有牌局状态由服务端保存，按视角脱敏后下发。
 */

const crypto = require('node:crypto');
const {
  Game,
  GameError,
  TEAM_NAMES,
  RANK_NAMES,
  clampTurnSeconds,
  teamOf,
  MIN_TURN_SECONDS,
  MAX_TURN_SECONDS,
} = require('./game/game');
const {
  evaluatePatterns,
  beats,
  TYPE_NAMES,
} = require('./game/rules');

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_CODE_LENGTH = 4;
const CODE_PATTERN = /^[A-Z0-9]{4}$/;
const PLAYER_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const MAX_NAME_LENGTH = 12;

class RoomError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RoomError';
    this.code = code;
  }
}

function sanitizeName(raw, fallback = '玩家') {
  let text = typeof raw === 'string' ? raw : '';
  // 去掉控制字符与首尾空白，连续空白压成一个空格
  text = text.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
  const chars = Array.from(text);
  if (chars.length === 0) return fallback;
  return chars.slice(0, MAX_NAME_LENGTH).join('');
}

function normalizeRoomCode(raw) {
  return String(raw == null ? '' : raw).trim().toUpperCase();
}

function validPlayerId(raw) {
  return typeof raw === 'string' && PLAYER_ID_PATTERN.test(raw);
}

function newPlayerId() {
  return crypto.randomUUID();
}

class RoomManager {
  constructor(io, config = {}) {
    this.io = io;
    this.config = {
      defaultTurnSeconds: 60,
      hostReconnectGraceMs: 20000,
      maxMembers: 16,
      tickMs: 250,
      timerBroadcastMs: 500,
      ...config,
    };
    this.rooms = new Map();
    this.playerRooms = new Map(); // playerId -> roomCode
    this.lastCode = '';
    this.timer = setInterval(() => this.tick(), this.config.tickMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  // ------------------------------------------------------------ 房间号
  generateRoomCode() {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      let code = '';
      for (let i = 0; i < ROOM_CODE_LENGTH; i += 1) {
        code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
      }
      if (!this.rooms.has(code) && code !== this.lastCode) {
        this.lastCode = code;
        return code;
      }
    }
    // 极端情况下的确定性兜底：遍历全部可能房间号
    for (const a of CODE_ALPHABET) {
      for (const b of CODE_ALPHABET) {
        for (const c of CODE_ALPHABET) {
          for (const d of CODE_ALPHABET) {
            const code = a + b + c + d;
            if (!this.rooms.has(code)) return code;
          }
        }
      }
    }
    throw new RoomError('NO_ROOM_CODE', '房间号已用尽，请稍后再试');
  }

  socketFor(member) {
    if (!member || !member.socketId) return null;
    return this.io.sockets.sockets.get(member.socketId) || null;
  }

  // ------------------------------------------------------------ 创建 / 加入
  createRoom({ playerId, name, socket, turnSeconds }) {
    const code = this.generateRoomCode();
    const cleanName = sanitizeName(name, `玩家${code.slice(0, 2)}`);
    const seconds = clampTurnSeconds(
      turnSeconds == null ? this.config.defaultTurnSeconds : turnSeconds,
      this.config.defaultTurnSeconds,
    );
    const room = new Room(this, code, {
      id: playerId,
      name: cleanName,
      socketId: socket ? socket.id : null,
      connected: Boolean(socket),
    }, { turnSeconds: seconds });
    this.rooms.set(code, room);
    this.playerRooms.set(playerId, code);
    if (socket) {
      socket.data.playerId = playerId;
      socket.join(room.channel);
    }
    room.sendState();
    room.broadcastTimer(Date.now(), true);
    return room;
  }

  joinRoom({ playerId, name, socket, code: rawCode }) {
    const code = normalizeRoomCode(rawCode);
    if (!CODE_PATTERN.test(code)) {
      throw new RoomError('BAD_CODE', '房间号应为 4 位字母或数字');
    }
    const room = this.rooms.get(code);
    if (!room || room.destroyed) {
      throw new RoomError('ROOM_NOT_FOUND', '房间不存在或已解散，请核对房间号');
    }
    if (room.members.has(playerId)) {
      // 同一玩家重新进入同一房间：按重连处理
      room.attachMember(playerId, socket);
      return { room, resumed: true };
    }
    if (room.members.size >= this.config.maxMembers) {
      throw new RoomError('ROOM_FULL', '房间人数已满，请稍后再试');
    }
    room.addMember({ id: playerId, name, socket });
    this.playerRooms.set(playerId, code);
    room.sendState();
    return { room, resumed: false };
  }

  /** 玩家连接建立时调用：若其仍在某个房间，则恢复座位/旁观身份。 */
  resumePlayer(socket, playerId) {
    const code = this.playerRooms.get(playerId);
    if (!code) return null;
    const room = this.rooms.get(code);
    if (!room || room.destroyed) {
      this.playerRooms.delete(playerId);
      return null;
    }
    try {
      room.attachMember(playerId, socket);
      return room;
    } catch (err) {
      this.playerRooms.delete(playerId);
      return null;
    }
  }

  handleDisconnect(socket) {
    const playerId = socket.data && socket.data.playerId;
    if (!playerId) return;
    const code = this.playerRooms.get(playerId);
    if (!code) return;
    const room = this.rooms.get(code);
    if (!room || room.destroyed) return;
    room.handleSocketDisconnect(playerId, socket.id);
  }

  // ------------------------------------------------------------ 解散
  dissolveRoom(room, reason, message, { silent = false } = {}) {
    if (!room || room.destroyed) return;
    room.destroyed = true;
    this.rooms.delete(room.code);
    for (const playerId of room.members.keys()) {
      if (this.playerRooms.get(playerId) === room.code) this.playerRooms.delete(playerId);
    }
    if (!silent) {
      this.io.to(room.channel).emit('room:dissolved', {
        code: room.code,
        reason,
        message,
        at: Date.now(),
      });
    }
    for (const member of room.members.values()) {
      const s = this.socketFor(member);
      if (s) s.leave(room.channel);
    }
    room.members.clear();
    room.game = null;
    room.seats = [null, null, null, null];
    room.lastResult = null;
    room.hostGraceDeadline = null;
  }

  tick() {
    const now = Date.now();
    for (const room of Array.from(this.rooms.values())) {
      try {
        room.tick(now);
      } catch (err) {
        console.error(`[room ${room.code}] tick error:`, err);
      }
    }
  }

  stats() {
    return {
      rooms: this.rooms.size,
      players: this.playerRooms.size,
      uptimeSeconds: Math.round(process.uptime()),
    };
  }

  shutdown() {
    clearInterval(this.timer);
    for (const room of Array.from(this.rooms.values())) {
      this.dissolveRoom(room, 'server_shutdown', '服务器维护，房间已关闭', { silent: false });
    }
  }
}

class Room {
  constructor(manager, code, host, { turnSeconds }) {
    this.manager = manager;
    this.code = code;
    this.channel = `room:${code}`;
    this.hostId = host.id;
    this.createdAt = Date.now();
    this.members = new Map();
    this.seats = [null, null, null, null];
    this.config = { turnSeconds };
    this.status = 'waiting'; // waiting | playing
    this.game = null;
    this.gameSeq = 0;
    this.dealsPlayed = 0;
    this.levels = { teamLevels: [2, 2], levelTeam: 0, levelRank: 2 };
    this.lastResult = null;
    this.hostGraceDeadline = null;
    this.destroyed = false;
    this.lastTimerAt = 0;
    this.members.set(host.id, {
      id: host.id,
      name: sanitizeName(host.name, '房主'),
      seat: -1,
      socketId: host.socketId || null,
      connected: Boolean(host.connected),
      joinedAt: Date.now(),
    });
  }

  // ------------------------------------------------------------ 基础工具
  getMember(playerId) {
    return this.members.get(playerId) || null;
  }

  requireMember(playerId) {
    const member = this.members.get(playerId);
    if (!member) throw new RoomError('NOT_IN_ROOM', '你已不在该房间中');
    return member;
  }

  requireHost(playerId) {
    const member = this.requireMember(playerId);
    if (playerId !== this.hostId) throw new RoomError('FORBIDDEN', '只有房主可以执行此操作');
    return member;
  }

  emitToMember(playerId, event, payload) {
    const member = this.members.get(playerId);
    const socket = this.manager.socketFor(member);
    if (socket) socket.emit(event, payload);
  }

  broadcast(event, payload) {
    if (this.destroyed) return;
    this.manager.io.to(this.channel).emit(event, payload);
  }

  broadcastNotice(message, type = 'info') {
    this.broadcast('room:notice', { message, type, at: Date.now() });
  }

  timerPayload(now) {
    const game = this.game;
    const active = Boolean(game);
    return {
      now,
      code: this.code,
      status: this.status,
      phase: game ? game.phase : null,
      turnSeat: game && game.phase === 'playing' ? game.currentSeat : null,
      turnDeadline: game && game.phase === 'playing' ? game.turnDeadline : null,
      returnDeadline: game && game.phase === 'return' ? game.returnDeadline : null,
      pendingReturnSeats: game && game.phase === 'return' ? game.pendingTributeEntries().map((e) => e.toSeat) : [],
      turnSeconds: game ? game.turnSeconds : this.config.turnSeconds,
      hostGraceDeadline: this.hostGraceDeadline,
      active,
    };
  }

  broadcastTimer(now, force = false) {
    if (this.destroyed) return;
    const active = Boolean(this.game) || this.hostGraceDeadline != null;
    if (!active && !force) return;
    if (!force && now - this.lastTimerAt < this.manager.config.timerBroadcastMs) return;
    this.lastTimerAt = now;
    this.broadcast('room:timer', this.timerPayload(now));
  }

  sendState() {
    if (this.destroyed) return;
    const now = Date.now();
    for (const member of this.members.values()) {
      if (!member.connected) continue;
      const socket = this.manager.socketFor(member);
      if (socket) socket.emit('room:state', this.toState(member.id, now));
    }
  }

  sendStateTo(playerId, now = Date.now()) {
    if (this.destroyed) return;
    const member = this.members.get(playerId);
    if (!member || !member.connected) return;
    const socket = this.manager.socketFor(member);
    if (socket) socket.emit('room:state', this.toState(playerId, now));
  }

  toState(viewerId, now = Date.now()) {
    const viewer = this.members.get(viewerId);
    if (!viewer) return null;
    const host = this.members.get(this.hostId);
    const game = this.game;
    const publicGame = game ? game.getPublicState() : null;
    const privateGame = game
      ? game.getPlayerState(viewer.seat >= 0 ? viewer.seat : -1)
      : { hand: null, myReturn: null };
    const finished = game ? game.finished : [];

    const seats = this.seats.map((seatEntry, seat) => {
      if (!seatEntry) return null;
      const member = this.members.get(seatEntry.playerId);
      if (!member) return null;
      const rankIndex = finished.indexOf(seat);
      return {
        seat,
        playerId: member.id,
        name: member.name,
        team: teamOf(seat),
        teamLabel: TEAM_NAMES[teamOf(seat)],
        connected: member.connected,
        isHost: member.id === this.hostId,
        isYou: member.id === viewerId,
        ready: Boolean(seatEntry.ready),
        cardCount: game ? game.hands[seat].length : null,
        rankLabel: rankIndex >= 0 ? RANK_NAMES[rankIndex] : null,
      };
    });

    const spectators = Array.from(this.members.values())
      .filter((m) => m.seat < 0)
      .map((m) => ({
        playerId: m.id,
        name: m.name,
        isHost: m.id === this.hostId,
        isYou: m.id === viewerId,
        connected: m.connected,
      }));

    return {
      code: this.code,
      status: this.status,
      createdAt: this.createdAt,
      serverNow: now,
      config: { turnSeconds: this.config.turnSeconds },
      host: {
        playerId: host.id,
        name: host.name,
        connected: host.connected,
        isYou: host.id === viewerId,
      },
      hostGraceDeadline: this.hostGraceDeadline,
      you: {
        playerId: viewer.id,
        name: viewer.name,
        seat: viewer.seat >= 0 ? viewer.seat : null,
        isHost: viewer.id === this.hostId,
        connected: viewer.connected,
      },
      seats,
      spectators,
      memberCount: this.members.size,
      levels: {
        teamLevels: this.levels.teamLevels.slice(),
        levelTeam: this.levels.levelTeam,
        levelRank: this.levels.levelRank,
      },
      dealsPlayed: this.dealsPlayed,
      nextGameNumber: this.dealsPlayed + 1,
      lastResult: this.lastResult,
      game: publicGame ? {
        ...publicGame,
        hand: privateGame.hand,
        myReturn: privateGame.myReturn,
      } : null,
    };
  }

  // ------------------------------------------------------------ 成员进出 / 重连
  addMember({ id, name, socket }) {
    if (this.members.has(id)) {
      this.attachMember(id, socket);
      return;
    }
    const member = {
      id,
      name: sanitizeName(name, '玩家'),
      seat: -1,
      socketId: socket ? socket.id : null,
      connected: Boolean(socket),
      joinedAt: Date.now(),
    };
    this.members.set(id, member);
    if (socket) {
      socket.data.playerId = id;
      socket.join(this.channel);
    }
    this.broadcastNotice(`${member.name} 进入了房间`, 'info');
  }

  attachMember(playerId, socket) {
    const member = this.members.get(playerId);
    if (!member) throw new RoomError('NOT_IN_ROOM', '你已不在该房间中');
    if (this.destroyed) throw new RoomError('ROOM_NOT_FOUND', '房间已解散');
    const oldSocket = member.socketId ? this.manager.io.sockets.sockets.get(member.socketId) : null;
    const wasConnected = member.connected;
    member.socketId = socket.id;
    member.connected = true;
    socket.data.playerId = playerId;
    socket.join(this.channel);
    if (oldSocket && oldSocket.id !== socket.id) {
      oldSocket.emit('session:replaced');
      oldSocket.leave(this.channel);
      oldSocket.disconnect(true);
    }
    const wasHostGrace = member.id === this.hostId && this.hostGraceDeadline != null;
    if (wasHostGrace) {
      this.hostGraceDeadline = null;
      this.broadcastNotice('房主已重新连接，房间继续保留', 'success');
    } else if (!wasConnected) {
      this.broadcastNotice(`${member.name} 已重新连接`, 'success');
    }
    this.sendState();
    this.broadcastTimer(Date.now(), true);
  }

  handleSocketDisconnect(playerId, socketId) {
    const member = this.members.get(playerId);
    if (!member) return;
    if (member.socketId !== socketId) return; // 已被新连接接管或被移出
    member.connected = false;
    member.socketId = null;
    if (playerId === this.hostId) {
      const graceMs = this.manager.config.hostReconnectGraceMs;
      this.hostGraceDeadline = Date.now() + graceMs;
      const seconds = Math.max(1, Math.ceil(graceMs / 1000));
      this.broadcastNotice(`房主掉线了，${seconds} 秒内未重连房间将解散`, 'warning');
    } else {
      this.broadcastNotice(`${member.name} 掉线了，座位为其保留；轮到他时会按超时规则自动处理`, 'warning');
    }
    this.sendState();
    this.broadcastTimer(Date.now(), true);
  }

  // ------------------------------------------------------------ 座位
  vacateSeat(member) {
    if (member.seat >= 0) {
      this.seats[member.seat] = null;
      member.seat = -1;
    }
  }

  sit(playerId, seat) {
    const member = this.requireMember(playerId);
    if (!Number.isInteger(seat) || seat < 0 || seat > 3) {
      throw new RoomError('BAD_SEAT', '座位号应为 1 到 4');
    }
    if (this.status !== 'waiting') {
      throw new RoomError('GAME_IN_PROGRESS', '对局进行中，不能选座或换座');
    }
    if (member.seat >= 0 && this.lastResult && !this.seats[member.seat].ready) {
      throw new RoomError('PENDING_RESULT', '请先在结算弹窗中选择“再来一局”或“退出”');
    }
    const target = this.seats[seat];
    if (target && target.playerId !== playerId) {
      throw new RoomError('SEAT_TAKEN', '这个座位已经有人了，请选择其他空位');
    }
    if (member.seat === seat) {
      return { seat, moved: false };
    }
    if (member.seat >= 0) {
      this.seats[member.seat] = null;
    }
    this.seats[seat] = { playerId, ready: true };
    member.seat = seat;
    const seatNo = seat + 1;
    this.broadcastNotice(`${member.name} 坐到了 ${seatNo} 号位（${TEAM_NAMES[teamOf(seat)]}）`, 'info');
    this.sendState();
    return { seat, moved: true };
  }

  leaveSeat(playerId) {
    const member = this.requireMember(playerId);
    if (playerId === this.hostId) {
      this.manager.dissolveRoom(this, 'host_left', '房主已退出，房间已解散');
      return { dissolved: true };
    }
    if (this.status !== 'waiting') {
      throw new RoomError('GAME_IN_PROGRESS', '对局进行中，只有房主可以结束本局');
    }
    const hadSeat = member.seat >= 0;
    this.vacateSeat(member);
    if (hadSeat) {
      this.broadcastNotice(`${member.name} 离开了座位，留在房间旁观`, 'info');
    }
    this.sendState();
    return { dissolved: false, hadSeat };
  }

  leaveRoom(playerId) {
    const member = this.requireMember(playerId);
    if (playerId === this.hostId) {
      this.manager.dissolveRoom(this, 'host_left', '房主已退出，房间已解散');
      return { dissolved: true };
    }
    if (this.status !== 'waiting') {
      throw new RoomError('GAME_IN_PROGRESS', '对局进行中，只有房主可以结束本局；掉线后可通过刷新或房间号重连');
    }
    this.vacateSeat(member);
    this.members.delete(playerId);
    if (this.manager.playerRooms.get(playerId) === this.code) {
      this.manager.playerRooms.delete(playerId);
    }
    const socket = member.socketId ? this.manager.io.sockets.sockets.get(member.socketId) : null;
    if (socket) socket.leave(this.channel);
    this.broadcastNotice(`${member.name} 离开了房间`, 'info');
    this.sendState();
    return { left: true };
  }

  rematch(playerId) {
    const member = this.requireMember(playerId);
    if (this.status !== 'waiting') {
      throw new RoomError('GAME_IN_PROGRESS', '对局进行中，不能重复准备');
    }
    if (member.seat < 0) {
      throw new RoomError('NOT_SEATED', '你当前没有座位，请先入座');
    }
    if (!this.lastResult) {
      throw new RoomError('NOTHING_TO_REMATCH', '当前没有需要确认的结算');
    }
    const entry = this.seats[member.seat];
    if (!entry) throw new RoomError('NOT_SEATED', '你当前没有座位，请先入座');
    if (entry.ready) return { ready: true, already: true };
    entry.ready = true;
    const allReady = this.seats.every((s) => s && s.ready);
    if (allReady) {
      this.broadcastNotice('全员已选择“再来一局”，等待房主开始下一局', 'success');
    }
    this.sendState();
    return { ready: true, already: false, allReady };
  }

  kickSeat(actorId, seat) {
    this.requireHost(actorId);
    if (!Number.isInteger(seat) || seat < 0 || seat > 3) {
      throw new RoomError('BAD_SEAT', '座位号应为 1 到 4');
    }
    if (this.status !== 'waiting') {
      throw new RoomError('GAME_IN_PROGRESS', '对局进行中，不能移出座位');
    }
    const entry = this.seats[seat];
    if (!entry) throw new RoomError('SEAT_EMPTY', '这个座位本来就是空的');
    if (entry.playerId === this.hostId) {
      throw new RoomError('CANNOT_KICK_HOST', '房主不能移出自己');
    }
    const target = this.members.get(entry.playerId);
    if (!target) {
      this.seats[seat] = null;
    } else {
      if (entry.ready && target.connected) {
        throw new RoomError('CANNOT_KICK_READY', '对方已准备，不能移出；离线或尚未准备的座位才可以移出');
      }
      target.seat = -1;
      this.seats[seat] = null;
      this.broadcastNotice(`房主将 ${target.name} 移出了 ${seat + 1} 号位`, 'info');
    }
    this.sendState();
    return { seat };
  }

  setConfig(actorId, turnSeconds) {
    this.requireHost(actorId);
    if (this.status !== 'waiting') {
      throw new RoomError('GAME_IN_PROGRESS', '对局进行中，不能修改倒计时设置');
    }
    const value = Number(turnSeconds);
    if (!Number.isInteger(value) || value < MIN_TURN_SECONDS || value > MAX_TURN_SECONDS) {
      throw new RoomError('BAD_CONFIG', `出牌倒计时应为 ${MIN_TURN_SECONDS} 到 ${MAX_TURN_SECONDS} 秒的整数`);
    }
    this.config.turnSeconds = value;
    this.broadcastNotice(`房主将出牌倒计时设为 ${value} 秒`, 'info');
    this.sendState();
    return { turnSeconds: value };
  }

  // ------------------------------------------------------------ 开局 / 结束
  startGame(actorId) {
    this.requireHost(actorId);
    if (this.status !== 'waiting') {
      throw new RoomError('GAME_IN_PROGRESS', '对局已经在进行中');
    }
    if (!this.seats.every((s) => s)) {
      throw new RoomError('SEATS_NOT_FULL', '需要 4 个座位都有人才能开始游戏');
    }
    if (!this.seats.every((s) => s.ready)) {
      throw new RoomError('NOT_READY', '还有座位上的玩家没有选择“再来一局”或尚未准备，请稍候');
    }

    const players = this.seats.map((entry, seat) => {
      const member = this.members.get(entry.playerId);
      return { id: member.id, name: member.name, seat };
    });
    const gameNumber = this.dealsPlayed + 1;
    const prevResult = this.lastResult;
    let game;
    try {
      game = new Game({
        players,
        levelRank: this.levels.levelRank,
        levelTeam: this.levels.levelTeam,
        teamLevels: this.levels.teamLevels,
        turnSeconds: this.config.turnSeconds,
        prevResult,
        gameNumber,
        now: Date.now(),
      });
    } catch (err) {
      if (err instanceof GameError) throw new RoomError('START_FAILED', err.message);
      throw err;
    }

    this.game = game;
    this.gameSeq += 1;
    this.dealsPlayed = gameNumber;
    this.status = 'playing';
    this.lastResult = null;
    for (const entry of this.seats) entry.ready = false;
    this.sendState();
    this.broadcastTimer(Date.now(), true);
    return { gameNumber };
  }

  endGame(actorId) {
    const host = this.requireHost(actorId);
    if (this.status !== 'playing' || !this.game) {
      throw new RoomError('NO_GAME', '当前没有进行中的对局');
    }
    const abortedNumber = this.game.gameNumber;
    this.game = null;
    this.status = 'waiting';
    this.lastResult = null;
    for (const entry of this.seats) if (entry) entry.ready = true;
    this.broadcastNotice(`房主 ${host.name} 结束了第 ${abortedNumber} 局，已返回房间`, 'warning');
    this.sendState();
    this.broadcastTimer(Date.now(), true);
    return { abortedNumber };
  }

  // ------------------------------------------------------------ 对局操作
  requireActiveSeat(playerId) {
    const member = this.requireMember(playerId);
    if (this.status !== 'playing' || !this.game) {
      throw new RoomError('NO_GAME', '当前没有进行中的对局');
    }
    if (member.seat < 0) {
      throw new RoomError('NOT_SEATED', '旁观者不能操作牌局');
    }
    return { member, seat: member.seat, game: this.game };
  }

  playCards(playerId, cardIds, declaredType = null) {
    const { seat, game } = this.requireActiveSeat(playerId);
    const now = Date.now();
    const declared = typeof declaredType === 'string' && Object.prototype.hasOwnProperty.call(TYPE_NAMES, declaredType)
      ? declaredType
      : null;
    game.play(seat, cardIds, { declaredType: declared, now });
    this.afterGameAction(now);
    return { ok: true };
  }

  passTurn(playerId) {
    const { seat, game } = this.requireActiveSeat(playerId);
    const now = Date.now();
    game.pass(seat, { now });
    this.afterGameAction(now);
    return { ok: true };
  }

  returnTribute(playerId, cardId) {
    const { seat, game } = this.requireActiveSeat(playerId);
    if (game.phase !== 'return') {
      throw new GameError('PHASE', '当前不在还贡阶段');
    }
    const now = Date.now();
    game.submitReturn(seat, String(cardId), now);
    this.afterGameAction(now);
    return { ok: true };
  }

  previewSelection(playerId, cardIds) {
    const { seat, game } = this.requireActiveSeat(playerId);
    if (game.phase !== 'playing') {
      throw new RoomError('PHASE', '当前不在出牌阶段');
    }
    if (seat !== game.currentSeat) {
      throw new RoomError('NOT_YOUR_TURN', '还没轮到你出牌');
    }
    if (!Array.isArray(cardIds)) throw new RoomError('BAD_SELECTION', '选牌数据格式不正确');
    const ids = cardIds.map((id) => String(id));
    if (new Set(ids).size !== ids.length) throw new RoomError('BAD_SELECTION', '选中的牌有重复');
    const hand = game.hands[seat];
    const byId = new Map(hand.map((c) => [c.id, c]));
    const cards = [];
    for (const id of ids) {
      const card = byId.get(id);
      if (!card) throw new RoomError('CARD_NOT_IN_HAND', '你手中没有这张牌');
      cards.push(card);
    }
    const target = game.topPlay ? game.topPlay.pattern : null;
    const patterns = evaluatePatterns(cards, game.levelRank)
      .map((p) => ({ ...p, canBeat: beats(p, target) }));
    return {
      leading: !target,
      target: target ? {
        type: target.type,
        label: target.label,
        length: target.length,
        power: target.power,
        ...(target.bombClass != null ? { bombClass: target.bombClass } : {}),
      } : null,
      patterns,
    };
  }

  afterGameAction(now) {
    if (!this.game) return;
    if (this.game.roundOver) {
      this.finishGame(now);
      return;
    }
    this.sendState();
  }

  finishGame(now = Date.now()) {
    const game = this.game;
    if (!game || !game.roundOver || !game.result) return;
    const result = game.result;
    this.lastResult = result;
    this.levels = {
      teamLevels: result.nextTeamLevels.slice(),
      levelTeam: result.nextLevelTeam,
      levelRank: result.nextLevelRank,
    };
    this.dealsPlayed = Math.max(this.dealsPlayed, result.gameNumber);
    for (const entry of this.seats) {
      if (entry) entry.ready = false;
    }
    this.game = null;
    this.status = 'waiting';
    this.sendState();
    this.broadcastTimer(now, true);
  }

  // ------------------------------------------------------------ 定时器
  tick(now) {
    if (this.destroyed) return;
    if (this.hostGraceDeadline != null) {
      if (now >= this.hostGraceDeadline) {
        const host = this.members.get(this.hostId);
        if (host && !host.connected) {
          this.manager.dissolveRoom(this, 'host_timeout', '房主掉线超时，房间已解散');
          return;
        }
        this.hostGraceDeadline = null;
      }
    }
    if (this.game) {
      let event = null;
      try {
        event = this.game.handleTimeout(now);
      } catch (err) {
        console.error(`[room ${this.code}] game timeout error:`, err);
      }
      if (event) {
        if (this.game && this.game.roundOver) {
          this.finishGame(now);
          return;
        }
        if (this.game) this.sendState();
      }
    }
    if (this.game || this.hostGraceDeadline != null) {
      this.broadcastTimer(now);
    }
  }
}

// Room 类在下方追加（同一模块，便于直接访问管理器）。

module.exports = {
  RoomManager,
  Room,
  RoomError,
  sanitizeName,
  normalizeRoomCode,
  validPlayerId,
  newPlayerId,
  ROOM_CODE_LENGTH,
  CODE_PATTERN,
  CODE_ALPHABET,
  MAX_NAME_LENGTH,
  MIN_TURN_SECONDS,
  MAX_TURN_SECONDS,
  TEAM_NAMES,
  RANK_NAMES,
  GameError,
  teamOf,
  TYPE_NAMES,
  evaluatePatterns,
  beats,
};
