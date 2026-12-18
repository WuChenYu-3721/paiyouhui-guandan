'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  Game,
  eligibleReturnCards,
  TEAM_NAMES,
} = require('../server/game/game');
const { cards, ids, players, seededRng } = require('./helpers');

function makeGame(hands, opts = {}) {
  return new Game({
    players: players(),
    levelRank: opts.levelRank ?? 2,
    levelTeam: opts.levelTeam ?? 0,
    teamLevels: opts.teamLevels ?? [2, 2],
    turnSeconds: opts.turnSeconds ?? 30,
    prevResult: opts.prevResult ?? null,
    firstSeat: opts.firstSeat ?? 0,
    hands,
    now: opts.now ?? 1000,
    gameNumber: opts.gameNumber ?? 1,
    rng: opts.rng,
  });
}

function handIds(hand, spec) {
  return ids(cards(spec)).filter((id) => hand.some((c) => c.id === id));
}

function expectCode(fn, code) {
  assert.throws(fn, (err) => {
    assert.equal(err.code, code);
    return true;
  });
}

// ------------------------------------------------------------------ 发牌与脱敏

test('首局发牌：108 张不重复、每人 27 张、随机/指定先手、隐藏信息不泄露', () => {
  const game = makeGame(null, { firstSeat: 2, turnSeconds: 30, now: 1000 });
  assert.equal(game.phase, 'playing');
  assert.equal(game.currentSeat, 2);
  assert.equal(game.turnDeadline, 1000 + 30 * 1000);
  const allIds = game.hands.flat().map((c) => c.id);
  assert.equal(allIds.length, 108);
  assert.equal(new Set(allIds).size, 108);
  assert.deepEqual(game.hands.map((h) => h.length), [27, 27, 27, 27]);
  assert.equal(game.tribute.mode, 'none');

  const pub = game.getPublicState();
  const pubJson = JSON.stringify(pub);
  for (const id of allIds) {
    assert.equal(pubJson.includes(id), false, `公开状态不应出现手牌 ${id}`);
  }
  for (let seat = 0; seat < 4; seat += 1) {
    const priv = game.getPlayerState(seat);
    assert.equal(priv.hand.length, 27);
    const ownIds = new Set(game.hands[seat].map((c) => c.id));
    assert.deepEqual(new Set(priv.hand.map((c) => c.id)), ownIds);
    for (let other = 0; other < 4; other += 1) {
      if (other === seat) continue;
      for (const card of game.hands[other]) {
        assert.equal(priv.hand.some((c) => c.id === card.id), false);
      }
    }
  }
  assert.deepEqual(game.getPlayerState(-1), { hand: null, myReturn: null });
  assert.equal(pub.handCounts.reduce((a, b) => a + b, 0), 108);
});

test('首局用确定性随机数也能完整发牌，四手无重复', () => {
  const game = new Game({
    players: players(),
    levelRank: 2,
    teamLevels: [2, 2],
    turnSeconds: 60,
    now: 5000,
    rng: seededRng(42),
  });
  const allIds = game.hands.flat().map((c) => c.id);
  assert.equal(new Set(allIds).size, 108);
  assert.deepEqual(game.hands.map((h) => h.length), [27, 27, 27, 27]);
  assert.ok(game.currentSeat >= 0 && game.currentSeat <= 3);
  assert.equal(game.turnDeadline, 5000 + 60 * 1000);
});

// ------------------------------------------------------------------ 基础出牌流程

