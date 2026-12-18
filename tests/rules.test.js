'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDeck, sortHand, singlePower } = require('../server/game/cards');
const {
  TYPES,
  evaluatePatterns,
  choosePattern,
  beats,
  lowestSingle,
} = require('../server/game/rules');
const { cards, many } = require('./helpers');

function find(patterns, type, power = null, length = null) {
  return patterns.find((p) => p.type === type
    && (power === null || p.power === power)
    && (length === null || p.length === length));
}

function has(patterns, type, power = null, length = null) {
  return Boolean(find(patterns, type, power, length));
}

test('两副牌共 108 张：每个普通点数 8 张，大小王各 2 张', () => {
  const deck = createDeck();
  assert.equal(deck.length, 108);
  assert.equal(new Set(deck.map((c) => c.id)).size, 108);
  for (let rank = 2; rank <= 14; rank += 1) {
    assert.equal(deck.filter((c) => c.rank === rank).length, 8, `rank ${rank}`);
  }
  assert.equal(deck.filter((c) => c.rank === 15).length, 2);
  assert.equal(deck.filter((c) => c.rank === 16).length, 2);
});

test('基础牌型：单张、对子、三张、三带二、顺子、三连对、钢板、炸弹', () => {
  const level = 7;
  assert.ok(has(evaluatePatterns(cards('S9'), level), TYPES.SINGLE, 9));
  assert.ok(has(evaluatePatterns(cards('S9 D9'), level), TYPES.PAIR, 9));
  assert.ok(has(evaluatePatterns(cards('S9 D9 C9'), level), TYPES.TRIPLE, 9));
  assert.ok(has(evaluatePatterns(cards('S9 D9 C9 S4 D4'), level), TYPES.FULL_HOUSE, 9));
  assert.ok(has(evaluatePatterns(cards('S5 H6 C7 D8 S9'), level), TYPES.STRAIGHT, 9));
  assert.ok(has(evaluatePatterns(cards('S4 D4 S5 D5 S6 D6'), level), TYPES.CONSECUTIVE_PAIRS, 6));
  assert.ok(has(evaluatePatterns(cards('S7 D7 C7 S8 D8 C8'), level), TYPES.STEEL_PLATE, 8));
  assert.ok(has(evaluatePatterns(cards('S9 D9 C9 H9'), level), TYPES.BOMB, 9, 4));
});

test('三带二：只比三张部分；可带一对同点王；逢人配可补三张或对子', () => {
  const level = 7;
  const withJokerPair = evaluatePatterns(cards('S3 D3 C3 J15 J15'), level);
  const fh = find(withJokerPair, TYPES.FULL_HOUSE, 3);
  assert.ok(fh);
  assert.equal(fh.pairPower, 16);

  // 333 + 两张逢人配：可按三带二（33344 等），也是 5 张炸弹，默认读法取炸弹
  const ambiguous = evaluatePatterns(cards('S3 D3 C3 H7 H7'), level);
  assert.ok(has(ambiguous, TYPES.FULL_HOUSE, 3));
  assert.ok(has(ambiguous, TYPES.BOMB, 3, 5));
  assert.equal(choosePattern(ambiguous, null).type, TYPES.BOMB);
  assert.equal(choosePattern(ambiguous, null, TYPES.FULL_HOUSE).type, TYPES.FULL_HOUSE);

  // 三带二比较只看三张：444+22 压过 333+KK
  const lowTriple = choosePattern(evaluatePatterns(cards('S3 D3 C3 S13 D13'), level), null, TYPES.FULL_HOUSE);
  const highTriple = choosePattern(evaluatePatterns(cards('S4 D4 C4 S2 D2'), level), null, TYPES.FULL_HOUSE);
  assert.ok(highTriple.power > lowTriple.power);
  assert.ok(beats(highTriple, lowTriple));
  assert.ok(!beats(lowTriple, highTriple));

});

test('级牌与单张大小：2 最小，级牌高于 A 低于小王，小王低于大王', () => {
  const level = 7;
  const power = (spec) => evaluatePatterns(cards(spec), level).find((p) => p.type === TYPES.SINGLE).power;
  assert.equal(power('S2'), 2);
  assert.equal(power('S6'), 6);
  assert.equal(power('S14'), 14);
  assert.equal(power('S7'), 15);
  assert.equal(power('C7'), 15);
  assert.equal(power('H7'), 15); // 单出逢人配就是一张级牌
  assert.equal(power('J15'), 16);
  assert.equal(power('J16'), 17);
  assert.ok(singlePower(cards('S7')[0], 7) > singlePower(cards('S14')[0], 7));
});

