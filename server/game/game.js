'use strict';

/**
 * 掼蛋单局引擎（服务端权威）。
 * 负责：发牌、进贡/还贡/抗贡、出牌与过牌、接风、名次与升级、结算快照、超时托管。
 * 座位与队伍：seat 0..3 对应界面 1..4 号位；seat 0/2 为红队，seat 1/3 为蓝队。
 */

const crypto = require('node:crypto');
const {
  createDeck,
  shuffle,
  sortHand,
  isWild,
  singlePower,
  levelLabel,
  BIG_JOKER,
} = require('./cards');
const {
  TYPE_NAMES,
  evaluatePatterns,
  choosePattern,
  lowestSingle,
} = require('./rules');

const TEAM_NAMES = ['红队', '蓝队'];
const RANK_NAMES = ['头游', '二游', '三游', '末游'];
const MIN_TURN_SECONDS = 5;
const MAX_TURN_SECONDS = 300;

class GameError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'GameError';
    this.code = code;
  }
}

function teamOf(seat) {
  return seat % 2;
}

function partnerOf(seat) {
  return (seat + 2) % 4;
}

function clampTurnSeconds(value, fallback = 60) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_TURN_SECONDS, Math.max(MIN_TURN_SECONDS, Math.round(n)));
}

function cloneCard(card) {
  return { id: card.id, deck: card.deck, suit: card.suit, rank: card.rank };
}

/** 可用来还贡的牌：优先所有非逢人配且点数不大于 10 的牌；一张都没有时才是任意非逢人配牌。 */
function eligibleReturnCards(hand, levelRank) {
  const nonWild = hand.filter((c) => !isWild(c, levelRank));
  const low = nonWild.filter((c) => c.rank >= 2 && c.rank <= 10);
  return sortHand(low.length > 0 ? low : nonWild, levelRank);
}

class Game {
  /**
   * @param {object} opts
   * @param {Array<{id:string,name:string,seat:number}>} opts.players 四个座位，下标即座位 0..3
   * @param {number} opts.levelRank 本局级牌
   * @param {number} [opts.levelTeam] 本局打谁的级（0 红队 / 1 蓝队）
   * @param {number[]} [opts.teamLevels] 本局开始时两队级数
   * @param {number} [opts.turnSeconds] 每步倒计时
   * @param {object|null} [opts.prevResult] 上一局结算（用于进贡）
   * @param {number|null} [opts.firstSeat] 首局或抗贡后的测试用先手；正常首局随机
   * @param {Array|null} [opts.hands] 测试用构牌，四个数组；不传则洗牌发牌
   * @param {Function} [opts.rng]
   * @param {number} [opts.now]
   * @param {number} [opts.gameNumber]
   */
  constructor(opts = {}) {
    if (!Array.isArray(opts.players) || opts.players.length !== 4) {
      throw new GameError('BAD_PLAYERS', '开局需要四个座位都有玩家');
    }
    this.players = opts.players.map((p, seat) => ({ id: p.id, name: String(p.name || '玩家'), seat }));
    this.levelTeam = opts.levelTeam === 1 ? 1 : 0;
    this.teamLevels = Array.isArray(opts.teamLevels) && opts.teamLevels.length === 2
      ? opts.teamLevels.map((v) => Number(v) || 2)
      : [2, 2];
    this.levelRank = Number.isInteger(opts.levelRank) ? opts.levelRank : this.teamLevels[this.levelTeam];
    this.startLevels = this.teamLevels.slice();
    this.turnSeconds = clampTurnSeconds(opts.turnSeconds, 60);
    this.gameNumber = Number(opts.gameNumber) || 1;
    this.rng = typeof opts.rng === 'function' ? opts.rng : Math.random;
    this.lastNow = Number.isFinite(opts.now) ? opts.now : Date.now();
    this.startedAt = this.lastNow;
    this.seq = 0;
    this.log = [];
    this.phase = 'playing';
    this.currentSeat = null;
    this.turnDeadline = null;
    this.returnDeadline = null;
    this.topPlay = null;
    this.passCount = 0;
    this.trickActions = [null, null, null, null];
    this.finished = [];
    this.roundOver = false;
    this.result = null;
    this.turnCount = 0;
    this.tribute = {
      mode: 'none',
      anti: false,
      entries: [], // {fromSeat, toSeat, card, returned}
      leadSeat: null,
      returns: [], // 仅服务端/测试可见的还贡明细
    };

    if (Array.isArray(opts.hands)) {
      if (opts.hands.length !== 4 || opts.hands.some((h) => !Array.isArray(h))) {
        throw new GameError('BAD_HANDS', '测试构牌格式不正确');
      }
      this.hands = opts.hands.map((h) => sortHand(h.map(cloneCard), this.levelRank));
    } else {
      const deck = shuffle(createDeck(), this.rng);
      this.hands = [0, 1, 2, 3].map((seat) => sortHand(deck.slice(seat * 27, (seat + 1) * 27), this.levelRank));
    }

    this.logMessage(`第 ${this.gameNumber} 局开始 · 本局打 ${levelLabel(this.levelRank)} · 每步 ${this.turnSeconds} 秒`);
    this.prepareTribute(opts.prevResult || null, opts.firstSeat);
  }