test('出牌、跟牌、过牌：一轮结束后由最后出牌者重新领出，领出者不能不出', () => {
  const hands = [
    cards('S3 S4'),
    cards('S5 S6'),
    cards('S8 S9'),
    cards('S10 S11'),
  ];
  const game = makeGame(hands, { turnSeconds: 30, now: 1000 });
  expectCode(() => game.pass(0, { now: 1000 }), 'CANNOT_PASS_LEAD');
  expectCode(() => game.play(1, [hands[1][0].id], { now: 1000 }), 'NOT_YOUR_TURN');
  expectCode(() => game.play(0, [], { now: 1000 }), 'INVALID_PLAY');
  expectCode(() => game.play(0, [hands[1][0].id], { now: 1000 }), 'CARD_NOT_IN_HAND');
  // 领出 S3
  game.play(0, [hands[0][0].id], { now: 2000 });
  assert.equal(game.topPlay.seat, 0);
  assert.equal(game.topPlay.pattern.type, 'single');
  assert.equal(game.topPlay.pattern.power, 3);
  assert.equal(game.hands[0].length, 1);
  assert.equal(game.currentSeat, 1);
  assert.equal(game.turnDeadline, 2000 + 30 * 1000);
  // 座位 1 不出，座位 2 用 S8 压上，座位 3、0、1 都不出 → 一轮结束
  game.pass(1, { now: 3000 });
  game.play(2, [hands[2][0].id], { now: 4000 });
  assert.equal(game.topPlay.seat, 2);
  assert.equal(game.currentSeat, 3);
  let res = game.pass(3, { now: 5000 });
  assert.equal(res.cleared, false);
  res = game.pass(0, { now: 6000 });
  assert.equal(res.cleared, false);
  res = game.pass(1, { now: 7000 });
  assert.equal(res.cleared, true);
  assert.equal(res.nextSeat, 2);
  assert.equal(game.topPlay, null);
  assert.equal(game.passCount, 0);
  assert.deepEqual(game.trickActions, [null, null, null, null]);
  assert.equal(game.currentSeat, 2);
  assert.equal(game.turnDeadline, 7000 + 30 * 1000);
  expectCode(() => game.pass(2, { now: 8000 }), 'CANNOT_PASS_LEAD');
  // 座位 2 重新领出 S9，座位 3 可以用 S10 压
  game.play(2, [hands[2][1].id], { now: 9000 });
  assert.equal(game.currentSeat, 3);
  game.play(3, [hands[3][0].id], { now: 10000 });
  assert.equal(game.topPlay.pattern.power, 10);
  // 日志顺序记录
  assert.ok(game.log.some((l) => l.kind === 'trick'));
});

test('跟牌校验：牌型不符、压不过、同牌重复都会被拒绝且手牌不变', () => {
  const hands = [
    cards('S9 S3'),
    cards('S5 S5 S6'),
    cards('S10 S10'),
    cards('S14 S14'),
  ];
  const game = makeGame(hands, { now: 1000 });
  game.play(0, [hands[0][0].id], { now: 2000 }); // 领出 S9
  expectCode(() => game.play(1, [hands[1][0].id, hands[1][1].id], { now: 3000 }), 'INVALID_PLAY'); // 一对 5 不能压单张
  expectCode(() => game.play(1, [hands[1][2].id], { now: 3000 }), 'INVALID_PLAY'); // 单 6 压不过 9
  expectCode(() => game.play(1, [hands[1][0].id, hands[1][0].id], { now: 3000 }), 'INVALID_PLAY'); // 重复选牌
  assert.equal(game.hands[1].length, 3);
  assert.equal(game.currentSeat, 1);
  // 用一对 10 或单张更大牌都能压；这里座位 1 不出
  const res = game.pass(1, { now: 4000 });
  assert.equal(res.cleared, false);
  assert.equal(game.currentSeat, 2);
  // 座位 2 用单张 10 压 9
  game.play(2, [hands[2][0].id], { now: 5000 });
  assert.equal(game.topPlay.pattern.power, 10);
  // 座位 0 领出的 9 被压后不能用 3 压 10
  expectCode(() => game.play(3, [hands[3][0].id, hands[3][1].id], { now: 6000 }), 'INVALID_PLAY');
});

// ------------------------------------------------------------------ 接风、名次与升级