test('对子：一对级牌大于一对 A；一对小王、大王按王比较；逢人配不能配王', () => {
  const level = 7;
  const pair = (spec) => find(evaluatePatterns(cards(spec), level), TYPES.PAIR);
  const levelPair = pair('S7 C7');
  const wildLevelPair = pair('C7 H7');
  const aPair = pair('S14 D14');
  const smallJokerPair = pair('J15 J15');
  const bigJokerPair = pair('J16 J16');
  assert.ok(levelPair && wildLevelPair);
  assert.equal(levelPair.power, 15);
  assert.equal(wildLevelPair.power, 15);
  assert.ok(beats(levelPair, aPair));
  assert.ok(beats(smallJokerPair, levelPair));
  assert.ok(beats(bigJokerPair, smallJokerPair));
  assert.equal(evaluatePatterns(cards('J15 J16'), level).length, 0);
  assert.equal(evaluatePatterns(cards('J15 H7'), level).length, 0);
  // 两张逢人配一起出就是一对级牌，不能配成别的对子
  const doubleWild = evaluatePatterns(cards('H7 H7'), level);
  assert.equal(doubleWild.length, 1);
  assert.equal(doubleWild[0].type, TYPES.PAIR);
  assert.equal(doubleWild[0].power, 15);
  // 一张逢人配 + 一张普通牌可成该点数的对子
  assert.ok(has(evaluatePatterns(cards('S9 H7'), level), TYPES.PAIR, 9));
});

test('三张与炸弹：逢人配可补；4~10 张炸弹均支持', () => {
  const level = 7;
  assert.ok(has(evaluatePatterns(cards('S3 D3 H7'), level), TYPES.TRIPLE, 3));
  assert.ok(has(evaluatePatterns(cards('S3 D3 C3 H7'), level), TYPES.BOMB, 3, 4));
  assert.ok(has(evaluatePatterns(cards('S3 D3 C3 H7 H7'), level), TYPES.BOMB, 3, 5));
  const fourBomb = choosePattern(evaluatePatterns(cards('S9 D9 C9 H7'), level), null);
  assert.equal(fourBomb.type, TYPES.BOMB);
  assert.equal(fourBomb.length, 4);
  assert.equal(fourBomb.power, 9);
  // 八张同点 + 两张逢人配 = 十张炸弹
  const tenBomb = choosePattern(evaluatePatterns([...many(3, 8), ...cards('H7 H7')], level), null);
  assert.equal(tenBomb.type, TYPES.BOMB);
  assert.equal(tenBomb.length, 10);
  assert.equal(tenBomb.bombClass, 10);
  // 王不能与普通牌组成炸弹
  const withJoker = evaluatePatterns(cards('J15 J15 S3 S3'), level);
  assert.equal(withJoker.some((p) => p.type === TYPES.BOMB), false);
});

test('四大天王：两张小王 + 两张大王，最大炸弹；逢人配不可代替', () => {
  const kings = evaluatePatterns(cards('J15 J15 J16 J16'), 5);
  assert.equal(kings.length, 1);
  assert.equal(kings[0].type, TYPES.FOUR_KINGS);
  assert.equal(kings[0].bombClass, 100);
  const tenBomb = choosePattern(evaluatePatterns([...many(3, 8), ...cards('H5 H5')], 5), null);
  assert.ok(beats(kings[0], tenBomb));
  assert.ok(!beats(tenBomb, kings[0]));
  const fake = evaluatePatterns(cards('J15 J15 J16 H5'), 5);
  assert.equal(fake.some((p) => p.type === TYPES.FOUR_KINGS), false);
});

test('顺子：A 可作最小或最大，不可绕圈；级牌在顺子里按自然点数', () => {
  const level = 7;
  const straight = (spec) => choosePattern(evaluatePatterns(cards(spec), level), null, TYPES.STRAIGHT);
  assert.equal(straight('S14 S2 S3 S4 S5').power, 5); // A2345 最小
  assert.equal(straight('S2 S3 S4 S5 S6').power, 6);
  assert.equal(straight('S10 S11 S12 S13 S14').power, 14); // 10JQKA 最大
  // 级牌 7 在 5-9 顺子里只是自然 7
  assert.ok(straight('S5 H6 C7 D8 S9'));
  assert.equal(straight('S5 H6 C7 D8 S9').power, 9);
  // 同点数自然顺序：10JQKA 压过 5-9
  assert.ok(beats(straight('S10 H11 C12 D13 S14'), straight('S5 H6 C7 D8 S9')));
  // 不能绕圈
  assert.equal(straight('S13 S14 S2 S3 S4'), null);
  assert.equal(straight('S3 S4 S5 S6 S7 S8'), null);
  // 王不能进顺子
  assert.equal(straight('S10 S11 S12 J15 J16'), null);
});

