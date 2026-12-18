'use strict';

/**
 * 掼蛋牌面数据。
 * 点数：2..10 为本身，J=11，Q=12，K=13，A=14；小王=15，大王=16。
 * 花色：S 黑桃、H 红桃、C 梅花、D 方块；大小王的花色记为 J。
 * 每张牌有稳定 id，便于客户端选牌与服务端校验。
 */

const SUITS = ['S', 'H', 'C', 'D'];
const SUIT_ORDER = { S: 0, H: 1, C: 2, D: 3, J: 4 };
const SUIT_SYMBOL = { S: '♠', H: '♥', C: '♣', D: '♦', J: '★' };
const SMALL_JOKER = 15;
const BIG_JOKER = 16;
const LEVEL_RANKS = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14];

const RANK_LABELS = {
  2: '2', 3: '3', 4: '4', 5: '5', 6: '6', 7: '7', 8: '8', 9: '9', 10: '10',
  11: 'J', 12: 'Q', 13: 'K', 14: 'A', 15: '小王', 16: '大王',
};

function rankLabel(rank) {
  return RANK_LABELS[rank] || String(rank);
}

function levelLabel(rank) {
  return RANK_LABELS[rank] || String(rank);
}

function isLevelRank(rank) {
  return Number.isInteger(rank) && rank >= 2 && rank <= 14;
}

/** 红桃级牌为“逢人配”。 */
function isWild(card, levelRank) {
  return card.suit === 'H' && card.rank === levelRank && card.rank <= 14;
}

/** 单张、对子、三张、三带二、炸弹比较时使用的点数大小（级牌高于 A、低于小王）。 */
function singlePowerByRank(rank, levelRank) {
  if (rank === SMALL_JOKER) return 16;
  if (rank === BIG_JOKER) return 17;
  if (rank === levelRank) return 15;
  return rank;
}

function singlePower(card, levelRank) {
  return singlePowerByRank(card.rank, levelRank);
}

function powerLabel(power) {
  if (power === 15) return '级牌';
  if (power === 16) return '小王';
  if (power === 17) return '大王';
  return RANK_LABELS[power] || String(power);
}

function cardLabel(card) {
  if (card.rank === SMALL_JOKER) return '小王';
  if (card.rank === BIG_JOKER) return '大王';
  return `${SUIT_SYMBOL[card.suit] || ''}${rankLabel(card.rank)}`;
}

/** 生成两副牌，共 108 张。 */
function createDeck() {
  const deck = [];
  for (let d = 0; d < 2; d += 1) {
    for (const suit of SUITS) {
      for (let rank = 2; rank <= 14; rank += 1) {
        deck.push({ id: `d${d}-${suit}-${rank}`, deck: d, suit, rank });
      }
    }
    deck.push({ id: `d${d}-J-15`, deck: d, suit: 'J', rank: SMALL_JOKER });
    deck.push({ id: `d${d}-J-16`, deck: d, suit: 'J', rank: BIG_JOKER });
  }
  return deck;
}

/** Fisher-Yates 洗牌；测试可注入确定性 rng。 */
function shuffle(cards, rng = Math.random) {
  const arr = cards.slice();
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/** 手牌展示顺序：小牌在前，级牌、小王、大王在后。 */
function sortHand(hand, levelRank) {
  return hand.slice().sort((a, b) => {
    const pa = singlePower(a, levelRank);
    const pb = singlePower(b, levelRank);
    if (pa !== pb) return pa - pb;
    const sa = SUIT_ORDER[a.suit] ?? 9;
    const sb = SUIT_ORDER[b.suit] ?? 9;
    if (sa !== sb) return sa - sb;
    return a.id.localeCompare(b.id);
  });
}

/** 在完整牌堆里按“点数+花色+第几副”找牌，主要供测试与构牌使用。 */
function findCards(deck, rank, suit = null, deckIndex = null) {
  return deck.filter((c) => c.rank === rank && (suit === null || c.suit === suit) && (deckIndex === null || c.deck === deckIndex));
}

module.exports = {
  SUITS,
  SUIT_SYMBOL,
  SUIT_ORDER,
  SMALL_JOKER,
  BIG_JOKER,
  LEVEL_RANKS,
  RANK_LABELS,
  rankLabel,
  levelLabel,
  isLevelRank,
  isWild,
  singlePowerByRank,
  singlePower,
  powerLabel,
  cardLabel,
  createDeck,
  shuffle,
  sortHand,
  findCards,
};