test('接风 + 双下：头游出完后对家接风，搭档随后出完，升 3 级', () => {
  const hands = [
    cards('S10'),
    cards('S3 S4'),
    cards('S5 S6'),
    cards('S7 S8 S9'),
  ];
  const game = makeGame(hands, { now: 1000, gameNumber: 1 });
  game.play(0, [hands[0][0].id], { now: 2000 });
  assert.deepEqual(game.finished, [0]);
  assert.equal(game.roundOver, false);
  assert.equal(game.currentSeat, 1);
  game.pass(1, { now: 3000 });
  game.pass(2, { now: 4000 });
  const res = game.pass(3, { now: 5000 });
  assert.equal(res.cleared, true);
  assert.equal(res.nextSeat, 2); // 对家接风
  assert.equal(game.currentSeat, 2);
  assert.ok(game.log.some((l) => l.kind === 'jiefeng'));
  assert.equal(game.checkRoundEnd(5100), false);
  game.play(2, [hands[2][0].id], { now: 6000 });
  assert.equal(game.currentSeat, 3);
  game.pass(3, { now: 7000 });
  const res2 = game.pass(1, { now: 8000 });
  assert.equal(res2.cleared, true);
  assert.equal(game.currentSeat, 2);
  const playRes = game.play(2, [hands[2][1].id], { now: 9000 });
  assert.equal(playRes.roundOver, true);
  assert.equal(game.roundOver, true);
  assert.equal(game.phase, 'ended');
  const r = game.result;
  assert.equal(r.winnerTeam, 0);
  assert.equal(r.winnerLabel, TEAM_NAMES[0]);
  assert.equal(r.doubleDown, true);
  assert.equal(r.upgrade, 3);
  assert.equal(r.firstSeat, 0);
  assert.equal(r.partnerSeat, 2);
  assert.equal(r.partnerPosition, 2);
  assert.deepEqual(r.ranking.map((x) => x.seat), [0, 2, 1, 3]);
  assert.deepEqual(r.ranking.map((x) => x.rankLabel), ['头游', '二游', '三游', '末游']);
  assert.deepEqual(r.levelBefore.teamLevels, [2, 2]);
  assert.deepEqual(r.levelsAfter, [5, 2]);
  assert.deepEqual(r.nextTeamLevels, [5, 2]);
  assert.equal(r.nextLevelTeam, 0);
  assert.equal(r.nextLevelRank, 5);
  assert.equal(r.passedA, false);
  assert.equal(r.matchReset, false);
  assert.equal(game.currentSeat, null);
  assert.equal(game.turnDeadline, null);
  // 结算后公开亮出未出完玩家的手牌，已出完的玩家没有剩余手牌
  assert.deepEqual(r.revealedHands.map((h) => h.seat).sort(), [1, 3]);
  assert.equal(r.revealedHands.find((h) => h.seat === 1).cards.length, 2);
  assert.equal(r.revealedHands.find((h) => h.seat === 3).cards.length, 3);
});

test('单下（头游 + 三游）：升 2 级；接风后对手先出完，己方三游出完立即结束', () => {
  const hands = [
    cards('S14'),
    cards('S6 S6'),
    cards('S3 S3 S13'),
    cards('S5 S7'),
  ];
  const game = makeGame(hands, { now: 1000 });
  game.play(0, [hands[0][0].id], { now: 2000 });
  game.pass(1, { now: 3000 });
  game.pass(2, { now: 4000 });
  let res = game.pass(3, { now: 5000 });
  assert.equal(res.nextSeat, 2);
  // 丙领出一对 3
  game.play(2, [hands[2][0].id, hands[2][1].id], { now: 6000 });
  assert.equal(game.currentSeat, 3);
  game.pass(3, { now: 7000 });
  // 乙用一对 6 压，出完 → 第二个出完
  game.play(1, [hands[1][0].id, hands[1][1].id], { now: 8000 });
  assert.deepEqual(game.finished, [0, 1]);
  assert.equal(game.roundOver, false);
  assert.equal(game.currentSeat, 2);
  game.pass(2, { now: 9000 });
  res = game.pass(3, { now: 10000 });
  assert.equal(res.cleared, true);
  assert.equal(res.nextSeat, 3); // 乙的对家丁接风
  assert.equal(game.currentSeat, 3);
  // 丁出 S5（还剩 S7），丙用 S13 压并出完 → 第三个出完，比赛结束
  game.play(3, [hands[3][0].id], { now: 11000 });
  assert.equal(game.currentSeat, 2);
  const end = game.play(2, [hands[2][2].id], { now: 12000 });
  assert.equal(end.roundOver, true);
  const r = game.result;
  assert.deepEqual(r.ranking.map((x) => x.seat), [0, 1, 2, 3]);
  assert.equal(r.winnerTeam, 0);
  assert.equal(r.partnerPosition, 3);
  assert.equal(r.upgrade, 2);
  assert.equal(r.doubleDown, false);
  assert.deepEqual(r.levelsAfter, [4, 2]);
  assert.equal(r.nextLevelTeam, 0);
  assert.equal(r.nextLevelRank, 4);
});

