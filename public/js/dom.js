// 轻量 DOM 工具与扑克牌渲染（无第三方依赖，全部用 DOM API 创建节点）

const SVG_NS = 'http://www.w3.org/2000/svg';

export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value == null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key === 'text') el.textContent = value;
    else if (key === 'html') el.innerHTML = value;
    else if (key === 'dataset') {
      for (const [dk, dv] of Object.entries(value)) {
        if (dv != null) el.dataset[dk] = String(dv);
      }
    } else if (key === 'style' && typeof value === 'object') Object.assign(el.style, value);
    else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === 'value') el.value = value;
    else if (value === true) el.setAttribute(key, '');
    else el.setAttribute(key, String(value));
  }
  append(el, children);
  return el;
}

export function append(el, children) {
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false || child === true) continue;
    el.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

export function clear(el) {
  while (el && el.firstChild) el.removeChild(el.firstChild);
  return el;
}

export function setChildren(el, ...children) {
  clear(el);
  append(el, children);
  return el;
}

const ICONS = {
  spade: '<path d="M12 2C8 7 3 9.3 3 13.3 3 16 5.2 18 7.7 18c1.2 0 2.3-.5 3.2-1.4-.2 1.9-.9 3.6-2.4 4.9h7c-1.5-1.3-2.2-3-2.4-4.9.9.9 2 1.4 3.2 1.4 2.5 0 4.7-2 4.7-4.7C21 9.3 16 7 12 2z"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  share: '<circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="M8.6 13.5l6.8 4M15.4 6.5l-6.8 4"/>',
  play: '<path d="M7 4.5v15l12-7.5z"/>',
  book: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>',
  arrowLeft: '<path d="M19 12H5"/><path d="m12 19-7-7 7-7"/>',
  arrowRight: '<path d="M5 12h14"/><path d="m12 5 7 7-7 7"/>',
  crown: '<path d="M3 7l4.5 4L12 4l4.5 7L21 7l-2 12H5L3 7z"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>',
  wifi: '<path d="M5 12.5a10 10 0 0 1 14 0"/><path d="M8.5 16a5 5 0 0 1 7 0"/><circle cx="12" cy="19.5" r="1"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><circle cx="12" cy="7.5" r=".6" fill="currentColor"/>',
  crownSmall: '<path d="M4 8l4 4 4-6 4 6 4-4-1.5 10h-13L4 8z"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4L16.5 3.5z"/>',
  lightning: '<path d="M13 2 4 14h7l-1 8 9-12h-7l1-8z"/>',
  trophy: '<path d="M8 21h8"/><path d="M12 17v4"/><path d="M7 4h10v5a5 5 0 0 1-10 0V4z"/><path d="M7 6H4v1a3 3 0 0 0 3 3"/><path d="M17 6h3v1a3 3 0 0 1-3 3"/>',
  rotate: '<path d="M3 12a9 9 0 0 1 15-6.7L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-15 6.7L3 16"/><path d="M3 21v-5h5"/>',
  cards: '<rect x="8" y="2" width="12" height="16" rx="2" transform="rotate(8 8 2)"/><rect x="4" y="6" width="12" height="16" rx="2"/>',
  eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  shield: '<path d="M12 22s8-3.5 8-10V5l-8-3-8 3v7c0 6.5 8 10 8 10z"/>',
  spark: '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3z"/><path d="M19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8L19 16z"/>',
};

export function icon(name, size = 18, extraClass = '') {
  const span = document.createElement('span');
  span.className = `icon ${extraClass}`.trim();
  span.setAttribute('aria-hidden', 'true');
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.9');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('focusable', 'false');
  svg.innerHTML = ICONS[name] || ICONS.spade;
  span.appendChild(svg);
  return span;
}

export const RANK_NAMES = {
  2: '2', 3: '3', 4: '4', 5: '5', 6: '6', 7: '7', 8: '8', 9: '9', 10: '10',
  11: 'J', 12: 'Q', 13: 'K', 14: 'A', 15: '小王', 16: '大王',
};

export const SUIT_SYMBOLS = { S: '♠', H: '♥', C: '♣', D: '♦', J: '★' };
export const SUIT_NAMES = { S: '黑桃', H: '红桃', C: '梅花', D: '方块', J: '王' };