  // ------------------------------------------------------------------ 日志
  now(now) {
    this.lastNow = Number.isFinite(now) ? now : Math.max(this.lastNow, Date.now());
    return this.lastNow;
  }

  logMessage(text, extra = {}) {
    this.seq += 1;
    this.log.push({ seq: this.seq, at: this.lastNow, text, ...extra });
    if (this.log.length > 400) this.log.splice(0, this.log.length - 400);
  }

  playerName(seat) {
    return this.players[seat] ? this.players[seat].name : '玩家';
  }

  playerId(seat) {
    return this.players[seat] ? this.players[seat].id : null;
  }

  activeSeats() {
    return [0, 1, 2, 3].filter((s) => this.hands[s].length > 0);
  }

  nextActiveAfter(seat, active = this.activeSeats()) {
    for (let step = 1; step <= 4; step += 1) {
      const candidate = (seat + step) % 4;
      if (active.includes(candidate)) return candidate;
    }
    return null;
  }

  // ------------------------------------------------------------ 进贡/还贡
  highestTributeCard(hand) {
    const candidates = sortHand(hand, this.levelRank).filter((c) => !isWild(c, this.levelRank));
    if (candidates.length === 0) return null;
    return candidates[candidates.length - 1];
  }

  moveCard(fromSeat, toSeat, card) {
    this.hands[fromSeat] = this.hands[fromSeat].filter((c) => c.id !== card.id);
    this.hands[toSeat].push(cloneCard(card));
    this.hands[toSeat] = sortHand(this.hands[toSeat], this.levelRank);
  }

