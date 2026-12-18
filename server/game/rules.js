'use strict';

/**
 * 掼蛋牌型识别与大小比较（江苏通行规则，逢人配按“最大牌型优先”，
 * 多解时可由出牌者用 declaredType 指定读法）。
 *
 * 牌型：单张、对子、三张、三带二、顺子、三连对、钢板、炸弹、同花顺、四王炸。
 * 顺子类 A 可作最小（A2345 / AA2233 / AAA222）也可作最大（10JQKA / QQKKAA / KKKAAA），
 * 但不能绕圈（KA234 等不合法）；顺子类按牌面自然顺序比较，级牌回到本来位置。
 * 炸弹级别：4张 < 5张 < 同花顺 < 6张 < 7张 < 8张 < 9张 < 10张 < 四王炸。
 */

const {
  isWild,
  singlePower,
  singlePowerByRank,
  SMALL_JOKER,
  BIG_JOKER,
  sortHand,
} = require('./cards');

const TYPES = Object.freeze({
  SINGLE: 'single',
  PAIR: 'pair',
  TRIPLE: 'triple',
  FULL_HOUSE: 'fullHouse',
  STRAIGHT: 'straight',
  CONSECUTIVE_PAIRS: 'consecutivePairs',
  STEEL_PLATE: 'steelPlate',
  BOMB: 'bomb',
  STRAIGHT_FLUSH: 'straightFlush',
  FOUR_KINGS: 'fourKings',
});

const TYPE_NAMES = Object.freeze({
  single: '单张',
  pair: '对子',
  triple: '三张',
  fullHouse: '三带二',
  straight: '顺子',
  consecutivePairs: '三连对',
  steelPlate: '钢板',
  bomb: '炸弹',
  straightFlush: '同花顺',
  fourKings: '四王炸',
});

/** 仅用于“同一手牌有多种读法时默认选哪种”的偏好，不影响大小比较。 */
const CHOICE_PRIORITY = Object.freeze({
  fourKings: 100,
  straightFlush: 90,
  bomb: 80,
  steelPlate: 70,
  consecutivePairs: 60,
  fullHouse: 50,
  straight: 40,
  triple: 30,
  pair: 20,
  single: 10,
});

const NORMAL_RANKS = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14];

/** 生成连续牌型窗口：1 视为 A 作最小，14 为 A 作最大；不能绕圈。 */
function buildWindows(length) {
  const windows = [];
  for (let start = 1; start <= 15 - length; start += 1) {
    const ranks = [];
    for (let value = start; value < start + length; value += 1) {
      ranks.push(value === 1 ? 14 : value);
    }
    windows.push({ start, top: start + length - 1, ranks });
  }
  return windows;
}

const WINDOWS = Object.freeze({
  5: buildWindows(5),
  3: buildWindows(3),
  2: buildWindows(2),
});

function isBombType(type) {
  return type === TYPES.BOMB || type === TYPES.STRAIGHT_FLUSH || type === TYPES.FOUR_KINGS;
}

/** 炸弹级别：普通炸弹为张数（4..10），同花顺 5.5，四王炸 100。 */
function bombClassOf(pattern) {
  if (pattern.type === TYPES.FOUR_KINGS) return 100;
  if (pattern.type === TYPES.STRAIGHT_FLUSH) return 5.5;
  if (pattern.type === TYPES.BOMB) return pattern.length;
  return 0;
}

/** 用于默认读法排序：炸弹类优先；同类按级别/点数从大到小。 */
function comparePatternsForChoice(a, b) {
  const ab = isBombType(a.type);
  const bb = isBombType(b.type);
  if (ab !== bb) return ab ? -1 : 1;
  if (ab) {
    const ca = bombClassOf(a);
    const cb = bombClassOf(b);
    if (ca !== cb) return cb - ca;
  }
  const pri = (CHOICE_PRIORITY[b.type] || 0) - (CHOICE_PRIORITY[a.type] || 0);
  if (pri !== 0) return pri;
  return b.power - a.power;
}