test('单下（头游 + 末游）：只升 1 级；第三名出完后对家自动垫底', () => {
  const hands = [
    cards('S14'),
    cards('S6 S6'),
    cards('S3 S3 S4'),
    cards('S7 S7'),
  ];
  const game = makeGame(hands, { now: 1000 });
  game.play(0, [hands[0][0].id], { now: 2000 });
  game.pass(1, { now: 3000 });
  game.pass(2, { now: 4000 });
  let res = game.pass(3, { now: 5000 });
  assert.equal(res.nextSeat, 2);
  game.play(2, [hands[2][0].id, hands[2][1].id], { now: 6000 }); // 丙出一对 3，还剩 S4
  game.pass(3, { now: 7000 });
  game.play(1, [hands[1][0].id, hands[1][1].id], { now: 8000 }); // 乙一对 6 出完，二游
  assert.deepEqual(game.finished, [0, 1]);
  assert.equal(game.currentSeat, 2);
  game.pass(2, { now: 9000 });
  res = game.pass(3, { now: 10000 });
  assert.equal(res.cleared, true);
  assert.equal(res.nextSeat, 3); // 乙的对家丁接风
  game.play(3, [hands[3][0].id, hands[3][1].id], { now: 11000 }); // 丁一对 7 出完，三游
  assert.equal(game.roundOver, true);
  const r = game.result;
  assert.deepEqual(r.ranking.map((x) => x.seat), [0, 1, 3, 2]);
  assert.equal(r.winnerTeam, 0);
  assert.equal(r.partnerPosition, 4);
  assert.equal(r.upgrade, 1);
  assert.equal(r.doubleDown, false);
  assert.deepEqual(r.levelsAfter, [3, 2]);
  assert.equal(r.nextLevelTeam, 0);
  assert.equal(r.nextLevelRank, 3);
});

// ------------------------------------------------------------------ 打 A / 过 A

test('打自己的 A 且队友不是末游才过 A；过 A 后下一局双方回到 2', () => {
  const hands = [
    cards('S3'),
    cards('S6 S6'),
    cards('S4'),
    cards('S7 S8 S9'),
  ];
  const game = makeGame(hands, {
    levelRank: 14, levelTeam: 0, teamLevels: [14, 9], now: 1000,
  });
  game.play(0, [hands[0][0].id], { now: 2000 });
  game.pass(1, { now: 3000 });
  game.pass(2, { now: 4000 });
  game.pass(3, { now: 5000 });
  assert.equal(game.currentSeat, 2);
  game.play(2, [hands[2][0].id], { now: 6000 });
  assert.equal(game.roundOver, true);
  const r = game.result;
  assert.equal(r.doubleDown, true);
  assert.equal(r.winnerTeam, 0);
  assert.equal(r.passedA, true);
  assert.equal(r.matchReset, true);
  assert.deepEqual(r.levelBefore.teamLevels, [14, 9]);
  assert.deepEqual(r.levelsAfter, [14, 9]); // 封顶在 A
  assert.deepEqual(r.nextTeamLevels, [2, 2]);
  assert.equal(r.nextLevelTeam, 0);
  assert.equal(r.nextLevelRank, 2);
});

test('打自己的 A 但队友末游不算过 A，下一局继续打 A', () => {
  const hands = [
    cards('S13'),
    cards('S6 S6'),
    cards('S3 S3 S4'),
    cards('S7 S7'),
  ];
  const game = makeGame(hands, {
    levelRank: 14, levelTeam: 0, teamLevels: [14, 9], now: 1000,
  });
  game.play(0, [hands[0][0].id], { now: 2000 });
  game.pass(1, { now: 3000 });
  game.pass(2, { now: 4000 });
  game.pass(3, { now: 5000 });
  game.play(2, [hands[2][0].id, hands[2][1].id], { now: 6000 });
  game.pass(3, { now: 7000 });
  game.play(1, [hands[1][0].id, hands[1][1].id], { now: 8000 });
  assert.equal(game.currentSeat, 2);
  game.pass(2, { now: 9000 });
  game.pass(3, { now: 10000 });
  game.play(3, [hands[3][0].id, hands[3][1].id], { now: 11000 });
  const r = game.result;
  assert.equal(r.partnerPosition, 4);
  assert.equal(r.passedA, false);
  assert.equal(r.matchReset, false);
  assert.deepEqual(r.levelsAfter, [14, 9]);
  assert.equal(r.nextLevelTeam, 0);
  assert.equal(r.nextLevelRank, 14);
});