  prepareTribute(prevResult, firstSeatOverride) {
    const now = this.lastNow;

    // 首局、上一局被中止、或上一局刚刚过 A 结束整场（新的一场重新开始）时：不进贡，随机先手
    if (!prevResult || prevResult.matchReset || !Array.isArray(prevResult.ranking) || prevResult.ranking.length !== 4) {
      const starter = Number.isInteger(firstSeatOverride) && firstSeatOverride >= 0 && firstSeatOverride <= 3
        ? firstSeatOverride
        : Math.floor(this.rng() * 4);
      this.logMessage(`首局随机由 ${this.playerName(starter)} 先出牌`);
      this.beginPlay(starter, now);
      return;
    }

    const order = prevResult.ranking.map((r) => r.seat);
    const [headSeat, secondSeat, thirdSeat, lastSeat] = order;
    const isDoubleDown = Boolean(prevResult.doubleDown) || partnerOf(headSeat) === secondSeat;
    const mode = isDoubleDown ? 'double' : 'single';
    const payers = isDoubleDown ? [thirdSeat, lastSeat] : [lastSeat];

    // 抗贡：进贡方合计握有两张大王（双下时两人合计，一人一张也算）
    const bigJokers = payers.reduce(
      (sum, seat) => sum + this.hands[seat].filter((c) => c.rank === BIG_JOKER).length,
      0,
    );

    if (bigJokers >= 2) {
      this.tribute.mode = mode;
      this.tribute.anti = true;
      this.tribute.leadSeat = headSeat;
      this.logMessage(`${payers.map((s) => this.playerName(s)).join('、')} 握有两张大王，抗贡成功！本局不进贡，由头游 ${this.playerName(headSeat)} 先出牌`, { kind: 'tribute' });
      this.beginPlay(headSeat, now);
      return;
    }

    const picks = [];
    for (const seat of payers) {
      const card = this.highestTributeCard(this.hands[seat]);
      if (card) picks.push({ fromSeat: seat, card });
    }
    if (picks.length === 0) {
      this.tribute.leadSeat = headSeat;
      this.beginPlay(headSeat, now);
      return;
    }

    let entries;
    if (isDoubleDown && picks.length === 2) {
      const [a, b] = picks;
      const pa = singlePower(a.card, this.levelRank);
      const pb = singlePower(b.card, this.levelRank);
      let toHead;
      let toSecond;
      if (pa !== pb) {
        toHead = pa > pb ? a : b;
        toSecond = pa > pb ? b : a;
      } else {
        // 两张进贡牌一样大：坐在头游下家（顺时针下一家）的那位给头游
        const nextAfterHead = (headSeat + 1) % 4;
        toHead = a.fromSeat === nextAfterHead ? a : b;
        toSecond = toHead === a ? b : a;
      }
      entries = [
        { fromSeat: toHead.fromSeat, toSeat: headSeat, card: cloneCard(toHead.card), returned: false },
        { fromSeat: toSecond.fromSeat, toSeat: secondSeat, card: cloneCard(toSecond.card), returned: false },
      ];
      this.tribute.leadSeat = toHead.fromSeat;
    } else {
      const pick = picks[0];
      entries = [{ fromSeat: pick.fromSeat, toSeat: headSeat, card: cloneCard(pick.card), returned: false }];
      this.tribute.leadSeat = pick.fromSeat;
    }

    this.tribute.mode = mode;
    this.tribute.entries = entries;
    for (const entry of entries) {
      this.moveCard(entry.fromSeat, entry.toSeat, entry.card);
      this.logMessage(
        `${this.playerName(entry.fromSeat)} 向 ${this.playerName(entry.toSeat)} 进贡`,
        { kind: 'tribute', card: cloneCard(entry.card) },
      );
    }
    // 还贡阶段：收到贡牌的人各还一张
    this.phase = 'return';
    this.returnDeadline = now + this.turnSeconds * 1000;
    this.logMessage(`等待 ${entries.map((e) => this.playerName(e.toSeat)).join('、')} 还贡（还贡牌不公开）`);
  }

  pendingTributeEntries() {
    return this.tribute.entries.filter((e) => !e.returned);
  }

  getReturnContext(seat) {
    const entry = this.pendingTributeEntries().find((e) => e.toSeat === seat);
    if (!entry) return null;
    return {
      toSeat: entry.fromSeat,
      toName: this.playerName(entry.fromSeat),
      eligibleCardIds: eligibleReturnCards(this.hands[seat], this.levelRank).map((c) => c.id),
    };
  }

  submitReturn(seat, cardId, nowArg, { auto = false } = {}) {
    const now = this.now(nowArg);
    if (this.roundOver || this.phase !== 'return') {
      throw new GameError('PHASE', '当前不在还贡阶段');
    }
    const entry = this.pendingTributeEntries().find((e) => e.toSeat === seat);
    if (!entry) throw new GameError('NOT_RETURNING', '现在不需要你还贡');
    const eligible = eligibleReturnCards(this.hands[seat], this.levelRank);
    const card = eligible.find((c) => c.id === cardId);
    if (!card) {
      throw new GameError('INVALID_RETURN', '请还一张不大于 10 的牌（逢人配不能还；若没有不大于 10 的牌，可还任意非逢人配的牌）');
    }
    this.moveCard(seat, entry.fromSeat, card);
    entry.returned = true;
    this.tribute.returns.push({ fromSeat: seat, toSeat: entry.fromSeat, card: cloneCard(card), auto });
    this.logMessage(`${this.playerName(seat)} 已向 ${this.playerName(entry.fromSeat)} 还贡（还贡牌不公开）`);
    if (this.pendingTributeEntries().length === 0) {
      const lead = this.tribute.leadSeat;
      this.logMessage(`进贡还贡完成，由 ${this.playerName(lead)} 先出牌`);
      this.beginPlay(lead, now);
    }
    return { kind: 'return', seat, toSeat: entry.fromSeat, card: cloneCard(card), auto };
  }