test('三连对与钢板：A 可作最小或最大，不绕圈，按最高组比较', () => {
  const level = 7;
  const cp = (spec) => find(evaluatePatterns(cards(spec), level), TYPES.CONSECUTIVE_PAIRS);
  const plate = (spec) => find(evaluatePatterns(cards(spec), level), TYPES.STEEL_PLATE);
  assert.equal(cp('S14 D14 S2 D2 S3 D3').power, 3); // AA2233，A 作 1
  assert.equal(cp('S12 D12 S13 D13 S14 D14').power, 14); // QQKKAA
  assert.equal(cp('S13 D13 S14 D14 S2 D2'), undefined); // KKAA22 不绕圈
  assert.equal(plate('S14 D14 C14 S2 D2 C2').power, 2); // AAA222
  assert.equal(plate('S13 D13 C13 S14 D14 C14').power, 14); // KKKAAA
  assert.equal(plate('S14 D14 C14 S13 D13 S2'), undefined);
  // 级牌在连对/钢板里回到自然位置：打 7 时 556677 有效且顶为 7
  assert.equal(cp('S5 D5 S6 D6 S7 D7').power, 7);
  assert.ok(beats(cp('S12 D12 S13 D13 S14 D14'), cp('S5 D5 S6 D6 S7 D7')));
  assert.ok(beats(plate('S12 D12 C12 S13 D13 C13'), plate('S5 D5 C5 S6 D6 C6')));
});

test('同花顺：5 张同花色连续；逢人配可补花色与点数；A2345 最小', () => {
  const level = 7;
  const sf = find(evaluatePatterns(cards('S5 S6 S7 S8 S9'), level), TYPES.STRAIGHT_FLUSH);
  assert.ok(sf);
  assert.equal(sf.power, 9);
  const lowSf = find(evaluatePatterns(cards('S14 S2 S3 S4 H7'), level), TYPES.STRAIGHT_FLUSH);
  assert.ok(lowSf);
  assert.equal(lowSf.power, 5); // 逢人配补成 ♠5
  // 黑桃 8 9 10 J + 逢人配，可补成黑桃 Q 的同花顺
  const withWild = evaluatePatterns(cards('S8 S9 S10 S11 H7'), level);
  assert.ok(has(withWild, TYPES.STRAIGHT_FLUSH, 12));
  // 不连续或不同花色没有同花顺
  assert.equal(has(evaluatePatterns(cards('S8 S9 S10 S12 S13'), level), TYPES.STRAIGHT_FLUSH), false);
  assert.equal(has(evaluatePatterns(cards('S8 S9 S10 S11 C12'), level), TYPES.STRAIGHT_FLUSH), false);
  // 王不能进同花顺
  assert.equal(has(evaluatePatterns(cards('S10 S11 S12 S13 J15'), level), TYPES.STRAIGHT_FLUSH), false);
});

test('同花顺排序：A2345 最小，10JQKA 最大', () => {
  const level = 7;
  const a = choosePattern(evaluatePatterns(cards('S14 S2 S3 S4 S5'), level), null, TYPES.STRAIGHT_FLUSH);
  const b = choosePattern(evaluatePatterns(cards('S2 S3 S4 S5 S6'), level), null, TYPES.STRAIGHT_FLUSH);
  const c = choosePattern(evaluatePatterns(cards('S10 S11 S12 S13 S14'), level), null, TYPES.STRAIGHT_FLUSH);
  assert.ok(beats(b, a));
  assert.ok(beats(c, b));
  assert.ok(!beats(a, c));
});

test('逢人配多解：默认读法与 declaredType 指定', () => {
  const level = 7;
  // 3344 + 两张逢人配：可作 223344/334455 三连对，也可作 333444 钢板
  const patterns = evaluatePatterns(cards('S3 D3 S4 D4 H7 H7'), level);
  assert.ok(has(patterns, TYPES.CONSECUTIVE_PAIRS, 4));
  assert.ok(has(patterns, TYPES.CONSECUTIVE_PAIRS, 5));
  assert.ok(has(patterns, TYPES.STEEL_PLATE, 4));
  assert.equal(choosePattern(patterns, null, TYPES.STEEL_PLATE).type, TYPES.STEEL_PLATE);
  assert.equal(choosePattern(patterns, null, TYPES.CONSECUTIVE_PAIRS).type, TYPES.CONSECUTIVE_PAIRS);
  assert.equal(choosePattern(patterns, null, TYPES.CONSECUTIVE_PAIRS).power, 5);
  assert.equal(choosePattern(patterns, null).type, TYPES.STEEL_PLATE);
});

