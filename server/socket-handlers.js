'use strict';

/**
 * Socket.IO 事件入口。所有房间/牌局操作都经这里校验权限与输入，
 * 失败时通过 ack 返回 { ok:false, code, message }，由前端 toast 提示。
 */

const {
  RoomError,
  GameError,
  sanitizeName,
  normalizeRoomCode,
  validPlayerId,
  newPlayerId,
} = require('./rooms');

function errorPayload(err) {
  if (err instanceof RoomError || err instanceof GameError) {
    return { ok: false, code: err.code, message: err.message };
  }
  console.error('[socket handler] unexpected error:', err);
  return { ok: false, code: 'INTERNAL', message: '服务器开小差了，请稍后重试' };
}

function readCardIds(raw) {
  if (!Array.isArray(raw)) throw new RoomError('BAD_SELECTION', '选牌数据格式不正确');
  if (raw.length > 27) throw new RoomError('BAD_SELECTION', '选牌数量超出限制');
  return raw.map((id) => String(id));
}

function registerSocketHandlers(io, manager) {
  io.on('connection', (socket) => {
    const auth = socket.handshake.auth && typeof socket.handshake.auth === 'object' ? socket.handshake.auth : {};
    const playerId = validPlayerId(auth.playerId) ? auth.playerId : newPlayerId();
    socket.data.playerId = playerId;

    let resumedRoom = null;
    try {
      resumedRoom = manager.resumePlayer(socket, playerId);
    } catch (err) {
      console.error('[socket resume] error:', err);
    }
    socket.emit('session:ready', {
      playerId,
      resumed: Boolean(resumedRoom),
      roomCode: resumedRoom ? resumedRoom.code : null,
      serverNow: Date.now(),
    });

    function roomOf() {
      const code = manager.playerRooms.get(playerId);
      const room = code ? manager.rooms.get(code) : null;
      if (!room || room.destroyed) {
        if (code) manager.playerRooms.delete(playerId);
        throw new RoomError('NOT_IN_ROOM', '你当前不在任何房间中');
      }
      return room;
    }

    function on(event, fn) {
      socket.on(event, (payload, ack) => {
        if (typeof payload === 'function') {
          ack = payload;
          payload = {};
        }
        const reply = typeof ack === 'function' ? ack : () => {};
        try {
          const data = payload && typeof payload === 'object' ? payload : {};
          const result = fn(data);
          reply({ ok: true, ...(result || {}) });
        } catch (err) {
          reply(errorPayload(err));
        }
      });
    }

    // ---------------------------------------------------------- 会话同步
    on('room:sync', () => {
      const room = roomOf();
      room.sendStateTo(playerId);
      return { code: room.code };
    });

    // ---------------------------------------------------------- 大厅
    on('room:create', (data) => {
      const existingCode = manager.playerRooms.get(playerId);
      const existingRoom = existingCode ? manager.rooms.get(existingCode) : null;
      if (existingRoom && !existingRoom.destroyed) {
        throw new RoomError('ALREADY_IN_ROOM', `你已经在房间 ${existingCode} 中，请先离开原房间`);
      }
      if (existingCode) manager.playerRooms.delete(playerId);
      const room = manager.createRoom({
        playerId,
        name: sanitizeName(data.name, '房主'),
        socket,
        turnSeconds: data.turnSeconds,
      });
      return { code: room.code };
    });

    on('room:join', (data) => {
      const code = normalizeRoomCode(data.code);
      const existingCode = manager.playerRooms.get(playerId);
      const existingRoom = existingCode ? manager.rooms.get(existingCode) : null;
      if (existingRoom && !existingRoom.destroyed) {
        if (existingCode !== code) {
          throw new RoomError('ALREADY_IN_ROOM', `你已经在房间 ${existingCode} 中，请先离开原房间`);
        }
        const { room } = manager.joinRoom({
          playerId,
          name: sanitizeName(data.name, '玩家'),
          socket,
          code,
        });
        return { code: room.code, resumed: true };
      }
      if (existingCode) manager.playerRooms.delete(playerId);
      const { room } = manager.joinRoom({
        playerId,
        name: sanitizeName(data.name, '玩家'),
        socket,
        code,
      });
      return { code: room.code, resumed: false };
    });

    // ---------------------------------------------------------- 房间 / 座位
    on('room:sit', (data) => {
      const seat = Number(data.seat);
      const room = roomOf();
      return room.sit(playerId, seat);
    });

    on('room:leaveSeat', () => {
      const room = roomOf();
      return room.leaveSeat(playerId);
    });

    on('room:leave', () => {
      const room = roomOf();
      return room.leaveRoom(playerId);
    });

    on('room:rematch', () => {
      const room = roomOf();
      return room.rematch(playerId);
    });

    on('room:kickSeat', (data) => {
      const room = roomOf();
      return room.kickSeat(playerId, Number(data.seat));
    });

    on('room:setConfig', (data) => {
      const room = roomOf();
      return room.setConfig(playerId, data.turnSeconds);
    });

    on('room:start', () => {
      const room = roomOf();
      return room.startGame(playerId);
    });

    on('room:endGame', () => {
      const room = roomOf();
      return room.endGame(playerId);
    });

    // ---------------------------------------------------------- 对局
    on('game:play', (data) => {
      const room = roomOf();
      const cardIds = readCardIds(data.cardIds);
      const declaredType = typeof data.declaredType === 'string' ? data.declaredType : null;
      return room.playCards(playerId, cardIds, declaredType);
    });

    on('game:pass', () => {
      const room = roomOf();
      return room.passTurn(playerId);
    });

    on('game:returnTribute', (data) => {
      const room = roomOf();
      if (data.cardId == null) throw new RoomError('BAD_SELECTION', '请选择要还贡的牌');
      return room.returnTribute(playerId, String(data.cardId));
    });

    on('game:preview', (data) => {
      const room = roomOf();
      const cardIds = readCardIds(data.cardIds);
      return room.previewSelection(playerId, cardIds);
    });

    socket.on('disconnect', () => {
      manager.handleDisconnect(socket);
    });

    socket.on('error', (err) => {
      console.error(`[socket ${socket.id}] error:`, err && err.message ? err.message : err);
    });
  });
}

module.exports = { registerSocketHandlers };