  beginPlay(leadSeat, now) {
    this.phase = 'playing';
    this.returnDeadline = null;
    this.currentSeat = leadSeat;
    this.topPlay = null;
    this.passCount = 0;
    this.trickActions = [null, null, null, null];
    this.turnDeadline = now + this.turnSeconds * 1000;
  }

  // ------------------------------------------------------------ 出牌 / 过牌
  serializeAction(action) {
    if (!action) return null;
    const base = {
      type: action.type,
      seat: action.seat,
      playerId: this.playerId(action.seat),
      name: this.playerName(action.seat),
      auto: Boolean(action.auto),
      at: action.at,
    };
    if (action.type === 'play') {
      return {
        ...base,
        cards: action.cards.map(cloneCard),
        pattern: action.pattern,
        rank: action.rank,
        rankLabel: action.rankLabel,
      };
    }
    return base;
  }

  play(seat, cardIds, { declaredType = null, now: nowArg, auto = false } = {}) {
    const now = this.now(nowArg);
    if (this.roundOver || this.phase !== 'playing') {
      throw new GameError('PHASE', '当前不在出牌阶段');
    }
    if (seat !== this.currentSeat) {
      throw new GameError('NOT_YOUR_TURN', '还没轮到你出牌');
    }
    if (!Array.isArray(cardIds) || cardIds.length === 0) {
      throw new GameError('INVALID_PLAY', '请先选择要出的牌');
    }
    const ids = cardIds.map((id) => String(id));
    if (new Set(ids).size !== ids.length) {
      throw new GameError('INVALID_PLAY', '选中的牌有重复，请重新选择');
    }
    const hand = this.hands[seat];
    const byId = new Map(hand.map((c) => [c.id, c]));
    const cards = [];
    for (const id of ids) {
      const card = byId.get(id);
      if (!card) throw new GameError('CARD_NOT_IN_HAND', '你手中没有这张牌，请刷新后重试');
      cards.push(card);
    }

    const target = this.topPlay ? this.topPlay.pattern : null;
    const patterns = evaluatePatterns(cards, this.levelRank);
    if (patterns.length === 0) {
      throw new GameError('INVALID_PLAY', '这手牌不构成合法牌型');
    }
    if (declaredType && !patterns.some((p) => p.type === declaredType)) {
      throw new GameError('INVALID_PLAY', '这手牌不能按所选牌型打出');
    }
    const pattern = choosePattern(patterns, target, declaredType || null);
    if (!pattern) {
      throw new GameError('INVALID_PLAY', target ? '这手牌压不过当前牌，请换牌或选择“不出”' : '这手牌不是合法牌型');
    }

    const idSet = new Set(ids);
    this.hands[seat] = hand.filter((c) => !idSet.has(c.id));
    const action = {
      type: 'play',
      seat,
      cards: cards.map(cloneCard),
      pattern,
      auto: Boolean(auto),
      at: now,
    };
    this.trickActions[seat] = action;
    this.topPlay = {
      seat,
      playerId: this.playerId(seat),
      name: this.playerName(seat),
      cards: cards.map(cloneCard),
      pattern,
      auto: Boolean(auto),
    };
    this.passCount = 0;
    this.turnCount += 1;
    this.logMessage(
      `${this.playerName(seat)} 打出${pattern.label}${auto ? '（超时自动）' : ''}`,
      { kind: 'play', seat, cards: action.cards, pattern, auto: Boolean(auto) },
    );

    if (this.hands[seat].length === 0) {
      this.finished.push(seat);
      action.rank = this.finished.length;
      action.rankLabel = RANK_NAMES[action.rank - 1];
      this.logMessage(`${this.playerName(seat)} 出完了，获得${action.rankLabel}`, { kind: 'finish', seat, rank: action.rank });
    }

    if (this.checkRoundEnd(now)) {
      return { kind: 'play', seat, action: this.serializeAction(action), roundOver: true, result: this.result };
    }

    const next = this.nextActiveAfter(seat);
    this.currentSeat = next;
    this.turnDeadline = now + this.turnSeconds * 1000;
    return { kind: 'play', seat, action: this.serializeAction(action), nextSeat: next, roundOver: false };
  }

