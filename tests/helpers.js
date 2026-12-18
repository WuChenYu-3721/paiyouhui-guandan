'use strict';

const { createDeck, SUIT_SYMBOL, rankLabel } = require('../server/game/cards');

/**
 * 测试构牌：按 token 从一副全新两副牌里取牌。
 * token 形如 'S3'（黑桃 3）、'H10'、'S11'(J)、'S12'(Q)、'S13'(K)、'S14'(A)、
 * 'J15'(小王)、'J16'(大王)。同 token 多次出现会依次取两副牌里的副本。
 */
function cards(spec) {
  const deck = createDeck();
  const used = new Set();
  const tokens = String(spec).trim().split(/\s+/).filter(Boolean);
  return tokens.map((token) => {
    const suit = token[0];
    const rank = Number(token.slice(1));
    const card = deck.find((c) => c.suit === suit && c.rank === rank && !used.has(c.id));
    if (!card) throw new Error(`无法取牌: ${token}`);
    used.add(card.id);
    return card;
  });
}

/** 取某个点数的 count 张牌（不区分花色/第几副），用于构造 4~8 张同点炸弹。 */
function many(rank, count) {
  const found = createDeck().filter((c) => c.rank === rank).slice(0, count);
  if (found.length < count) throw new Error(`点数 ${rank} 没有 ${count} 张牌`);
  return found;
}

function players() {
  return [
    { id: 'p-seat-0', name: '甲', seat: 0 },
    { id: 'p-seat-1', name: '乙', seat: 1 },
    { id: 'p-seat-2', name: '丙', seat: 2 },
    { id: 'p-seat-3', name: '丁', seat: 3 },
  ];
}

function ids(cardsList) {
  return cardsList.map((c) => c.id);
}

function cardText(card) {
  if (card.rank === 15) return '小王';
  if (card.rank === 16) return '大王';
  return `${SUIT_SYMBOL[card.suit]}${rankLabel(card.rank)}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 轮询等待条件成立。 */
async function waitFor(fn, { timeout = 5000, interval = 20, label = 'condition' } = {}) {
  const start = Date.now();
  let lastError = null;
  while (Date.now() - start < timeout) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await sleep(interval);
  }
  const suffix = lastError ? ` (last error: ${lastError.message})` : '';
  throw new Error(`waitFor timeout: ${label}${suffix}`);
}

/** 确定性伪随机数（mulberry32），用于洗牌相关测试。 */
function seededRng(seed = 123456789) {
  let state = seed >>> 0;
  return function rng() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

module.exports = { cards, many, players, ids, cardText, sleep, waitFor, seededRng };