/** candidate 能否压过 target（target 为空表示自由领出）。 */
function beats(candidate, target) {
  if (!target) return true;
  const candBomb = isBombType(candidate.type);
  const targetBomb = isBombType(target.type);
  if (candBomb) {
    if (!targetBomb) return true;
    const cc = bombClassOf(candidate);
    const tc = bombClassOf(target);
    if (cc !== tc) return cc > tc;
    if (candidate.type === TYPES.FOUR_KINGS) return false;
    return candidate.power > target.power;
  }
  if (targetBomb) return false;
  return candidate.type === target.type
    && candidate.length === target.length
    && candidate.power > target.power;
}

function countValues(values) {
  const map = new Map();
  for (const v of values) map.set(v, (map.get(v) || 0) + 1);
  return map;
}

/**
 * 识别一组牌所有可能的牌型。
 * @param {Array<{id:string,rank:number,suit:string}>} cards 选中的牌（必须来自手牌）
 * @param {number} levelRank 本局级牌点数 2..14
 * @returns {Array<{type:string,label:string,power:number,length:number,bombClass?:number}>}
 */
function evaluatePatterns(cards, levelRank) {
  if (!Array.isArray(cards) || cards.length === 0) return [];
  if (!Number.isInteger(levelRank) || levelRank < 2 || levelRank > 14) {
    throw new Error('无效的级牌点数');
  }

  const n = cards.length;
  const wilds = cards.filter((c) => isWild(c, levelRank));
  const w = wilds.length;
  const jokers = cards.filter((c) => c.rank === SMALL_JOKER || c.rank === BIG_JOKER);
  const normals = cards.filter((c) => c.rank <= 14 && !isWild(c, levelRank));
  const jokerCounts = countValues(jokers.map((c) => c.rank));
  const normalCounts = countValues(normals.map((c) => c.rank));
  const found = new Map();

  const add = (type, power, extra = {}) => {
    const key = `${type}|${power}|${extra.length || n}`;
    if (found.has(key)) return;
    const pattern = { type, label: TYPE_NAMES[type], power, length: n, ...extra };
    if (isBombType(type)) pattern.bombClass = bombClassOf(pattern);
    found.set(key, pattern);
  };

  // ---------- 单张 ----------
  if (n === 1) {
    add(TYPES.SINGLE, singlePower(cards[0], levelRank));
  }

  // ---------- 对子（两张同点；两张同点王也可成对；逢人配不能配王） ----------
  if (n === 2) {
    if (jokers.length === 2) {
      if (jokers[0].rank === jokers[1].rank) {
        add(TYPES.PAIR, singlePowerByRank(jokers[0].rank, levelRank));
      }
    } else if (jokers.length === 0) {
      if (w === 2) {
        add(TYPES.PAIR, 15); // 一对级牌
      } else if (w === 1 && normals.length === 1) {
        add(TYPES.PAIR, singlePower(normals[0], levelRank));
      } else if (w === 0 && normals.length === 2 && normals[0].rank === normals[1].rank) {
        add(TYPES.PAIR, singlePower(normals[0], levelRank));
      }
    }
  }

  // ---------- 三张 ----------
  if (n === 3 && jokers.length === 0 && normals.length > 0) {
    if (w === 2 && normals.length === 1) {
      add(TYPES.TRIPLE, singlePower(normals[0], levelRank));
    } else if (w === 1 && normals.length === 2 && normals[0].rank === normals[1].rank) {
      add(TYPES.TRIPLE, singlePower(normals[0], levelRank));
    } else if (w === 0 && normals.length === 3 && normals[0].rank === normals[1].rank && normals[1].rank === normals[2].rank) {
      add(TYPES.TRIPLE, singlePower(normals[0], levelRank));
    }
  }

  // ---------- 三带二（只比三张部分；所带对子可与三张不同，对王也可带） ----------
  if (n === 5) {
    for (const t of NORMAL_RANKS) {
      const ct = normalCounts.get(t) || 0;
      const needT = 3 - ct;
      if (ct < 1 || needT < 0 || needT > w) continue;
      const remainingWilds = w - needT;

      // 所带对子为普通点数（可以当前一张都没有，由两张逢人配组成）
      for (const p of NORMAL_RANKS) {
        if (p === t) continue;
        const cp = normalCounts.get(p) || 0;
        const needP = 2 - cp;
        if (needP < 0 || needP !== remainingWilds) continue;
        if (ct + cp !== normals.length) continue;
        add(TYPES.FULL_HOUSE, singlePowerByRank(t, levelRank), {
          pairPower: singlePowerByRank(p, levelRank),
        });
      }

      // 所带对子为一对同点王（逢人配不参与对王）
      if (remainingWilds === 0 && ct === normals.length) {
        for (const jr of [SMALL_JOKER, BIG_JOKER]) {
          if (jokerCounts.get(jr) === 2) {
            add(TYPES.FULL_HOUSE, singlePowerByRank(t, levelRank), {
              pairPower: singlePowerByRank(jr, levelRank),
            });
          }
        }
      }
    }
  }

  // ---------- 顺子 / 同花顺（正好 5 张，王不能入内） ----------
  if (n === 5 && jokers.length === 0) {
    const allSameSuit = normals.length > 0 && new Set(normals.map((c) => c.suit)).size === 1;
    for (const win of WINDOWS[5]) {
      const winSet = new Set(win.ranks);
      let fits = true;
      for (const rank of normalCounts.keys()) {
        if (!winSet.has(rank)) { fits = false; break; }
      }
      if (!fits) continue;
      // 五张必须点数各不相同，且每个位置恰好一张；重复牌会使 differentCount + w < 5
      if (normalCounts.size + w !== 5) continue;
      add(TYPES.STRAIGHT, win.top);
      if (allSameSuit) {
        add(TYPES.STRAIGHT_FLUSH, win.top, { bombClass: 5.5 });
      }
    }
  }

  // ---------- 三连对（正好三对连续对子） ----------
  if (n === 6 && jokers.length === 0) {
    for (const win of WINDOWS[3]) {
      const winSet = new Set(win.ranks);
      let fits = true;
      for (const [rank, count] of normalCounts) {
        if (!winSet.has(rank) || count > 2) { fits = false; break; }
      }
      if (fits) add(TYPES.CONSECUTIVE_PAIRS, win.top);
    }
  }

  // ---------- 钢板（正好两个连续三张） ----------
  if (n === 6 && jokers.length === 0) {
    for (const win of WINDOWS[2]) {
      const winSet = new Set(win.ranks);
      let fits = true;
      for (const [rank, count] of normalCounts) {
        if (!winSet.has(rank) || count > 3) { fits = false; break; }
      }
      if (fits) add(TYPES.STEEL_PLATE, win.top);
    }
  }

  // ---------- 炸弹（4 张及以上同点；逢人配可补；不含王） ----------
  if (n >= 4 && jokers.length === 0 && normalCounts.size === 1) {
    const [rank, count] = Array.from(normalCounts.entries())[0];
    if (count + w === n) {
      add(TYPES.BOMB, singlePowerByRank(rank, levelRank), { length: n, bombClass: n });
    }
  }

  // ---------- 四王炸（两张小王 + 两张大王；逢人配不可代替王） ----------
  if (n === 4 && w === 0 && normals.length === 0 && jokers.length === 4
    && jokerCounts.get(SMALL_JOKER) === 2 && jokerCounts.get(BIG_JOKER) === 2) {
    add(TYPES.FOUR_KINGS, 100, { length: 4, bombClass: 100 });
  }

  return Array.from(found.values()).sort(comparePatternsForChoice);
}

/**
 * 从所有可能读法中选出实际出牌读法：
 * - 跟牌时先筛掉压不过 target 的读法；
 * - 指定 declaredType 时只取该读法；
 * - 否则取“炸弹优先、再按强度”的默认读法。
 */
function choosePattern(patterns, target = null, declaredType = null) {
  if (!Array.isArray(patterns) || patterns.length === 0) return null;
  let candidates = patterns.filter((p) => beats(p, target));
  if (declaredType) candidates = candidates.filter((p) => p.type === declaredType);
  if (candidates.length === 0) return null;
  return candidates.slice().sort(comparePatternsForChoice)[0];
}

/** 领出超时时自动打最小单张（按单张大小取最小，级牌与王自然靠后）。 */
function lowestSingle(hand, levelRank) {
  const sorted = sortHand(hand, levelRank);
  return sorted[0] || null;
}

module.exports = {
  TYPES,
  TYPE_NAMES,
  CHOICE_PRIORITY,
  NORMAL_RANKS,
  WINDOWS,
  isBombType,
  bombClassOf,
  comparePatternsForChoice,
  beats,
  evaluatePatterns,
  choosePattern,
  lowestSingle,
};