  pass(seat, { now: nowArg, auto = false } = {}) {
    const now = this.now(nowArg);
    if (this.roundOver || this.phase !== 'playing') {
      throw new GameError('PHASE', '当前不在出牌阶段');
    }
    if (seat !== this.currentSeat) {
      throw new GameError('NOT_YOUR_TURN', '还没轮到你操作');
    }
    if (!this.topPlay) {
      throw new GameError('CANNOT_PASS_LEAD', '你是本轮领出者，必须出牌');
    }

    const action = { type: 'pass', seat, auto: Boolean(auto), at: now };
    this.trickActions[seat] = action;
    this.passCount += 1;
    this.logMessage(`${this.playerName(seat)} 不出${auto ? '（超时自动）' : ''}`, { kind: 'pass', seat, auto: Boolean(auto) });

    const topSeat = this.topPlay.seat;
    const activeCount = this.activeSeats().length;
    const threshold = activeCount - (this.hands[topSeat].length > 0 ? 1 : 0);

    if (this.passCount >= threshold) {
      let leadSeat = null;
      let jiefeng = false;
      if (this.hands[topSeat].length > 0) {
        leadSeat = topSeat;
      } else {
        const partner = partnerOf(topSeat);
        if (this.hands[partner].length > 0) {
          leadSeat = partner;
          jiefeng = true;
          this.logMessage(`${this.playerName(partner)} 接风，获得出牌权`, { kind: 'jiefeng', seat: partner });
        } else if (this.checkRoundEnd(now)) {
          return { kind: 'pass', seat, action: this.serializeAction(action), roundOver: true, result: this.result };
        } else {
          leadSeat = this.nextActiveAfter(topSeat);
        }
      }
      if (leadSeat === null) {
        if (this.checkRoundEnd(now)) {
          return { kind: 'pass', seat, action: this.serializeAction(action), roundOver: true, result: this.result };
        }
        throw new GameError('STATE_ERROR', '没有可继续出牌的玩家');
      }
      this.topPlay = null;
      this.passCount = 0;
      this.trickActions = [null, null, null, null];
      this.currentSeat = leadSeat;
      this.turnDeadline = now + this.turnSeconds * 1000;
      this.logMessage(`本轮结束，${this.playerName(leadSeat)} 重新领出${jiefeng ? '（接风）' : ''}`, { kind: 'trick' });
      return {
        kind: 'pass',
        seat,
        action: this.serializeAction(action),
        cleared: true,
        nextSeat: leadSeat,
        roundOver: false,
      };
    }

    const next = this.nextActiveAfter(seat);
    this.currentSeat = next;
    this.turnDeadline = now + this.turnSeconds * 1000;
    return { kind: 'pass', seat, action: this.serializeAction(action), cleared: false, nextSeat: next, roundOver: false };
  }

  // ------------------------------------------------------------ 结算
  checkRoundEnd(nowArg) {
    const now = this.now(nowArg);
    if (this.roundOver) return true;
    if (this.finished.length < 2) return false;
    const head = this.finished[0];
    const winnersBothOut = this.finished.includes(partnerOf(head));
    if (!winnersBothOut && this.finished.length < 3) return false;
    this.finalizeRound(now);
    return true;
  }