export function rankName(rank) {
  return RANK_NAMES[rank] || String(rank);
}

/** 级牌展示：15=级牌，16=小王，17=大王，其余为自然点数。 */
export function powerName(power) {
  if (power === 15) return '级牌';
  if (power === 16) return '小王';
  if (power === 17) return '大王';
  return RANK_NAMES[power] || String(power);
}

export function teamName(team) {
  return team === 0 ? '红队' : '蓝队';
}

export function teamClass(team) {
  return team === 0 ? 'team-red' : 'team-blue';
}

export function cardName(card) {
  if (card.rank === 15) return '小王';
  if (card.rank === 16) return '大王';
  return `${SUIT_NAMES[card.suit] || ''}${rankName(card.rank)}`;
}

export function cardsName(cards) {
  return (cards || []).map(cardName).join('、');
}

/**
 * 生成一张牌的 DOM。
 * @param {object} card {id,rank,suit,deck}
 * @param {object} opts {levelRank, selected, onClick, staticCard(是否用div), size:'hand'|'table'|'tiny', dim, disabled, ariaLabel, showBadge}
 */
export function cardEl(card, opts = {}) {
  const {
    levelRank = 0,
    selected = false,
    onClick = null,
    staticCard = false,
    size = 'hand',
    dim = false,
    disabled = false,
    showBadge = true,
    extraClass = '',
  } = opts;
  const tag = staticCard ? 'div' : 'button';
  const isJoker = card.rank >= 15;
  const isWild = card.suit === 'H' && card.rank === levelRank && card.rank <= 14;
  const isLevel = card.rank === levelRank && card.rank <= 14 && !isWild;
  const red = card.suit === 'H' || card.suit === 'D' || card.rank === 16;
  const classes = [
    'playing-card',
    `card--${size}`,
    red ? 'suit-red' : 'suit-black',
    isJoker ? 'is-joker' : '',
    card.rank === 16 ? 'joker-big' : '',
    card.rank === 15 ? 'joker-small' : '',
    isWild ? 'is-wild' : '',
    isLevel ? 'is-level' : '',
    selected ? 'is-selected' : '',
    dim ? 'is-dim' : '',
    extraClass,
  ].filter(Boolean).join(' ');

  const props = {
    class: classes,
    dataset: { cardId: card.id },
    'aria-label': `${cardName(card)}${isWild ? '（逢人配）' : isLevel ? '（级牌）' : ''}${selected ? '，已选中' : ''}`,
  };
  if (!staticCard) {
    props.type = 'button';
    props['aria-pressed'] = selected ? 'true' : 'false';
    if (disabled) props['aria-disabled'] = 'true';
    if (onClick) props.onClick = (event) => onClick(card, event);
  }

  const corner = h('span', { class: 'card-corner' },
    isJoker
      ? h('span', { class: 'card-rank card-rank--joker' }, card.rank === 16 ? '大王' : '小王')
      : [
        h('span', { class: 'card-rank' }, rankName(card.rank)),
        h('span', { class: 'card-suit' }, SUIT_SYMBOLS[card.suit] || ''),
      ]);

  const children = [corner];
  if (isJoker) {
    children.push(h('span', { class: 'card-pip card-pip--joker', 'aria-hidden': 'true' }, card.rank === 16 ? '★' : '☆'));
  } else {
    children.push(h('span', { class: 'card-pip', 'aria-hidden': 'true' }, SUIT_SYMBOLS[card.suit] || ''));
  }
  if (showBadge && size !== 'tiny') {
    if (isWild) children.push(h('span', { class: 'card-badge card-badge--wild', title: '逢人配：红桃级牌，可当除大小王外任意牌' }, '配'));
    else if (isLevel) children.push(h('span', { class: 'card-badge card-badge--level', title: '级牌' }, '级'));
  }
  return h(tag, props, children);
}

/** 生成不响应点击的小牌（桌面已出牌、记录、还贡提示等）。 */
export function miniCard(card, opts = {}) {
  return cardEl(card, { ...opts, staticCard: true, size: opts.size || 'table' });
}

export function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