test('炸弹大小顺序：4张 < 5张 < 同花顺 < 6张 < ... < 四王炸；同级比点数', () => {
  const level = 7;
  const P = (spec) => choosePattern(evaluatePatterns(Array.isArray(spec) ? spec : cards(spec), level), null);
  const fourLow = P('S3 D3 C3 H7');
  const fourLevel = P('S7 D7 C7 H7');
  const fiveLow = P('S3 D3 C3 S3 H7');
  const sf = P('S5 S6 S7 S8 S9');
  const sixLow = P(many(3, 6));
  const eightHigh = P(many(14, 8));
  const tenTop = P([...many(3, 8), ...cards('H7 H7')]);
  const kings = P('J15 J15 J16 J16');
  assert.equal(fourLow.type, TYPES.BOMB);
  assert.ok(beats(fourLevel, fourLow)); // 级牌炸弹大于 A 炸弹同类
  assert.ok(beats(fiveLow, fourLevel)); // 5 张 3 炸压 4 张级牌炸
  assert.ok(beats(sf, fiveLow));
  assert.ok(beats(sixLow, sf));
  assert.ok(beats(eightHigh, sixLow));
  assert.ok(beats(tenTop, eightHigh));
  assert.ok(beats(kings, tenTop));
  assert.ok(!beats(fourLow, fourLevel));
});

test('普通牌型只能同类型同张数比较；炸弹压任何普通牌型', () => {
  const level = 7;
  const P = (spec) => choosePattern(evaluatePatterns(cards(spec), level), null);
  const straight9 = P('S5 H6 C7 D8 S9');
  const straight10 = P('S6 H7 C8 D9 S10');
  const pairA = P('S14 D14');
  const bomb = P('S3 D3 C3 H7');
  assert.ok(beats(straight10, straight9));
  assert.ok(!beats(pairA, straight9));
  assert.ok(!beats(straight10, pairA));
  assert.ok(beats(bomb, straight9));
  assert.ok(beats(bomb, pairA));
  assert.ok(!beats(straight9, bomb));
  // 压不过的跟牌读法返回 null
  assert.equal(choosePattern(evaluatePatterns(cards('S3 D3'), level), pairA), null);
  assert.equal(choosePattern(evaluatePatterns(cards('S3 D3 C3 S4 D4'), level), pairA), null);
});

test('跟牌选读法：优先合法读法，指定读法不合法时返回 null', () => {
  const level = 7;
  const target = choosePattern(evaluatePatterns(cards('S3 D3 C3 S4 D4'), level), null, TYPES.FULL_HOUSE);
  const selection = evaluatePatterns(cards('S5 D5 C5 H7 H7'), level);
  const follow = choosePattern(selection, target, null);
  assert.equal(follow.type, TYPES.BOMB); // 默认炸弹优先
  assert.equal(choosePattern(selection, target, TYPES.FULL_HOUSE).type, TYPES.FULL_HOUSE);
  assert.equal(choosePattern(selection, target, TYPES.STRAIGHT), null);
  // 指定不存在的读法
  const single = evaluatePatterns(cards('S9'), level);
  assert.equal(choosePattern(single, null, TYPES.PAIR), null);
});

test('非法牌型返回空数组', () => {
  const level = 7;
  for (const spec of ['S3 S4', 'S3 S4 S5', 'S3 S3 S4 S4', 'S3 S4 S5 S6', 'S3 S4 S5 S6 S8', 'S3 S3 S4 S4 S5 S7']) {
    assert.deepEqual(evaluatePatterns(cards(spec), level), [], spec);
  }
  assert.deepEqual(evaluatePatterns([], level), []);
});

test('lowestSingle：领出超时自动选最小单张，级牌与王靠后', () => {
  const level = 7;
  const hand = cards('S7 S14 J15 S3 D5 J16 S7');
  const sorted = sortHand(hand, level);
  const low = lowestSingle(hand, level);
  assert.equal(low.rank, 3);
  assert.equal(sorted[0].id, low.id);
  const onlyHigh = cards('S7 S14 J15 J16');
  assert.equal(lowestSingle(onlyHigh, level).rank, 14);
});