  finalizeRound(now) {
    const finished = this.finished.slice();
    const remaining = [0, 1, 2, 3]
      .filter((s) => !finished.includes(s))
      .sort((a, b) => this.hands[a].length - this.hands[b].length || a - b);
    const rankingSeats = [...finished, ...remaining];
    const headSeat = rankingSeats[0];
    const winnerTeam = teamOf(headSeat);
    const partnerSeat = partnerOf(headSeat);
    const partnerPosition = rankingSeats.indexOf(partnerSeat) + 1; // 2 / 3 / 4
    const upgrade = partnerPosition === 2 ? 3 : partnerPosition === 3 ? 2 : 1;
    const doubleDown = partnerPosition === 2;
    const before = this.teamLevels.slice();
    const after = before.slice();
    after[winnerTeam] = Math.min(14, before[winnerTeam] + upgrade);
    // 打自己的 A 时拿到头游且队友不是末游，才算过 A、赢下整场
    const passedA = before[winnerTeam] === 14
      && this.levelTeam === winnerTeam
      && partnerPosition !== 4;
    let nextTeamLevels;
    let nextLevelTeam;
    let nextLevelRank;
    let matchReset = false;
    if (passedA) {
      matchReset = true;
      nextTeamLevels = [2, 2];
      nextLevelTeam = 0;
      nextLevelRank = 2;
    } else {
      nextTeamLevels = after.slice();
      nextLevelTeam = winnerTeam;
      nextLevelRank = after[winnerTeam];
    }

    const ranking = rankingSeats.map((seat, index) => ({
      seat,
      playerId: this.playerId(seat),
      name: this.playerName(seat),
      team: teamOf(seat),
      rank: index + 1,
      rankLabel: RANK_NAMES[index],
      cardsLeft: this.hands[seat].length,
      finished: finished.includes(seat),
    }));
    const revealedHands = [0, 1, 2, 3]
      .filter((s) => this.hands[s].length > 0)
      .map((s) => ({ seat: s, cards: this.hands[s].map(cloneCard) }));

    this.roundOver = true;
    this.phase = 'ended';
    this.currentSeat = null;
    this.turnDeadline = null;
    this.returnDeadline = null;
    this.logMessage(
      passedA
        ? `本局结束：${TEAM_NAMES[winnerTeam]}拿下头游并成功过 A，赢下整场！`
        : `本局结束：${TEAM_NAMES[winnerTeam]}获胜，升 ${upgrade} 级，下一局打 ${levelLabel(nextLevelRank)}`,
      { kind: 'roundEnd', winnerTeam, upgrade, passedA },
    );
    this.result = {
      id: `${this.gameNumber}-${this.startedAt}-${crypto.randomBytes(4).toString('hex')}`,
      gameNumber: this.gameNumber,
      winnerTeam,
      winnerLabel: TEAM_NAMES[winnerTeam],
      upgrade,
      doubleDown,
      passedA,
      matchReset,
      firstSeat: headSeat,
      partnerSeat,
      partnerPosition,
      turnSeconds: this.turnSeconds,
      startedAt: this.startedAt,
      endedAt: now,
      ranking,
      revealedHands,
      levelBefore: {
        levelTeam: this.levelTeam,
        levelRank: this.levelRank,
        teamLevels: before,
      },
      levelsAfter: after,
      nextTeamLevels,
      nextLevelTeam,
      nextLevelRank,
    };
  }