test('己方已到 A 但本局打的是对方级：拿头游也还不能过 A，下一局改打自己的 A', () => {
  const hands = [
    cards('S3'),
    cards('S6 S6'),
    cards('S4'),
    cards('S7 S8 S9'),
  ];
  const game = makeGame(hands, {
    levelRank: 9, levelTeam: 1, teamLevels: [14, 9], now: 1000,
  });
  game.play(0, [hands[0][0].id], { now: 2000 });
  game.pass(1, { now: 3000 });
  game.pass(2, { now: 4000 });
  game.pass(3, { now: 5000 });
  game.play(2, [hands[2][0].id], { now: 6000 });
  const r = game.result;
  assert.equal(r.winnerTeam, 0);
  assert.equal(r.passedA, false);
  assert.equal(r.matchReset, false);
  assert.deepEqual(r.levelsAfter, [14, 9]);
  assert.equal(r.nextLevelTeam, 0);
  assert.equal(r.nextLevelRank, 14);
});

test('过 A 结束整场后，下一局按新的一场首局处理：不进行上一局进贡，随机先手', () => {
  const hands = [
    cards('S3'),
    cards('S5 S6'),
    cards('S4'),
    cards('S7 S8'),
  ];
  // 即使上一局是双下，只要 matchReset=true（过 A 赢下整场），新的一场都按首局处理
  const prev = { ...prevResultOf([0, 2, 1, 3], true), matchReset: true };
  const game = makeGame(hands, {
    levelRank: 2, levelTeam: 0, teamLevels: [2, 2], prevResult: prev, firstSeat: 3, now: 1000,
  });
  assert.equal(game.tribute.mode, 'none');
  assert.equal(game.tribute.anti, false);
  assert.equal(game.tribute.entries.length, 0);
  assert.equal(game.phase, 'playing');
  assert.equal(game.currentSeat, 3);
  assert.equal(game.turnDeadline, 31000);
  assert.ok(game.hands.every((h, seat) => h.length === hands[seat].length));
});

// ------------------------------------------------------------------ 进贡 / 还贡 / 抗贡

function prevResultOf(seats, doubleDown) {
  return { ranking: seats.map((seat) => ({ seat })), doubleDown };
}

test('单下进贡：末游自动进最大的非逢人配牌给头游，进贡者先出；还贡只能还不大于 10 的非逢人配牌（还贡牌不公开）', () => {
  const hands = [
    cards('S3 S4 S6'),
    cards('S8 S9'),
    cards('S10 S11'),
    cards('J16 H5 S7 S8'),
  ];
  const game = makeGame(hands, {
    levelRank: 5, levelTeam: 0, teamLevels: [5, 2],
    prevResult: prevResultOf([0, 1, 2, 3], false),
    now: 1000, turnSeconds: 30,
  });
  assert.equal(game.phase, 'return');
  assert.equal(game.tribute.mode, 'single');
  assert.equal(game.tribute.anti, false);
  assert.equal(game.tribute.leadSeat, 3);
  assert.equal(game.tribute.entries.length, 1);
  assert.deepEqual(
    { fromSeat: game.tribute.entries[0].fromSeat, toSeat: game.tribute.entries[0].toSeat, rank: game.tribute.entries[0].card.rank },
    { fromSeat: 3, toSeat: 0, rank: 16 },
  );
  assert.equal(game.returnDeadline, 1000 + 30 * 1000);
  assert.equal(game.currentSeat, null);
  assert.equal(game.turnDeadline, null);
  assert.deepEqual(game.hands[3].map((c) => c.rank).sort((a, b) => a - b), [5, 7, 8]);
  assert.ok(game.hands[0].some((c) => c.rank === 16));
  assert.deepEqual(game.getPublicState().pendingReturnSeats, [0]);

  const ctx = game.getReturnContext(0);
  assert.equal(ctx.toSeat, 3);
  assert.equal(ctx.toName, '丁');
  assert.equal(ctx.eligibleCardIds.length, 3);
  assert.equal(ctx.eligibleCardIds.includes(hands[0][0].id), true);
  assert.equal(ctx.eligibleCardIds.some((id) => game.hands[0].find((c) => c.id === id).rank === 16), false);
  assert.equal(game.getReturnContext(1), null);
  assert.equal(game.getPlayerState(0).myReturn.toSeat, 3);
  assert.equal(game.getPlayerState(0).myReturn.seat, 0);
  assert.equal(game.getPlayerState(0).myReturn.deadline, 31000);
  assert.equal(game.getPlayerState(3).myReturn, null);

  expectCode(() => game.submitReturn(1, hands[1][0].id, 2000), 'NOT_RETURNING');
  const receivedJokerId = game.hands[0].find((c) => c.rank === 16).id;
  expectCode(() => game.submitReturn(0, receivedJokerId, 2000), 'INVALID_RETURN'); // 不能把贡牌大王还回去（>10）
  const wildId = game.hands[3].find((c) => c.rank === 5 && c.suit === 'H').id;
  expectCode(() => game.submitReturn(0, wildId, 2000), 'INVALID_RETURN'); // 逢人配不在自己手里
  assert.equal(game.phase, 'return');

  const returnCard = game.hands[0].find((c) => c.rank === 3);
  const ret = game.submitReturn(0, returnCard.id, 4000);
  assert.equal(ret.kind, 'return');
  assert.equal(ret.toSeat, 3);
  assert.equal(game.phase, 'playing');
  assert.equal(game.currentSeat, 3); // 由进贡者先出
  assert.equal(game.turnDeadline, 4000 + 30 * 1000);
  assert.equal(game.returnDeadline, null);
  assert.equal(game.tribute.entries[0].returned, true);
  assert.ok(game.hands[3].some((c) => c.id === returnCard.id));
  assert.equal(game.hands[0].some((c) => c.id === returnCard.id), false);

  const pubJson = JSON.stringify(game.getPublicState());
  assert.equal(pubJson.includes(returnCard.id), false); // 还贡牌不公开
  assert.equal(pubJson.includes(wildId), false);
  assert.equal(game.tribute.returns[0].card.id, returnCard.id); // 服务端内部仍可用于审计
});