  // ------------------------------------------------------------ 超时托管
  /**
   * 处理到期动作：还贡阶段自动还最小合法牌；出牌阶段跟牌自动不出、领出自动打最小单张。
   * 返回 null 表示尚未到期；否则返回事件对象（可能是组合事件）。
   */
  handleTimeout(nowArg) {
    const now = this.now(nowArg);
    if (this.roundOver) return null;
    if (this.phase === 'return') {
      if (this.returnDeadline == null || now < this.returnDeadline) return null;
      const pendingSeats = Array.from(new Set(this.pendingTributeEntries().map((e) => e.toSeat)));
      const events = [];
      for (const s of pendingSeats) {
        if (this.phase !== 'return' || this.roundOver) break;
        if (!this.pendingTributeEntries().some((e) => e.toSeat === s)) continue;
        const eligible = eligibleReturnCards(this.hands[s], this.levelRank);
        if (eligible.length === 0) continue;
        events.push(this.submitReturn(s, eligible[0].id, now, { auto: true }));
      }
      return { kind: 'returnTimeout', events };
    }
    if (this.phase === 'playing' && this.turnDeadline != null && now >= this.turnDeadline) {
      const seat = this.currentSeat;
      if (this.topPlay === null) {
        const card = lowestSingle(this.hands[seat], this.levelRank);
        if (!card) return null;
        return { ...this.play(seat, [card.id], { now, auto: true }), kind: 'leadTimeout' };
      }
      return { ...this.pass(seat, { now, auto: true }), kind: 'passTimeout' };
    }
    return null;
  }

  // ------------------------------------------------------------ 脱敏状态
  /** 所有玩家/旁观者都能看到的公开对局状态（绝不含任何未出完的手牌）。 */
  getPublicState() {
    const pending = this.phase === 'return' ? this.pendingTributeEntries() : [];
    return {
      gameNumber: this.gameNumber,
      phase: this.phase,
      levelRank: this.levelRank,
      levelTeam: this.levelTeam,
      teamLevels: this.startLevels.slice(),
      turnSeconds: this.turnSeconds,
      currentSeat: this.currentSeat,
      turnDeadline: this.turnDeadline,
      returnDeadline: this.returnDeadline,
      topPlay: this.topPlay ? {
        seat: this.topPlay.seat,
        playerId: this.topPlay.playerId,
        name: this.topPlay.name,
        cards: this.topPlay.cards.map(cloneCard),
        pattern: this.topPlay.pattern,
        auto: Boolean(this.topPlay.auto),
      } : null,
      trickActions: this.trickActions.map((a) => this.serializeAction(a)),
      handCounts: this.hands.map((h) => h.length),
      finished: this.finished.map((seat, index) => ({
        seat,
        rank: index + 1,
        rankLabel: RANK_NAMES[index],
        name: this.playerName(seat),
      })),
      pendingReturnSeats: Array.from(new Set(pending.map((e) => e.toSeat))),
      tribute: {
        mode: this.tribute.mode,
        anti: this.tribute.anti,
        leadSeat: this.tribute.leadSeat,
        entries: this.tribute.entries.map((e) => ({
          fromSeat: e.fromSeat,
          toSeat: e.toSeat,
          card: cloneCard(e.card),
          returned: e.returned,
        })),
      },
      obligations: pending.map((e) => ({
        fromSeat: e.toSeat,
        toSeat: e.fromSeat,
        fromName: this.playerName(e.toSeat),
        toName: this.playerName(e.fromSeat),
      })),
      log: this.log.slice(-100).map((e) => ({
        ...e,
        ...(e.cards ? { cards: e.cards.map(cloneCard) } : {}),
        ...(e.card ? { card: cloneCard(e.card) } : {}),
      })),
      roundOver: this.roundOver,
    };
  }

  /** 某个座位视角的私有信息：自己的手牌 + 还贡义务。seat 为 null 表示旁观者。 */
  getPlayerState(seat) {
    if (!Number.isInteger(seat) || seat < 0 || seat > 3) {
      return { hand: null, myReturn: null };
    }
    const context = this.phase === 'return' ? this.getReturnContext(seat) : null;
    return {
      hand: sortHand(this.hands[seat], this.levelRank).map(cloneCard),
      myReturn: context ? {
        seat,
        toSeat: context.toSeat,
        toName: context.toName,
        eligibleCardIds: context.eligibleCardIds,
        deadline: this.returnDeadline,
      } : null,
    };
  }
}

module.exports = {
  Game,
  GameError,
  TEAM_NAMES,
  RANK_NAMES,
  MIN_TURN_SECONDS,
  MAX_TURN_SECONDS,
  clampTurnSeconds,
  teamOf,
  partnerOf,
  eligibleReturnCards,
};