test('单下抗贡：末游一人握有两张大王，本局不进贡，由头游先出', () => {
  const hands = [
    cards('S3 S4 S6'),
    cards('S8 S9'),
    cards('S10 S11'),
    cards('J16 J16 H5 S7'),
  ];
  const game = makeGame(hands, {
    levelRank: 5, levelTeam: 0, teamLevels: [5, 2],
    prevResult: prevResultOf([0, 1, 2, 3], false),
    now: 1000, turnSeconds: 30,
  });
  assert.equal(game.phase, 'playing');
  assert.equal(game.tribute.mode, 'single');
  assert.equal(game.tribute.anti, true);
  assert.equal(game.tribute.entries.length, 0);
  assert.equal(game.currentSeat, 0); // 抗贡时由上一局头游先出
  assert.equal(game.turnDeadline, 1000 + 30 * 1000);
  assert.equal(game.hands[3].length, 4);
  assert.equal(game.hands[0].length, 3);
  assert.equal(game.getReturnContext(0), null);
  assert.ok(game.log.some((l) => l.text.includes('抗贡成功')));
});

test('双下进贡：两人各进最大牌，大的给头游、小的给二游，给头游进贡者先出；两人分别还贡', () => {
  const hands = [
    cards('S3 S4 S7'),
    cards('J16 S8 S9'),
    cards('S9 S10 S11'),
    cards('J15 S10 S6'),
  ];
  // 座位 0、2 是头游/二游；座位 1、3 双下
  const game = makeGame(hands, {
    levelRank: 5, levelTeam: 0, teamLevels: [5, 2],
    prevResult: prevResultOf([0, 2, 1, 3], true),
    now: 1000, turnSeconds: 30,
  });
  assert.equal(game.phase, 'return');
  assert.equal(game.tribute.mode, 'double');
  assert.equal(game.tribute.anti, false);
  assert.equal(game.tribute.entries.length, 2);
  assert.deepEqual(
    game.tribute.entries.map((e) => [e.fromSeat, e.toSeat, e.card.rank]),
    [[1, 0, 16], [3, 2, 15]], // 大王给头游，小王给二游
  );
  assert.equal(game.tribute.leadSeat, 1); // 给头游进贡的座位 1 先出
  assert.deepEqual(game.getPublicState().pendingReturnSeats.sort(), [0, 2]);
  assert.deepEqual(game.getReturnContext(0).eligibleCardIds.map((id) => game.hands[0].find((c) => c.id === id).rank).sort(), [3, 4, 7]);
  assert.deepEqual(game.getReturnContext(2).eligibleCardIds.map((id) => game.hands[2].find((c) => c.id === id).rank).sort((a, b) => a - b), [9, 10]);

  expectCode(() => game.submitReturn(2, game.hands[2].find((c) => c.rank === 15).id, 3000), 'INVALID_RETURN');
  game.submitReturn(0, game.hands[0].find((c) => c.rank === 3).id, 4000);
  assert.equal(game.phase, 'return'); // 还有一人未还贡
  assert.equal(game.currentSeat, null);
  assert.equal(game.returnDeadline, 31000);
  assert.deepEqual(game.getPublicState().pendingReturnSeats, [2]);
  game.submitReturn(2, game.hands[2].find((c) => c.rank === 10).id, 5000);
  assert.equal(game.phase, 'playing');
  assert.equal(game.currentSeat, 1);
  assert.equal(game.turnDeadline, 35000);
  assert.equal(game.pendingTributeEntries().length, 0);
  assert.equal(game.tribute.entries.every((e) => e.returned), true);
  assert.equal(JSON.stringify(game.getPublicState()).includes(game.tribute.returns[0].card.id), false);
});

test('双下进贡牌一样大：头游下家给头游；双下两人合起来有两大王可抗贡', () => {
  const tieHands = [
    cards('S3 S4 S7'),
    cards('J15 S8 S9'),
    cards('S9 S10 S11'),
    cards('J15 S10 S6'),
  ];
  const tieGame = makeGame(tieHands, {
    levelRank: 5, levelTeam: 0, teamLevels: [5, 2],
    prevResult: prevResultOf([0, 2, 1, 3], true),
    now: 1000,
  });
  assert.deepEqual(
    tieGame.tribute.entries.map((e) => [e.fromSeat, e.toSeat]),
    [[1, 0], [3, 2]], // 座位 1 是头游下家
  );
  assert.equal(tieGame.tribute.leadSeat, 1);

  const antiHands = [
    cards('S3 S4 S7'),
    cards('J16 S8 S9'),
    cards('S9 S10 S11'),
    cards('J16 S10 S6'),
  ];
  const antiGame = makeGame(antiHands, {
    levelRank: 5, levelTeam: 0, teamLevels: [5, 2],
    prevResult: prevResultOf([0, 2, 1, 3], true),
    now: 1000,
  });
  assert.equal(antiGame.phase, 'playing');
  assert.equal(antiGame.tribute.anti, true);
  assert.equal(antiGame.tribute.entries.length, 0);
  assert.equal(antiGame.currentSeat, 0); // 抗贡由头游先出
  assert.equal(antiGame.hands[1].length, 3);
  assert.equal(antiGame.hands[3].length, 3);
  assert.equal(antiGame.log.some((l) => l.text.includes('抗贡成功')), true);
});

test('还贡选牌：有 ≤10 的非逢人配牌时必须还这些小牌；一张都没有时才可还其他非逢人配牌；逢人配永不可还', () => {
  const level = 5;
  const low = eligibleReturnCards(cards('S3 S11 S14 H5'), level);
  assert.deepEqual(low.map((c) => c.rank), [3]);
  const mid = eligibleReturnCards(cards('S9 S10 S11 J15 J16 H5'), level);
  assert.deepEqual(mid.map((c) => c.rank), [9, 10]);
  const noLow = eligibleReturnCards(cards('S11 S12 S13 S14 J15 H5'), level);
  assert.deepEqual(noLow.map((c) => c.rank), [11, 12, 13, 14, 15]);
  assert.equal(noLow.some((c) => c.suit === 'H' && c.rank === level), false);
  const onlyWild = eligibleReturnCards(cards('H5 H5 S11'), level);
  assert.deepEqual(onlyWild.map((c) => c.rank), [11]);
});

test('还贡超时：所有未还贡者自动还最小合法牌，随后自动进入出牌阶段', () => {
  const hands = [
    cards('S3 S4 S7'),
    cards('J16 S8 S9'),
    cards('S9 S10 S11'),
    cards('J15 S10 S6'),
  ];
  const game = makeGame(hands, {
    levelRank: 5, levelTeam: 0, teamLevels: [5, 2],
    prevResult: prevResultOf([0, 2, 1, 3], true),
    now: 1000, turnSeconds: 5,
  });
  assert.equal(game.handleTimeout(5999), null);
  const ev = game.handleTimeout(6000);
  assert.equal(ev.kind, 'returnTimeout');
  assert.equal(ev.events.length, 2);
  assert.equal(ev.events.every((e) => e.auto === true), true);
  assert.equal(game.phase, 'playing');
  assert.equal(game.currentSeat, 1);
  assert.equal(game.turnDeadline, 6000 + 5000);
  assert.deepEqual(game.tribute.returns.map((r) => [r.fromSeat, r.toSeat, r.card.rank]), [[0, 1, 3], [2, 3, 9]]);
  assert.equal(game.pendingTributeEntries().length, 0);
});

// ------------------------------------------------------------------ 超时托管与多解读法

test('超时托管：领出自动打最小单张，跟牌自动不出；连续超时也能正常打完并结算', () => {
  const hands = [
    cards('S3 S5'),
    cards('S4 S6'),
    cards('S7 S8'),
    cards('S9 S10'),
  ];
  const game = makeGame(hands, { turnSeconds: 5, now: 1000 });
  assert.equal(game.handleTimeout(5999), null);
  let ev = game.handleTimeout(6000);
  assert.equal(ev.kind, 'leadTimeout');
  assert.equal(ev.action.auto, true);
  assert.equal(game.topPlay.seat, 0);
  assert.equal(game.topPlay.cards[0].rank, 3); // 最小单张
  assert.equal(game.currentSeat, 1);
  assert.equal(game.turnDeadline, 11000);

  ev = game.handleTimeout(11000);
  assert.equal(ev.kind, 'passTimeout');
  assert.equal(ev.action.auto, true);
  assert.equal(game.currentSeat, 2);
  assert.equal(game.trickActions[1].type, 'pass'); // 即使有牌能压也自动不出
  assert.equal(game.hands[1].length, 2);

  ev = game.handleTimeout(16000);
  assert.equal(ev.kind, 'passTimeout');
  assert.equal(game.currentSeat, 3);
  ev = game.handleTimeout(21000);
  assert.equal(ev.kind, 'passTimeout');
  assert.equal(ev.cleared, true);
  assert.equal(ev.nextSeat, 0); // 回到最后出牌者
  assert.equal(game.topPlay, null);
  assert.equal(game.currentSeat, 0);
  assert.equal(game.turnDeadline, 26000);

  ev = game.handleTimeout(26000);
  assert.equal(ev.kind, 'leadTimeout');
  assert.deepEqual(game.finished, [0]);
  assert.equal(game.currentSeat, 1);
  assert.equal(game.roundOver, false);

  let now = 26000;
  let steps = 0;
  while (!game.roundOver && steps < 40) {
    now += 5000;
    ev = game.handleTimeout(now);
    if (ev) steps += 1;
  }
  assert.equal(game.roundOver, true, '自动超时流程应在有限步内结束');
  assert.ok(steps <= 12);
  assert.equal(game.result.winnerTeam, 0);
  assert.equal(game.result.doubleDown, true);
  assert.equal(game.handleTimeout(now + 100000), null);
});

test('逢人配多解读法：出牌时可用 declaredType 选择钢板或三连对；默认读法炸弹优先', () => {
  const base = ['S3 S3 S4 S4 H7 H7 S5'];
  function newGame() {
    return makeGame([
      cards(base[0]),
      cards('S9'),
      cards('S10'),
      cards('S11'),
    ], { levelRank: 7, now: 1000, firstSeat: 0 });
  }
  // 指定为三连对（取最高解 334455）
  let game = newGame();
  const original = cards(base[0]);
  const firstSix = original.slice(0, 6).map((c) => c.id);
  game.play(0, firstSix, { now: 2000, declaredType: 'consecutivePairs' });
  assert.equal(game.topPlay.pattern.type, 'consecutivePairs');
  assert.equal(game.topPlay.pattern.power, 5);
  assert.equal(game.hands[0].length, 1);

  game = newGame();
  expectCode(() => game.play(0, firstSix, { now: 2000, declaredType: 'straight' }), 'INVALID_PLAY');
  assert.equal(game.hands[0].length, 7);
  game.play(0, firstSix, { now: 2000, declaredType: 'steelPlate' });
  assert.equal(game.topPlay.pattern.type, 'steelPlate');
  assert.equal(game.topPlay.pattern.power, 4);

  game = newGame();
  game.play(0, firstSix, { now: 2000 });
  assert.equal(game.topPlay.pattern.type, 'steelPlate'); // 默认读法
});
